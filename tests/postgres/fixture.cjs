const { Pool } = require('pg');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');

const actor = {
  tenantId: 'tenant-a',
  principalId: 'user-1',
  agentId: 'agent-1',
  grantId: 'grant-1',
};
const reviewer = { tenantId: 'tenant-a', approverId: 'reviewer-1' };
const name = 'members.changeRole';
const input = { memberId: 'member-1', role: 'admin' };
const sql = (file) =>
  readFileSync(require.resolve('@nestarc/actions/sql/' + file + '.sql'), 'utf8');

function testDatabaseUrl() {
  // pg gives URL options precedence over our search_path and role settings.
  const raw = process.env.ACTIONS_TEST_DATABASE_URL;
  const url = raw && URL.canParse(raw) ? new URL(raw) : null;
  if (
    !url ||
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.search ||
    url.hash ||
    !/^\/[^/]+$/.test(url.pathname)
  ) {
    throw new Error(
      'Use an isolated local ACTIONS_TEST_DATABASE_URL with a database name and no URL options',
    );
  }
  return url.href;
}

function runtimePool(schema) {
  if (!/^actions_[a-f0-9]{32}$/.test(schema)) throw new Error('Invalid test schema');
  const role = schema + '_app';
  return new Pool({
    connectionString: testDatabaseUrl(),
    options: '-c search_path=' + schema + ' -c role=' + role,
    max: 22,
    async onConnect(client) {
      const { rows } = await client.query(
        `SELECT current_schema() AS schema, current_user AS app_role,
                row_security_active('nestarc_actions') AS rls`,
      );
      const row = rows[0];
      if (row.schema !== schema || row.app_role !== role || !row.rls) {
        throw new Error('Unexpected test schema, role or row security');
      }
    },
  });
}

async function fixture(t, { legacy = false } = {}) {
  // Standalone workers can reuse runtimePool without loading the NestJS application.
  const { ActionsService } = require('@nestarc/actions');
  const { PostgresActionStore } = require('@nestarc/actions/postgres');
  const { RoleChange, authorize, setup } = require('../../examples/role-change.cjs');
  const schema = 'actions_' + randomUUID().replaceAll('-', '');
  const role = schema + '_app';
  const owner = new Pool({
    connectionString: testDatabaseUrl(),
    options: '-c search_path=' + schema,
  });
  const pool = runtimePool(schema);
  let createdSchema = false;
  let createdRole = false;
  t.after(async () => {
    await pool.end();
    try {
      if (createdSchema) await owner.query('DROP SCHEMA ' + schema + ' CASCADE');
      if (createdRole) await owner.query('DROP ROLE ' + role);
    } finally {
      await owner.end();
    }
  });
  await owner.query('CREATE SCHEMA ' + schema);
  createdSchema = true;
  if ((await owner.query('SELECT current_schema() AS name')).rows[0].name !== schema) {
    throw new Error('Unexpected schema for test setup');
  }
  await owner.query('CREATE ROLE ' + role + ' NOLOGIN NOSUPERUSER NOBYPASSRLS');
  createdRole = true;
  await owner.query(sql('001-actions'));
  if (!legacy) await owner.query(sql('003-approval-bindings'));
  await setup(owner, { legacy });
  if (!legacy) await owner.query(`GRANT INSERT ON nestarc_approval_bindings TO ${role}`);
  await owner.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role};
    GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO ${role};
    GRANT INSERT ON nestarc_action_events,nestarc_actions,demo_outbox TO ${role};
    GRANT UPDATE(state,approver_id,result,expires_at_ms) ON nestarc_actions TO ${role};
    GRANT UPDATE(role,version) ON demo_members TO ${role};
    -- FOR SHARE needs UPDATE on one column. Keep all authority fields read-only.
    GRANT UPDATE(lock_marker) ON demo_permissions, demo_grants TO ${role};`);
  const store = new PostgresActionStore(pool);
  const build = (overrides = {}) =>
    new ActionsService([new RoleChange()], { store, authorize, ...overrides });
  const service = build();
  const propose = () => service.propose(actor, name, 'ticket-1', input);
  const approve = async () => {
    const { actionId } = await propose();
    await service.decide(reviewer, actionId, 'approve');
    return actionId;
  };
  async function counts() {
    const { rows } = await owner.query(`SELECT
      (SELECT version FROM demo_members WHERE tenant_id='tenant-a')-1 AS changes,
      (SELECT count(*)::int FROM demo_outbox) AS outbox,
      (SELECT count(*)::int FROM nestarc_action_events WHERE state='executed') AS executions`);
    return rows[0];
  }
  // A negative control for attempts to infer an earlier approval from today's permission.
  const backfill = (actionId) =>
    store.transaction(actor.tenantId, false, ({ tx }) =>
      tx.query(
        `INSERT INTO nestarc_approval_bindings (tenant_id,action_id,approver_id,issuance_id)
         SELECT tenant_id,$1,subject_id,approval_key::text FROM demo_permissions
         WHERE tenant_id=$2 AND subject_type='approver' AND subject_id=$3`,
        [actionId, actor.tenantId, reviewer.approverId],
      ),
    );
  return { service, store, pool, owner, build, propose, approve, counts, schema, backfill };
}
module.exports = { fixture, runtimePool, testDatabaseUrl, actor, reviewer, input, name, sql };

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bindApproval } from '@nestarc/actions/postgres';
import { checkAuthority, installApprovalKeys } from '../../examples/role-change.cjs';
import { actor, fixture, input, name, reviewer, sql } from '../../tests/postgres/fixture.cjs';
import { legacyMessages } from './legacy-messages.mjs';
import { waitForBlock } from './postgres-helpers.mjs';

// The packed runner imports this module from the installed consumer. Export
// only stable outcomes, leaving identifiers and credentials inside the fixture.
export const observations = [];
function observe(op, value) {
  observations.push([op, structuredClone(value)]);
  return value;
}
function refused(op, code) {
  return (err) => observe(op, err.code) === code;
}

const none = { changes: 0, outbox: 0, executions: 0 };
const once = { changes: 1, outbox: 1, executions: 1 };
const propose = async (service, key) => (await service.propose(actor, name, key, input)).actionId;
async function approve(service, key) {
  const id = await propose(service, key);
  await service.decide(reviewer, id, 'approve');
  return id;
}
async function beforeCutover(t) {
  // No issuance column, migration 003 or historical bindings exist yet.
  const db = await fixture(t, { legacy: true });
  const legacy = db.build({ authorize: checkAuthority });
  async function migrate() {
    await installApprovalKeys(db.owner);
    await db.owner.query(sql('003-approval-bindings'));
    await db.owner.query(`GRANT SELECT,INSERT ON nestarc_approval_bindings TO ${db.schema}_app`);
    assert.equal((await db.owner.query('SELECT * FROM nestarc_approval_bindings')).rowCount, 0);
    return db.service;
  }
  return { db, legacy, migrate };
}

test('P08-23 / deny unbound approvals, preserve revocations, and bind newly reviewed pending intent', async (t) => {
  const { db, legacy, migrate } = await beforeCutover(t);
  const unsafe = await approve(legacy, 'unbound');
  const revoked = await approve(legacy, 'retired');
  await legacy.decide(reviewer, revoked, 'revoke');
  const pending = await propose(legacy, 'pending');
  const service = await migrate();
  await assert.rejects(db.backfill(unsafe), refused('backfill binding', '42501'));
  await assert.rejects(service.execute(actor, unsafe), refused('legacy approval', 'STALE_PLAN'));
  await assert.rejects(
    service.execute(actor, revoked),
    refused('revoked approval', 'APPROVAL_REQUIRED'),
  );
  await service.decide(reviewer, unsafe, 'revoke');
  assert.deepEqual(observe('before approval', await db.counts()), none);
  await service.decide(reviewer, pending, 'approve');
  assert.equal((await service.execute(actor, pending)).state, 'executed');
  assert.deepEqual(observe('approve pending', await db.counts()), once);
  assert.deepEqual((await db.owner.query('SELECT action_id FROM nestarc_approval_bindings')).rows, [
    { action_id: pending },
  ]);
});

test('P08-23 / an executed v1 receipt replays without retroactive approval or writes', async (t) => {
  const { db, legacy, migrate } = await beforeCutover(t);
  const id = await approve(legacy, 'executed');
  const receipt = await legacy.execute(actor, id);
  const service = await migrate();
  assert.deepEqual(await service.execute(actor, id), receipt);
  assert.deepEqual(observe('v1 replay', await db.counts()), once);
  assert.equal((await db.owner.query('SELECT * FROM nestarc_approval_bindings')).rowCount, 0);
});

test('P08-23 / the binding and approval commit together under tenant RLS', async (t) => {
  const db = await fixture(t);
  const id = await propose(db.service, 'atomic');
  const visible = (tenant) =>
    db.store.transaction(
      tenant,
      true,
      async ({ tx }) => (await tx.query('SELECT action_id FROM nestarc_approval_bindings')).rows,
    );
  await db.owner.query(
    "ALTER TABLE nestarc_action_events ADD CONSTRAINT fail CHECK (state <> 'approved')",
  );
  await assert.rejects(db.service.decide(reviewer, id, 'approve'), { code: '23514' });
  assert.deepEqual(observe('rollback approval', await visible(actor.tenantId)), []);
  await db.owner.query('ALTER TABLE nestarc_action_events DROP CONSTRAINT fail');
  await db.service.decide(reviewer, id, 'approve');
  const own = await visible(actor.tenantId);
  assert.deepEqual(own, [{ action_id: id }]);
  observe('visible bindings', own.length);
  assert.deepEqual(observe('other tenant', await visible('tenant-b')), []);
  for (const sql of [
    "UPDATE nestarc_approval_bindings SET issuance_id='other'",
    'DELETE FROM nestarc_approval_bindings',
  ])
    await assert.rejects(db.pool.query(sql), { code: '42501' });
  await assert.rejects(
    db.store.transaction('tenant-b', false, ({ tx }) =>
      tx.query(
        "INSERT INTO nestarc_approval_bindings VALUES ('tenant-a','other','reviewer','grant',null)",
      ),
    ),
    { code: '42501' },
  );
  await db.owner.query(
    "UPDATE demo_permissions SET lock_marker=false WHERE subject_type='approver'",
  );
  await db.service.execute(actor, id);
  assert.deepEqual(observe('execute bound', await db.counts()), once);
});

test('P08-23 / the example waits for withdrawal, rejects the new issuance, and permits fresh intent', async (t) => {
  const db = await fixture(t);
  const id = await db.approve();
  const gate = await db.owner.connect();
  try {
    await gate.query('BEGIN');
    await gate.query(
      "DELETE FROM demo_permissions WHERE tenant_id='tenant-a' AND subject_type='approver'",
    );
    const result = assert.rejects(
      db.service.execute(actor, id),
      refused('lookup during withdrawal', 'FORBIDDEN'),
    );
    await waitForBlock(t, db, gate.processID, 'execute');
    await gate.query(`INSERT INTO demo_permissions (tenant_id,subject_type,subject_id,permission)
      VALUES ('tenant-a','approver','reviewer-1','members.approveRole')`);
    await gate.query('COMMIT');
    await result;
  } finally {
    gate.release(true);
  }
  await assert.rejects(db.service.execute(actor, id), refused('reissued permission', 'STALE_PLAN'));
  assert.deepEqual(await db.counts(), none);
  const fresh = await approve(db.service, 'fresh');
  const results = await Promise.all(
    Array.from({ length: 12 }, () => db.service.execute(actor, fresh)),
  );
  assert.ok(results.every((r) => r.state === 'executed' && r.actionId === fresh));
  observe(
    'fresh workers',
    results.map((r) => r.state),
  );
  assert.deepEqual(observe('fresh writes', await db.counts()), once);
});

test('P08-23 / a changed or omitted generation fails even at the same resource revision', async (t) => {
  const db = await fixture(t);
  await db.owner.query(
    'ALTER TABLE demo_members ADD COLUMN generation_id uuid NOT NULL DEFAULT gen_random_uuid()',
  );
  const service = db.build({
    authorize: async (check, tx) => {
      const policy = await checkAuthority(check, tx);
      if (policy && ['approve', 'execute'].includes(check.phase)) {
        const {
          rows: [member],
        } = await tx.query(
          'SELECT generation_id FROM demo_members WHERE tenant_id=$1 AND member_id=$2 FOR UPDATE',
          [check.actor.tenantId, check.input.memberId],
        );
        await bindApproval(check, tx, {
          issuanceId: policy.issuanceId,
          generationId: member.generation_id,
        });
      }
      return policy;
    },
  });
  const id = await approve(service, 'bound');
  await assert.rejects(db.service.execute(actor, id), refused('missing generation', 'STALE_PLAN'));
  await db.owner.query(
    "UPDATE demo_members SET generation_id=gen_random_uuid() WHERE tenant_id='tenant-a'",
  );
  await assert.rejects(service.execute(actor, id), refused('changed generation', 'STALE_PLAN'));
  assert.deepEqual(await db.counts(), none);
  await service.execute(actor, await approve(service, 'replacement'));
  assert.deepEqual(observe('replacement generation', await db.counts()), once);
});

test('P08-23 / changing a permission in place and restoring it rotates the issuance', async (t) => {
  const db = await fixture(t);
  const id = await db.approve();
  const change = (permission) =>
    db.owner.query(
      "UPDATE demo_permissions SET permission=$1 WHERE subject_type='approver' AND tenant_id='tenant-a'",
      [permission],
    );
  await change('reports.read');
  await assert.rejects(db.service.execute(actor, id), refused('changed permission', 'FORBIDDEN'));
  await change('members.approveRole');
  await assert.rejects(db.service.execute(actor, id), refused('restored permission', 'STALE_PLAN'));
  assert.deepEqual(await db.counts(), none);
});

test('P08-23 / quarantine legacy messages across member ID reuse', (t) =>
  legacyMessages(t, observe));

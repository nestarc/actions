require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { Pool, Client } = require('pg');
const { NestFactory } = require('@nestjs/core');
const { PrismaPg } = require('@prisma/adapter-pg');
const { PrismaClient } = require('./dist/generated/prisma/client.js');
const { ActionsService } = require('@nestarc/actions');
const { PostgresActionStore } = require('@nestarc/actions/postgres');
const { PostgresStorage } = require('@nestarc/idempotency/postgres');
const { OutboxModule, OutboxPoller, OutboxTenantAdminService } = require('@nestarc/outbox');
const { InboxService, InboxPermanentError } = require('@nestarc/inbox');
const { ReportRetry } = require('./report-retry.cjs');
const { outboxRetryAdapter } = require('./outbox-retry.cjs');

const actor = { tenantId: 'tenant-a', principalId: 'owner', agentId: 'agent', grantId: 'grant' };
const human = { tenantId: actor.tenantId, approverId: 'reviewer' };
const reportId = 'r1';
const eventType = 'report.updated';
const consumer = 'reports.v1';
const source = 'reports';
const tenant = actor.tenantId;

async function setup(pool) {
  for (const script of [
    '@nestarc/actions/sql/001-actions.sql',
    '@nestarc/idempotency/sql/init.sql',
    '@nestarc/outbox/src/sql/create-outbox-table.sql',
    '@nestarc/outbox/src/sql/enable-failure-tokens.sql',
    '@nestarc/inbox/sql/create-inbox-table.sql',
  ])
    await pool.query(readFileSync(require.resolve(script), 'utf8'));
  await pool.query(`
    CREATE TABLE reports(tenant_id text, report_id text,revision integer NOT NULL,
      PRIMARY KEY(tenant_id,report_id));
    CREATE TABLE report_failures(tenant_id text, failure_id uuid DEFAULT gen_random_uuid(),
      event_id uuid NOT NULL, failure_token uuid NOT NULL, report_id text NOT NULL,
      revision integer NOT NULL,evidence text NOT NULL,deduplicates boolean NOT NULL,
      PRIMARY KEY(tenant_id,failure_id), UNIQUE(tenant_id,event_id,failure_token));
    CREATE TABLE report_receipts(tenant_id text,event_id uuid, report_id text NOT NULL,
      revision integer NOT NULL, PRIMARY KEY(tenant_id,event_id));
    INSERT INTO reports VALUES ('tenant-a','r1',6),('tenant-b','r1',6)`);
}

// Each invocation starts a new Nest worker and drains it before closing the app.
async function poll(prisma, publish) {
  class Publisher {
    async publish(record) {
      await publish(record);
    }
  }
  const app = await NestFactory.createApplicationContext(
    OutboxModule.forRoot({
      prisma,
      delivery: { mode: 'publisher' },
      transport: Publisher,
      polling: { interval: 60000, batchSize: 1 },
    }),
    { logger: false, abortOnError: false },
  );
  try {
    await app.get(OutboxPoller).poll();
  } finally {
    await app.close();
  }
}

function receiver(prisma) {
  return new InboxService({
    prisma,
    worker: { enabled: false },
    handlers: [
      {
        consumer,
        eventType,
        schemaVersion: 1,
        async handle(payload, ctx) {
          if (ctx.scope.kind !== 'tenant' || ctx.source !== source) throw new InboxPermanentError();
          const updated = await ctx.tx.$executeRawUnsafe(
            'UPDATE reports SET revision=$3 WHERE tenant_id=$1 AND report_id=$2 AND revision < $3',
            ctx.scope.id,
            payload.reportId,
            payload.revision,
          );
          if (updated !== 1) throw new InboxPermanentError();
          await ctx.tx.$executeRawUnsafe(
            'INSERT INTO report_receipts VALUES($1,$2::uuid,$3,$4)',
            ctx.scope.id,
            ctx.messageId,
            payload.reportId,
            payload.revision,
          );
        },
      },
    ],
  });
}

async function test(pool, prisma) {
  const store = new PostgresActionStore(pool);
  const admin = new OutboxTenantAdminService({ prisma });
  const allowed = new Set();
  const build = () =>
    new ActionsService([new ReportRetry(outboxRetryAdapter(admin))], {
      store,
      authorize: (check) =>
        check.name === 'report.retry' &&
        check.permission === 'reports:retry' &&
        Object.keys(actor).every((k) => check.actor[k] === actor[k]) &&
        allowed.has(check.input.failureId) &&
        (['inspect', 'propose'].includes(check.phase) || check.approverId === human.approverId)
          ? { allowed: true, version: 'v1' }
          : false,
    });
  const actions = build();
  async function emit(revision) {
    return (
      await pool.query(
        `INSERT INTO outbox_events
      (event_type,tenant_id,payload,max_retries) VALUES($1,$2,$3,1) RETURNING id`,
        [eventType, tenant, { reportId, revision }],
      )
    ).rows[0].id;
  }
  const state = async (id) =>
    (await pool.query('SELECT status FROM outbox_events WHERE id=$1', [id])).rows[0].status;
  const proof = async (id) =>
    (
      await pool.query('SELECT revision FROM report_receipts WHERE tenant_id=$1 AND event_id=$2', [
        tenant,
        id,
      ])
    ).rows[0]?.revision;
  async function register(id, evidence) {
    const failure = await store.transaction(tenant, true, (s) =>
      admin.forTenant(tenant).getFailure(s.tx, id),
    );
    assert.ok(failure);
    const { rows } = await pool.query(
      `INSERT INTO report_failures
      (tenant_id,event_id,failure_token,report_id,revision,evidence,deduplicates)
      VALUES($1,$2,$3,$4,$5,$6,true) RETURNING failure_id`,
      [tenant, id, failure.failureToken, reportId, failure.payload.revision, evidence],
    );
    allowed.add(rows[0].failure_id);
    return rows[0].failure_id;
  }
  const propose = (failureId, review) =>
    actions.propose(actor, 'report.retry', review, { failureId });
  async function approve(failureId, review) {
    const plan = await propose(failureId, review);
    assert.equal(plan.summary.revision, 7);
    await actions.decide(human, plan.actionId, 'approve');
    return plan.actionId;
  }
  const event = await emit(7);
  const rollback = new Error('receiver rolled back');
  async function failDelivery() {
    let observed = false;
    await poll(prisma, async (record) => {
      assert.equal(record.id, event);
      await assert.rejects(
        prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe('UPDATE reports SET revision=7 WHERE tenant_id=$1', tenant);
          throw rollback;
        }),
        (err) => err === rollback,
      );
      observed = true;
      throw rollback;
    });
    assert.ok(observed);
    assert.equal(await state(event), 'FAILED');
    assert.equal(await proof(event), undefined);
  }
  await failDelivery();
  const first = await register(event, 'unknown');
  await assert.rejects(propose(first, 'unknown'), { code: 'STALE_PLAN' });
  await pool.query("UPDATE report_failures SET evidence='rolled_back' WHERE failure_id=$1", [
    first,
  ]);
  const ids = await Promise.all(['a', 'b'].map((key) => approve(first, key)));
  await pool.query(
    "ALTER TABLE nestarc_action_events ADD CONSTRAINT rollback_test CHECK (state<>'executed')",
  );
  await assert.rejects(actions.execute(actor, ids[0]), { code: '23514' });
  assert.equal(await state(event), 'FAILED');
  assert.equal((await actions.get(actor, ids[0])).state, 'approved');
  await pool.query('ALTER TABLE nestarc_action_events DROP CONSTRAINT rollback_test');
  const race = await Promise.allSettled(ids.map((id) => actions.execute(actor, id)));
  const winner = race.findIndex((r) => r.status === 'fulfilled');
  assert.ok(winner >= 0);
  assert.ok(['STALE_PLAN', 'CONFLICT'].includes(race[1 - winner].reason.code));
  assert.equal(await state(event), 'PENDING');
  // Discard the winning response and recover via a fresh service instance.
  const result = await build().get(actor, ids[winner]);
  assert.deepEqual(result.result, { eventId: event, delivery: 'queued' });
  await failDelivery();
  await assert.rejects(actions.execute(actor, ids[1 - winner]), { code: 'STALE_PLAN' });
  assert.deepEqual(await actions.execute(actor, ids[winner]), result);
  assert.equal(await state(event), 'FAILED');
  const second = await register(event, 'rolled_back');
  const next = await approve(second, 'c');
  // Two transports share a claim. Only cache the action ID and authorize the lookup again.
  const key = JSON.stringify([
    tenant,
    actor.principalId,
    actor.agentId,
    actor.grantId,
    'report.retry',
    next,
  ]);
  const claim = () => new PostgresStorage({ pool }).create(key, undefined, 60);
  const claims = await Promise.all([claim(), claim()]);
  const owners = claims.filter((entry) => entry.acquired);
  assert.equal(owners.length, 1);
  const receipt = await actions.execute(actor, next);
  const storage = new PostgresStorage({ pool });
  const response = { statusCode: 202, body: next };
  assert.equal(await storage.complete(key, randomUUID(), response, 60), 'stale');
  assert.equal(await storage.complete(key, owners[0].token, response, 60), 'ok');
  assert.equal((await claim()).acquired, false);
  const restored = await new PostgresStorage({ pool }).get(key);
  assert.equal(restored.status, 'COMPLETED');
  assert.equal(restored.responseBody, next);
  assert.deepEqual(await build().get(actor, restored.responseBody), receipt);
  allowed.delete(second);
  await assert.rejects(build().get(actor, restored.responseBody), { code: 'FORBIDDEN' });
  assert.equal(await state(event), 'PENDING');

  const envelope = (record) => ({
    scope: { kind: 'tenant', id: record.tenantId },
    messageId: record.id,
    eventType: record.eventType,
    source,
    consumer,
    schemaVersion: 1,
    payload: record.payload,
  });
  let inbox = receiver(prisma);
  try {
    let original;
    await poll(prisma, async (record) => {
      original = envelope(record);
      const accepted = await inbox.accept(original);
      assert.equal(accepted.status, 'PENDING');
    });
    assert.equal(await state(event), 'SENT');
    assert.equal(await proof(event), undefined);
    await inbox.close();
    inbox = receiver(prisma);
    for (let i = 0; i < 10; i++) {
      const copies = await Promise.all(Array.from({ length: 10 }, () => inbox.accept(original)));
      assert.ok(copies.every((c) => c.kind === 'duplicate'));
    }
    assert.equal(await inbox.runOnce(), 1);
    assert.equal(await proof(event), 7);
    assert.equal((await inbox.accept(original)).status, 'COMPLETED');
    assert.equal(await inbox.runOnce(), 0);

    // The receiver commits and the publisher loses its acknowledgement.
    const lost = await emit(8);
    await poll(prisma, async (record) => {
      await inbox.accept(envelope(record));
      await inbox.runOnce();
      throw new Error('ack lost');
    });
    assert.equal(await state(lost), 'FAILED');
    assert.equal(await proof(lost), 8);
    const done = await register(lost, 'committed');
    await assert.rejects(propose(done, 'already-applied'), { code: 'STALE_PLAN' });
    assert.equal(await state(lost), 'FAILED');
    const obsolete = await inbox.accept({ ...original, messageId: randomUUID() });
    await inbox.runOnce();
    assert.equal((await inbox.admin.forTenant(tenant).get(obsolete.id)).status, 'DEAD');
    assert.equal((await pool.query('SELECT * FROM report_receipts')).rowCount, 2);
    assert.deepEqual((await pool.query('SELECT revision FROM reports ORDER BY tenant_id')).rows, [
      { revision: 8 },
      { revision: 6 },
    ]);
    assert.equal(
      (await pool.query("SELECT * FROM nestarc_action_events WHERE state='executed'")).rowCount,
      2,
    );
  } finally {
    await inbox.close();
  }
}

async function main() {
  const url = new URL(process.env.ACTIONS_TEST_DATABASE_URL);
  if (
    !['postgresql:', 'postgres:'].includes(url.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.search ||
    url.hash ||
    !/^\/[^/]+$/.test(url.pathname)
  )
    throw new Error('Use a local disposable test database without URL options');
  const name = 'actions_recovery_' + randomUUID().replaceAll('-', '');
  const owner = new Client({ connectionString: url.href });
  await owner.connect();
  let created = false;
  try {
    // Inbox owns tables in public. Never run its worker against an existing database.
    await owner.query('CREATE DATABASE ' + name + ' TEMPLATE template0');
    created = true;
    url.pathname = '/' + name;
    const connection = { connectionString: url.href };
    const pool = new Pool(connection);
    const prisma = new PrismaClient({ adapter: new PrismaPg(connection) });
    try {
      assert.equal((await pool.query('SELECT current_database() AS db')).rows[0].db, name);
      await setup(pool);
      await test(pool, prisma);
    } finally {
      await Promise.all([pool.end(), prisma.$disconnect()]);
    }
  } finally {
    try {
      if (created) await owner.query('DROP DATABASE ' + name);
    } finally {
      await owner.end();
    }
  }
  console.log(
    'Passed conditional retry, rollback, repeated failure, PostgreSQL duplicate claims, revoked access, worker restart, 100 duplicate deliveries, lost acknowledgement and stale revision.',
  );
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

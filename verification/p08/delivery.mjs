import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Client, Pool } from 'pg';
import { actor, input, testDatabaseUrl } from '../../tests/postgres/fixture.cjs';
import { reissue, setup, withdraw } from './postgres-helpers.mjs';
import { installDeliveryDependencies } from './delivery-deps.mjs';

const require = installDeliveryDependencies();
require('reflect-metadata');
const { NestFactory } = require('@nestjs/core');
const { OutboxModule, OutboxPoller } = require('@nestarc/outbox');
const { InboxService, InboxConflictError, InboxPermanentError } = require('@nestarc/inbox');
export { InboxPermanentError };
const { PrismaPg } = require('@prisma/adapter-pg');
const { PrismaClient } = require('./dist/generated/prisma/client.js');
const sql = (path) => readFileSync(require.resolve(path), 'utf8');
export const route = {
  consumer: 'member-history.v1',
  eventType: 'member.role.changed',
  schemaVersion: 1,
};

function prisma(connection) {
  return new PrismaClient({ adapter: new PrismaPg(connection) });
}

export function envelope(record) {
  return {
    scope: { kind: 'tenant', id: record.tenantId },
    source: 'members',
    consumer: route.consumer,
    messageId: record.id,
    eventType: record.eventType,
    schemaVersion: route.schemaVersion,
    payload: record.payload,
  };
}

export async function installOutbox({ owner, schema }) {
  await owner.query(sql('@nestarc/outbox/src/sql/create-outbox-table.sql'));
  // Adapt the example's staging insert on the same restricted Actions connection.
  await owner.query(`
    GRANT INSERT ON outbox_events TO ${schema}_app;
    CREATE FUNCTION stage_delivery() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
    BEGIN
      INSERT INTO outbox_events (tenant_id, event_type, max_retries, payload)
      VALUES (NEW.tenant_id, 'member.role.changed', 5,
              jsonb_build_object('actionId', NEW.action_id, 'memberId', NEW.member_id, 'role', NEW.role));
      RETURN NEW;
    END $$;
    CREATE TRIGGER stage_delivery AFTER INSERT ON demo_outbox
      FOR EACH ROW EXECUTE FUNCTION stage_delivery();
  `);
  return async function poll(publish, batchSize = 1) {
    const client = prisma({
      connectionString: testDatabaseUrl(),
      options: '-c search_path=' + schema,
    });
    class Publisher {
      publish(record) {
        return publish(record);
      }
    }
    try {
      // Guard the poller's unqualified table lookup before it can claim work.
      const [scope] = await client.$queryRaw`SELECT current_schema() AS schema`;
      assert.equal(scope.schema, schema);
      const app = await NestFactory.createApplicationContext(
        OutboxModule.forRoot({
          prisma: client,
          delivery: { mode: 'publisher' },
          transport: Publisher,
          polling: { interval: 60000, batchSize },
          retry: { initialDelay: 0 },
        }),
        { logger: false, abortOnError: false },
      );
      try {
        await app.get(OutboxPoller).poll();
      } finally {
        await app.close();
      }
    } finally {
      await client.$disconnect();
    }
  };
}

export async function sender(t) {
  const { db, actionId, execute, replay, original } = await setup(t);
  const { owner } = db;
  const poll = await installOutbox(db);
  const receipt = await execute();
  const { rows } = await owner.query(`
    SELECT o.id, o.xmin::text AS xid, m.xmin::text AS member_xid
      FROM outbox_events o JOIN demo_members m USING (tenant_id)`);
  assert.equal(rows.length, 1);
  const { id, xid, member_xid } = rows[0];
  assert.equal(xid, member_xid);
  t.diagnostic(`action ${actionId}, event ${id}, sender XID ${xid}`);
  // Construct the expectation independently of the publisher's envelope mapper.
  const message = {
    scope: { kind: 'tenant', id: actor.tenantId },
    source: 'members',
    consumer: 'member-history.v1',
    messageId: id,
    eventType: 'member.role.changed',
    schemaVersion: 1,
    payload: { actionId, ...input },
  };
  async function check(status, retries, error = null) {
    const { rows } = await owner.query(`
      SELECT id, tenant_id AS "tenantId", event_type AS "eventType", payload,
             status, retry_count, last_error, processed_at IS NOT NULL AS sent
        FROM outbox_events`);
    assert.deepEqual(rows, [
      {
        id,
        tenantId: actor.tenantId,
        eventType: message.eventType,
        payload: message.payload,
        status,
        retry_count: retries,
        last_error: error,
        sent: status === 'SENT',
      },
    ]);
  }
  await check('PENDING', 0);
  let issuance = original;
  async function reissuePermission() {
    await withdraw(owner, issuance);
    issuance = await reissue(owner, issuance);
    t.diagnostic(`approver permission withdrawn and reissued as ${issuance}`);
  }
  return { message, poll, check, replay: () => replay(receipt, issuance), reissuePermission };
}

export function appendHistory(payload, ctx) {
  return ctx.tx.$executeRawUnsafe(
    'INSERT INTO member_history VALUES ($1,$2,$3,$4,$5,$6::uuid)',
    ctx.scope.id,
    ctx.messageId,
    payload.actionId,
    payload.memberId,
    payload.role,
    ctx.inboxId,
  );
}

export async function isolatedPool(t, prefix = 'p08_receiver_') {
  assert.ok(['p08_receiver_', 'p08_journal_'].includes(prefix));
  const url = new URL(testDatabaseUrl());
  const admin = new Client({ connectionString: url.href });
  const name = prefix + randomUUID().replaceAll('-', '');
  await admin.connect();
  let pool;
  let created = false;
  t.after(async () => {
    try {
      await pool?.end();
      if (created) await admin.query('DROP DATABASE ' + name);
    } finally {
      await admin.end();
    }
  });
  await admin.query('CREATE DATABASE ' + name + ' TEMPLATE template0');
  created = true;
  url.pathname = '/' + name;
  const connection = { connectionString: url.href };
  pool = new Pool(connection);
  assert.equal((await pool.query('SELECT current_database() AS db')).rows[0].db, name);
  return { pool, name, connection };
}

export async function receiver(t, write = appendHistory) {
  // Inbox scans public. Give it a database containing only this case.
  const { pool, name, connection } = await isolatedPool(t);
  await pool.query(sql('@nestarc/inbox/sql/create-inbox-table.sql'));
  // The baseline has no uniqueness check or foreign key to an Inbox receipt.
  await pool.query(`CREATE TABLE member_history (
    tenant_id text, message_id text, action_id text, member_id text, role text, inbox_id uuid NOT NULL
  )`);

  async function snapshot() {
    const { rows } = await pool.query(`
      SELECT i.id, COALESCE(i.message_id,h.message_id) AS message_id,
             i.status, i.attempt_count, i.xmin::text AS xid,
             h.xmin::text AS writer, h.tenant_id, h.action_id, h.member_id, h.role
        FROM public.nestarc_inbox i FULL JOIN member_history h
          ON h.inbox_id=i.id AND h.message_id=i.message_id
       ORDER BY i.received_at, i.id, h.inbox_id`);
    return rows;
  }

  async function withInbox(options, work) {
    const client = prisma(connection);
    const inbox = new InboxService({
      prisma: client,
      worker: { enabled: false, retryBaseMs: 1, retryMaxMs: 1 },
      ...options,
    });
    try {
      const [scope] = await client.$queryRaw`SELECT current_database() AS db`;
      assert.equal(scope.db, name);
      await inbox.initialize();
      return await work(inbox);
    } finally {
      await inbox.close();
      await client.$disconnect();
    }
  }

  function purge(tenant, before) {
    return withInbox({ consumers: [route.consumer] }, (inbox) =>
      inbox.admin.forTenant(tenant).purgeCompletedPayload({ before, limit: 1 }),
    );
  }

  function receive(message, rollback) {
    let writes = 0;
    return withInbox(
      {
        handlers: [
          {
            ...route,
            async handle(payload, ctx) {
              writes += await write(payload, ctx);
              if (rollback) throw new Error('Injected failure after history insert');
            },
          },
        ],
      },
      async (inbox) => {
        let receipt;
        try {
          receipt = await inbox.accept(message);
        } catch (error) {
          if (!(error instanceof InboxConflictError)) throw error;
          return { conflict: error.code, writes };
        }
        const claims = await inbox.runOnce();
        // Independent pg session, after the handler transaction and before any HTTP reply.
        const rows = await snapshot();
        return { receipt, claims, writes, rows };
      },
    );
  }
  return { receive, snapshot, purge, pool, withInbox };
}

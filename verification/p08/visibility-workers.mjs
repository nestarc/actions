import assert from 'node:assert/strict';
import { batchSender } from './batch-sender.mjs';
import { route } from './delivery.mjs';
import { historyEffect } from './effects.mjs';

export async function enqueue(t, source, count) {
  const outbox = await batchSender(t);
  const messages = [];
  await source.withInbox({ consumers: [route.consumer] }, async (ingress) => {
    await outbox.send(count, async (message) => {
      const receipt = await ingress.accept(message);
      assert.equal(receipt.kind, 'accepted');
      assert.equal(receipt.status, 'PENDING');
      messages.push(message);
    });
  });
  await outbox.check();
  assert.equal(messages.length, count);
  return messages;
}

async function observe(pool, handlers) {
  const pids = handlers.map((h) => h.pid);
  const [sessions, claims] = await Promise.all([
    pool.query(
      `SELECT pid, backend_xid::text AS xid FROM pg_stat_activity
        WHERE datname=current_database() AND pid=ANY($1::int[]) AND xact_start IS NOT NULL`,
      [pids],
    ),
    pool.query(`SELECT id, worker_id FROM public.nestarc_inbox
                 WHERE status='PROCESSING' AND attempt_count=1 AND worker_id IS NOT NULL`),
  ]);
  assert.equal(sessions.rowCount, handlers.length);
  assert.equal(new Set(handlers.map((h) => h.xid)).size, handlers.length);
  assert.deepEqual(new Set(sessions.rows), new Set(handlers.map(({ pid, xid }) => ({ pid, xid }))));
  assert.deepEqual(new Set(claims.rows.map((r) => r.id)), new Set(handlers.map((h) => h.id)));
  assert.equal(new Set(claims.rows.map((r) => r.worker_id)).size, handlers.length);
}

export async function processWave(t, source, count, whileStaged) {
  const handlers = [];
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  const failure = Promise.withResolvers();
  const timer = setTimeout(
    () => failure.reject(new Error('Inbox worker barrier timed out')),
    25000,
  );

  async function start() {
    let handlerError;
    async function handle(payload, ctx) {
      try {
        const [session] = await ctx.tx.$queryRawUnsafe(
          'SELECT pg_backend_pid() AS pid, pg_current_xact_id()::text AS xid',
        );
        handlers.push({ ...session, id: ctx.inboxId });
        if (handlers.length === count) ready.resolve();
        // The test counter serializes history inserts. Observe concurrency before touching it.
        await release.promise;
        assert.equal(await source.write(payload, ctx), 1);
      } catch (error) {
        // Inbox classifies handler errors internally. Preserve the underlying cause.
        handlerError = error;
        throw error;
      }
    }
    const claimed = await source.withInbox(
      {
        handlers: [{ ...route, handle }],
        worker: {
          enabled: false,
          concurrency: 1,
          transactionTimeoutMs: 45000,
          lockTimeoutMs: 15000,
          leaseMs: 90000,
        },
      },
      (worker) => worker.runOnce(),
    );
    if (handlerError) throw handlerError;
    assert.equal(claimed, 1);
  }

  const tasks = Array.from({ length: count }, start);
  const settled = Promise.allSettled(tasks);
  for (const task of tasks) task.catch(failure.reject);
  let results;
  try {
    await Promise.race([ready.promise, failure.promise]);
    await observe(source.pool, handlers);
    await Promise.race([whileStaged(), failure.promise]);
  } finally {
    clearTimeout(timer);
    release.resolve();
    results = await settled;
  }
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  const { rows } = await source.pool.query(
    `SELECT i.id, i.xmin::text AS xid FROM public.nestarc_inbox i
       JOIN member_history h ON h.inbox_id=i.id AND h.message_id=i.message_id
       JOIN effect_receipts r USING (tenant_id, action_id)
       JOIN publication p USING (tenant_id, action_id)
       JOIN changes c ON c.event->'inbox'->>'id'=i.id::text
      WHERE i.id=ANY($1::uuid[]) AND i.status='COMPLETED' AND i.attempt_count=1
        AND r.effect_type=$2 AND p.state='PREPARED'
        AND h.xmin=i.xmin AND r.xmin=i.xmin AND p.xmin=i.xmin AND c.xmin=i.xmin`,
    [handlers.map((h) => h.id), historyEffect],
  );
  assert.equal(rows.length, count);
  assert.deepEqual(new Set(rows), new Set(handlers.map(({ id, xid }) => ({ id, xid }))));
  t.diagnostic(
    `concurrent workers=${count}, backend PIDs=${handlers.map((h) => h.pid).join(',')}, completed=${rows.length}`,
  );
}

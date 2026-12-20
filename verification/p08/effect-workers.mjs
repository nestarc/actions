import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { envelope, route, sender } from './delivery.mjs';
import { checkSingle, effectReceiver, effects, effectWriter, historyEffect } from './effects.mjs';

const historyPolicy = {
  create: effectReceiver,
  write: effectWriter(historyEffect),
  keyTable: 'member_history',
  nextTable: 'member_totals',
  async checkPending(pool) {
    assert.deepEqual(await effects(pool), { history: [], totals: [] });
  },
  async checkWinner(inbox, message, id) {
    const state = await checkSingle(inbox, message, id);
    return state.history[0].writer;
  },
};

// Require every follower to be waiting on the inserting transaction at the same time.
async function observe(pool, workers, policy) {
  const [first, ...others] = workers;
  const deadline = performance.now() + 8000;
  do {
    if (workers.every((w) => w.pid)) {
      const { rows } = await pool.query(
        `
        SELECT DISTINCT waiter.pid FROM pg_locks waiter
        JOIN pg_locks holder USING (transactionid)
        WHERE holder.locktype='transactionid' AND holder.pid=$1
          AND holder.granted AND holder.mode='ExclusiveLock'
          AND waiter.locktype='transactionid' AND waiter.mode='ShareLock'
          AND NOT waiter.granted AND $1=ANY(pg_blocking_pids(waiter.pid))
          AND EXISTS (SELECT 1 FROM pg_locks held WHERE held.pid=waiter.pid
            AND held.granted AND held.relation=$3::regclass
            AND held.mode='RowExclusiveLock')
          AND NOT EXISTS (SELECT 1 FROM pg_locks held WHERE held.pid=waiter.pid
            AND held.relation=$4::regclass)
          AND waiter.pid=ANY($2::int[])`,
        [first.pid, others.map((w) => w.pid), policy.keyTable, policy.nextTable],
      );
      if (rows.length === others.length) {
        assert.equal(new Set(workers.map((w) => w.pid)).size, workers.length);
        assert.equal(first.inserted, 1);
        const processing = await pool.query(
          "SELECT id, worker_id FROM public.nestarc_inbox WHERE status='PROCESSING'",
        );
        assert.deepEqual(
          new Set(processing.rows.map((r) => r.id)),
          new Set(workers.map((w) => w.id)),
        );
        assert.equal(new Set(processing.rows.map((r) => r.worker_id)).size, workers.length);
        await policy.checkPending(pool);
        return;
      }
    }
    await delay(10);
  } while (performance.now() < deadline);
  assert.fail('Did not observe simultaneous unique-key contention: ' + JSON.stringify(workers));
}

export async function race(t, count, rollback, policy = historyPolicy) {
  const outbox = await sender(t);
  const inbox = await policy.create(t);
  // Admit distinct transport identities before dispatch. Each worker can claim exactly one.
  const ids = new Map();
  await inbox.withInbox({ consumers: [route.consumer] }, async (ingress) => {
    await outbox.poll(async (record) => {
      const message = envelope(record);
      const receipt = await ingress.accept(message);
      ids.set(receipt.id, message);
    });
    await outbox.check('SENT', 0);
    assert.deepEqual([...ids.values()], [outbox.message]);
    for (let i = 1; i < count; i++) {
      const message = { ...outbox.message, messageId: randomUUID() };
      const receipt = await ingress.accept(message);
      assert.equal(receipt.kind, 'accepted');
      ids.set(receipt.id, message);
    }
  });
  assert.equal(ids.size, count);
  const staged = Promise.withResolvers();
  const release = Promise.withResolvers();
  const workers = Array.from({ length: count }, () => ({}));
  function start(worker, index) {
    async function handle(payload, ctx) {
      const [session] = await ctx.tx.$queryRawUnsafe('SELECT pg_backend_pid() AS pid');
      worker.pid = session.pid;
      worker.id = ctx.inboxId;
      worker.inserted = await policy.write(payload, ctx);
      if (index === 0) {
        staged.resolve();
        await release.promise;
        if (rollback) {
          worker.injected = true;
          throw new Error('Roll back the first writer while followers wait');
        }
      }
    }
    return inbox.withInbox(
      {
        handlers: [{ ...route, handle }],
        worker: {
          enabled: false,
          concurrency: 1,
          retryBaseMs: 1,
          retryMaxMs: 1,
          lockTimeoutMs: 15000,
          transactionTimeoutMs: 25000,
          leaseMs: 60000,
        },
      },
      async (service) => {
        if (index > 0) await staged.promise;
        return service.runOnce();
      },
    );
  }
  const settled = Promise.allSettled(workers.map(start));
  let results;
  try {
    await observe(inbox.pool, workers, policy);
  } finally {
    staged.resolve();
    release.resolve();
    results = await settled;
  }
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
    assert.equal(result.value, 1);
  }
  assert.deepEqual(new Set(workers.map((w) => w.id)), new Set(ids.keys()));
  const [first] = workers;
  assert.equal(first.injected === true, rollback);
  const winners = workers.filter((w) => w.inserted === 1 && !(rollback && w === first));
  assert.equal(winners.length, 1);
  const [winner] = winners;
  assert.equal(winner === first, !rollback);
  const check = () => policy.checkWinner(inbox, ids.get(winner.id), winner.id, count);
  const writer = await check();

  if (rollback) {
    const retry = await inbox.receive(ids.get(first.id), false);
    assert.deepEqual(retry.receipt, { kind: 'duplicate', id: first.id, status: 'RETRYABLE' });
    assert.equal(retry.claims, 1);
    assert.equal(retry.writes, 0);
  }
  const { rows } = await inbox.pool.query(
    'SELECT id, status, attempt_count FROM public.nestarc_inbox',
  );
  assert.equal(rows.length, count);
  for (const row of rows) {
    assert.equal(row.status, 'COMPLETED');
    assert.equal(row.attempt_count, rollback && row.id === first.id ? 2 : 1);
  }
  assert.equal(await check(), writer);
  await outbox.replay();
  await outbox.check('SENT', 0);
  t.diagnostic(
    `workers=${count}, blocked=${count - 1}, rollback=${rollback}, first PID=${first.pid}, ` +
      `winner PID=${winner.pid}, writer XID=${writer}, applied=1`,
  );
  return {
    completed: rows.filter((row) => row.status === 'COMPLETED').length,
    retried: rows.filter((row) => row.attempt_count > 1).length,
    winners: winners.length,
    firstWon: winner === first,
  };
}

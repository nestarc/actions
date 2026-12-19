import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const route = { consumer: 'member-state.v1', eventType: 'member.state.changed', schemaVersion: 1 };

// Fresh transport IDs force retries through the business version check.
export async function deliver(source, message, { before, after, baseline = false } = {}) {
  let session, result, handlerError;
  async function handle(payload, ctx) {
    try {
      assert.equal(ctx.messageId, message.messageId);
      assert.deepEqual(payload, message.payload);
      [session] = await ctx.tx.$queryRawUnsafe(
        'SELECT pg_backend_pid() AS pid, pg_current_xact_id()::text AS xid',
      );
      before?.(session);
      const [row] = await ctx.tx.$queryRawUnsafe(
        'SELECT apply_revision($1::jsonb) AS result',
        JSON.stringify({
          tenant_id: ctx.scope.id,
          member_id: payload.memberId,
          version: payload.version,
          action_id: payload.actionId,
          role: payload.role,
          generation_id: payload.generationId,
          previous_generation_id: payload.previousGenerationId,
          grant_id: payload.grantId,
        }),
      );
      result = row.result;
      await after?.(session);
    } catch (error) {
      // The Inbox records a failed handler internally. Preserve its cause for the test.
      handlerError = error;
      throw error;
    }
  }
  const id = await source.withInbox(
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
    async (inbox) => {
      const receipt = await inbox.accept(message);
      assert.equal(receipt.kind, 'accepted');
      const claims = await inbox.runOnce();
      if (handlerError) throw handlerError;
      assert.equal(claims, 1);
      return receipt.id;
    },
  );
  assert.equal(typeof result, 'string');
  const completion = await source.pool.query(
    `SELECT xmin::text AS xid FROM nestarc_inbox
      WHERE id=$1 AND status='COMPLETED' AND attempt_count=1`,
    [id],
  );
  assert.deepEqual(completion.rows, [{ xid: session.xid }]);
  // The initial versions are in the base snapshot. Later revisions must be
  // journaled by the very transaction that completed this delivery.
  if (
    result === 'applied' &&
    !baseline &&
    (message.payload.version > 1 || message.payload.previousGenerationId)
  ) {
    const change = await source.pool.query(
      "SELECT xmin::text AS xid FROM changes WHERE event->>'action_id'=$1",
      [message.payload.actionId],
    );
    assert.deepEqual(change.rows, completion.rows);
  }
  return result;
}

async function observeBlock(pool, holder, waiter) {
  const deadline = performance.now() + 8000;
  do {
    const { rowCount } = await pool.query(
      `SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND pid=$2 AND wait_event_type='Lock'
          AND $1::int=ANY(pg_blocking_pids(pid)) AND query LIKE '%apply_revision%'`,
      [holder.pid, waiter.pid],
    );
    if (rowCount === 1) return;
    await delay(10);
  } while (performance.now() < deadline);
  assert.fail(`Worker ${waiter.pid} did not block on ${holder.pid}`);
}

export async function race(t, source, first, second, whileBlocked) {
  assert.equal(first.scope.id, second.scope.id);
  assert.equal(first.payload.memberId, second.payload.memberId);
  const staged = Promise.withResolvers();
  const release = Promise.withResolvers();
  const leader = deliver(source, first, {
    after(session) {
      staged.resolve(session);
      return release.promise;
    },
  });
  let follower;
  try {
    const holder = await Promise.race([staged.promise, leader]);
    const started = Promise.withResolvers();
    follower = deliver(source, second, { before: started.resolve });
    const waiter = await Promise.race([started.promise, follower]);
    assert.notEqual(holder.pid, waiter.pid);
    assert.notEqual(holder.xid, waiter.xid);
    await observeBlock(source.pool, holder, waiter);
    t.diagnostic(
      `${first.payload.memberId} v${second.payload.version} PID ${waiter.pid} blocked by v${first.payload.version} PID ${holder.pid}`,
    );
    await whileBlocked();
  } finally {
    release.resolve();
    await Promise.allSettled([leader, follower]);
  }
  return Promise.all([leader, follower]);
}

import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { actor, input, name } from '../../tests/postgres/fixture.cjs';
import { reissue, setup, withdraw } from './postgres-helpers.mjs';
import { instrument, measure } from './write-audit.mjs';
import { checkpoints } from './frozen/checkpoints.mjs';

const observe = checkpoints('recovery');

async function worker(ctx, mode, atBarrier) {
  const child = fork(
    new URL('./recovery-worker.mjs', import.meta.url),
    [ctx.db.schema, ctx.actionId, mode],
    { execArgv: [], timeout: 15000 },
  );
  const closed = once(child, 'close');
  const next = () =>
    Promise.race([
      once(child, 'message').then(([value]) => value),
      closed.then(([code, signal]) =>
        assert.fail(`${mode} worker exited early (${code}, ${signal})`),
      ),
    ]);
  try {
    const report = await next();
    assert.ok(Number.isInteger(report.backend));
    report.workerPid = child.pid;
    if (mode !== 'retry') {
      assert.equal(report.mode, mode);
      await atBarrier(report);
      if (mode !== 'lostAck') {
        assert.ok(child.kill('SIGKILL'));
        assert.deepEqual(await closed, [null, 'SIGKILL']);
        return report;
      }
      const lost = next();
      child.send('disconnect');
      assert.deepEqual(await lost, {
        backend: report.backend,
        calls: 1,
        error: 'Connection terminated unexpectedly',
        completions: 0,
        discarded: true,
      });
    }
    assert.deepEqual(await closed, [0, null]);
    return report;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
}

// Observe the worker's own XID from a separate backend. Poll the database
// for the required state instead of guessing how long COMMIT or cleanup takes.
async function waitForTransaction(ctx, { backend, staged }, outcome, activity) {
  const deadline = performance.now() + 5000;
  let row;
  do {
    const { rows } = await ctx.db.owner.query(
      `SELECT pg_xact_status($1::xid8) AS outcome,
              (SELECT state FROM pg_stat_activity WHERE pid=$2) AS activity`,
      [staged.xid, backend],
    );
    row = rows[0];
    if (row.outcome === outcome && row.activity === activity) return row;
    await delay(10);
  } while (performance.now() < deadline);
  assert.deepEqual(row, { outcome, activity });
  return row;
}

async function interrupt(t, ctx, mode) {
  const committed = mode === 'lostAck';
  const hasReceipt = committed || mode === 'beforeCommit';
  let visible;
  const first = await worker(ctx, mode, async (report) => {
    const { staged, backend } = report;
    assert.match(staged.xid, /^[0-9]+$/);
    assert.deepEqual(staged, {
      xid: staged.xid,
      state: hasReceipt ? 'executed' : 'approved',
      result: hasReceipt ? input : null,
      role: input.role,
      version: 2,
      outbox: Number(mode !== 'role'),
      executions: Number(hasReceipt),
    });
    const transaction = await waitForTransaction(
      ctx,
      report,
      committed ? 'committed' : 'in progress',
      committed ? 'idle' : 'idle in transaction',
    );
    // Before cutting the socket, prove the complete receipt and effects are
    // already visible. Before SIGKILL, require that none are visible.
    visible = await ctx.service.get(actor, ctx.actionId);
    assert.equal(visible.state, committed ? 'executed' : 'approved');
    await ctx.check(ctx.original, visible);
    await measure(ctx, 1, committed ? backend : undefined);
    observe(t.name + '/barrier', {
      staged: staged.state,
      outbox: staged.outbox,
      executions: staged.executions,
      transaction: transaction.outcome,
      visible: visible.state,
    });
  });
  const outcome = committed ? 'committed' : 'aborted';
  const transaction = await waitForTransaction(ctx, first, outcome, null);
  const stored = await ctx.service.get(actor, ctx.actionId);
  assert.deepEqual(stored, visible);
  if (committed) {
    assert.deepEqual(stored, {
      ...ctx.approved,
      state: 'executed',
      next: 'inspect_result',
      result: input,
    });
  } else assert.deepEqual(stored, ctx.approved);
  const ledger = await ctx.check(ctx.original, stored);
  await measure(ctx, 1, committed ? first.backend : undefined);
  observe(t.name + '/disconnect', {
    transaction: transaction.outcome,
    closed: transaction.activity === null,
    visible: ledger.state,
    outbox: ledger.outbox,
    executions: ledger.executions,
  });
  t.diagnostic(
    `worker=${first.workerPid} backend=${first.backend} XID ${first.staged.xid} ${outcome}, ` +
      (committed ? 'connection lost with 0 COMMIT completions' : 'SIGKILL'),
  );
  return { stored, backend: first.backend };
}

for (const mode of ['role', 'outbox', 'beforeCommit', 'lostAck']) {
  for (const authority of ['original', 'withdrawn', 'reissued']) {
    test(`P08-6 / ${mode} / retry with permission ${authority}`, async (t) => {
      const ctx = await setup(t);
      await instrument(ctx.db);
      const first = await interrupt(t, ctx, mode);
      let live = ctx.original;
      if (authority !== 'original') {
        await withdraw(ctx.db.owner, live);
        live = authority === 'reissued' ? await reissue(ctx.db.owner, ctx.original) : null;
      }
      await ctx.check(live, first.stored);

      // Two fresh processes, the same action ID and no receipt passed via IPC.
      const sessions = new Set([first.backend]);
      let stored = first.stored;
      let attempts = 1;
      let writer = mode === 'lostAck' ? first.backend : undefined;
      for (let retry = 1; retry <= 2; retry++) {
        const result = await worker(ctx, 'retry');
        assert.ok(!sessions.has(result.backend));
        sessions.add(result.backend);
        const canWrite = stored.state === 'approved' && authority === 'original';
        assert.equal(result.calls, Number(canWrite));
        if (canWrite) {
          attempts++;
          writer = result.backend;
          stored = { ...ctx.approved, state: 'executed', next: 'inspect_result', result: input };
        }
        if (stored.state === 'executed') {
          assert.deepEqual(result.receipt, stored);
          assert.equal(result.error, undefined);
        } else {
          assert.equal(result.error, authority === 'withdrawn' ? 'FORBIDDEN' : 'STALE_PLAN');
          assert.equal(result.receipt, undefined);
        }
        assert.deepEqual(await ctx.service.get(actor, ctx.actionId), stored);
        await ctx.check(live, stored);
        const audit = await measure(ctx, attempts, writer);
        observe(t.name + '/retry-' + retry, {
          calls: result.calls,
          reply: result.error ?? result.receipt.state,
          attempts: audit.attempts,
          commits: audit.writers.length,
        });
        t.diagnostic(
          `retry=${retry} worker=${result.workerPid} backend=${result.backend} handler=${result.calls} ` +
            `outcome=${result.error ?? (canWrite ? 'commit' : 'replay')} ` +
            `attempts=${audit.attempts} committed=${audit.writers.length} writer=${audit.writers[0] ?? 'none'}`,
        );
      }
    });
  }
}

test('P08-6 / lostAck / replay still requires caller inspection rights', async (t) => {
  const ctx = await setup(t);
  await instrument(ctx.db);
  const first = await interrupt(t, ctx, 'lostAck');
  const key = [actor.tenantId, actor.agentId, name];
  const removed = await ctx.db.owner.query(
    `DELETE FROM demo_permissions WHERE tenant_id=$1 AND subject_type='agent'
       AND subject_id=$2 AND permission=$3`,
    key,
  );
  assert.equal(removed.rowCount, 1);
  const denied = await worker(ctx, 'retry');
  assert.equal(denied.error, 'FORBIDDEN');
  assert.equal(denied.receipt, undefined);
  assert.equal(denied.calls, 0);
  await ctx.check(ctx.original, first.stored);
  const before = await measure(ctx, 1, first.backend);
  observe(t.name + '/denied', {
    calls: denied.calls,
    reply: denied.error,
    commits: before.writers.length,
  });

  await ctx.db.owner.query(
    `INSERT INTO demo_permissions (tenant_id, subject_type, subject_id, permission)
       VALUES ($1,'agent',$2,$3)`,
    key,
  );
  const restored = await worker(ctx, 'retry');
  assert.equal(new Set([first.backend, denied.backend, restored.backend]).size, 3);
  assert.equal(restored.calls, 0);
  assert.deepEqual(restored.receipt, first.stored);
  await ctx.check(ctx.original, first.stored);
  const after = await measure(ctx, 1, first.backend);
  observe(t.name + '/restored', {
    calls: restored.calls,
    reply: restored.receipt.state,
    commits: after.writers.length,
  });
  t.diagnostic(
    `inspection denied on backend ${denied.backend}, restored on ${restored.backend}, handler calls=0, committed=1`,
  );
});

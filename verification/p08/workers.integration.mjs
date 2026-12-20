import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ActionError } from '@nestarc/actions';
import { actor, input } from '../../tests/postgres/fixture.cjs';
import { buildCandidate } from './candidate.mjs';
import { instrument, measure } from './write-audit.mjs';
import { reissue, setup, waitForBlock, withdraw, withGate } from './postgres-helpers.mjs';
import { checkpoints } from './frozen/checkpoints.mjs';

const observe = checkpoints('workers');

async function abortFirstWrite({ owner }) {
  await owner.query(`
    CREATE FUNCTION p08_abort_first() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF currval('p08_attempts') = 1 THEN
        RAISE EXCEPTION 'injected first execution failure'
          USING ERRCODE = '23514', CONSTRAINT = 'p08_abort_first';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER p08_abort_first BEFORE INSERT ON nestarc_action_events
      FOR EACH ROW WHEN (NEW.state = 'executed') EXECUTE FUNCTION p08_abort_first();
  `);
}

// PostgreSQL can put followers behind another tuple waiter. Require one
// direct waiter on the gate and a path to it from every other worker PID.
async function queue(t, db, n, gate, expectedLeader) {
  const deadline = performance.now() + 5000;
  let rows;
  do {
    ({ rows } = await db.owner.query(
      `
      SELECT pid, pg_blocking_pids(pid) AS blockers
        FROM pg_locks WHERE locktype='relation' AND granted AND mode='RowShareLock'
          AND relation='nestarc_actions'::regclass AND pid <> $1`,
      [gate],
    ));
    const heads = rows.filter(({ blockers }) => blockers.includes(gate));
    if (rows.length === n && heads.length === 1) {
      const leader = heads[0].pid;
      const reached = new Set([leader]);
      for (let size = 0; size < reached.size; ) {
        size = reached.size;
        for (const { pid, blockers } of rows) {
          if (blockers.some((p) => reached.has(p))) reached.add(pid);
        }
      }
      if (reached.size === n) {
        if (expectedLeader !== undefined) assert.equal(leader, expectedLeader);
        observe(t.name + '/queue-' + n, { waiting: reached.size, heads: heads.length });
        t.diagnostic(`workers=${n} gate=${gate} head=${leader} PIDs=[${[...reached]}]`);
        return { leader, workers: reached };
      }
    }
    await delay(10);
  } while (performance.now() < deadline);
  assert.fail(`Missing queue of ${n} workers behind ${gate}: ${JSON.stringify(rows)}`);
}

async function launch(t, ctx, n, gate, start, atLedger = false) {
  const { db, actionId } = ctx;
  const run = () => buildCandidate(db, 'issuance').execute(actor, actionId);
  const first = start(run());
  const leader = await waitForBlock(
    t,
    db,
    gate,
    'execute',
    undefined,
    atLedger ? 'nestarc_action_events' : undefined,
  );
  const results = start(Promise.allSettled([first, ...Array.from({ length: n - 1 }, run)]));
  const { workers } = await queue(t, db, n, gate, leader);
  await ctx.check(ctx.original);
  await measure(ctx, Number(atLedger));
  return { first, leader, results, workers };
}

function failure(error) {
  assert.equal(error.code, '23514');
  assert.equal(error.constraint, 'p08_abort_first');
  return true;
}

// Validate every worker outcome. One committed update may yield many
// successful receipts, including the independent post-race retry.
async function verify(t, ctx, batch, live, { attempts, writer, failed = false, forbidden = 0 }) {
  const results = await batch.results;
  const remaining = results.slice(Number(failed));
  if (failed) {
    assert.equal(results[0].status, 'rejected');
    failure(results[0].reason);
  }
  const receipt = writer ? remaining[0].value : ctx.approved;
  if (writer) {
    assert.ok(batch.workers.has(writer));
    assert.equal(receipt?.state, 'executed');
    assert.equal(receipt.actionId, ctx.actionId);
    assert.deepEqual(receipt.result, input);
  }
  let denials = 0;
  for (const result of remaining) {
    if (writer) {
      assert.equal(result.status, 'fulfilled');
      assert.deepEqual(result.value, receipt);
    } else {
      assert.equal(result.status, 'rejected');
      assert.ok(result.reason instanceof ActionError);
      if (result.reason.code === 'FORBIDDEN') denials++;
      else assert.equal(result.reason.code, 'STALE_PLAN');
    }
  }
  assert.equal(denials, forbidden);
  await ctx.check(live, receipt);
  await measure(ctx, attempts, writer);
  assert.deepEqual(await ctx.service.get(actor, ctx.actionId), receipt);
  if (writer) assert.deepEqual(await ctx.execute(), receipt);
  else await assert.rejects(ctx.execute(), { code: 'STALE_PLAN' });
  const ledger = await ctx.check(live, receipt);
  const audit = await measure(ctx, attempts, writer);
  const receipts = results.filter((r) => r.status === 'fulfilled').length;
  const stale = results.filter((r) => r.reason?.code === 'STALE_PLAN').length;
  const aborted = results.filter((r) => r.reason?.code === '23514').length;
  const commits = audit.writers.length;
  if (batch.racing) {
    // Either side may win. Preserve the single in-flight old-row exception.
    const n = batch.workers.size;
    const workerWon = receipts === n && audit.attempts === 1 && commits === 1;
    const changeWon =
      stale + denials === n && denials <= 1 && audit.attempts === 0 && commits === 0;
    observe(t.name + '/retry', {
      settled: results.length,
      allowedOrder: workerWon || changeWon,
      consistent: [ledger.changes, ledger.executions, ledger.outbox].every(
        (count) => count === commits,
      ),
    });
  } else {
    observe(t.name + '/retry', {
      receipts,
      forbidden: denials,
      stale,
      aborted,
      attempts: audit.attempts,
      commits,
      outbox: ledger.outbox,
    });
  }
  t.diagnostic(
    `attempts=${audit.attempts} committed=${audit.writers.length} writer=${audit.writers[0] ?? 'none'} ` +
      `receipts=${writer ? remaining.length : 0} forbidden=${denials} stale=${writer ? 0 : remaining.length - denials} aborted=${Number(failed)}`,
  );
}

// The leader has locked the action and is still before the approver lookup.
// Withdraw and reissue twice in separate transactions while all workers wait.
async function beforeLookup(t, ctx, n) {
  const { db, original } = ctx;
  await withGate(db, async (gate, pid, start) => {
    await gate.query('SELECT 1 FROM demo_grants WHERE tenant_id=$1 AND grant_id=$2 FOR UPDATE', [
      actor.tenantId,
      actor.grantId,
    ]);
    const batch = await launch(t, ctx, n, pid, start);
    let live = original;
    for (let cycle = 0; cycle < 2; cycle++) {
      await withGate(db, async (change) => {
        await withdraw(change, live);
        await change.query('COMMIT');
      });
      await ctx.check(null);
      const fresh = await withGate(db, async (change) => {
        const id = await reissue(change, original);
        await change.query('COMMIT');
        return id;
      });
      assert.notEqual(fresh, live);
      live = fresh;
      await ctx.check(live);
    }
    await gate.query('COMMIT');
    await verify(t, ctx, batch, live, { attempts: 0 });
  });
}

async function permissionFirst(t, ctx, n, mode) {
  const { db, original } = ctx;
  await withGate(db, async (gate, pid, start) => {
    await withdraw(gate, original);
    const batch = await launch(t, ctx, n, pid, start);
    if (mode === 'gap') {
      await gate.query('COMMIT');
      await batch.results;
      await ctx.check(null);
      const live = await reissue(db.owner, original);
      await verify(t, ctx, batch, live, { attempts: 0, forbidden: n });
      return;
    }
    const replacement = await reissue(gate, original);
    if (mode === 'rollback') {
      await gate.query('ROLLBACK');
      await verify(t, ctx, batch, original, { attempts: 1, writer: batch.leader });
    } else {
      await gate.query('COMMIT');
      await assert.rejects(batch.first, { code: 'FORBIDDEN' });
      await verify(t, ctx, batch, replacement, { attempts: 0, forbidden: 1 });
    }
  });
}

// Pause followers at their delegation lookup after the leader releases the
// action. The queued table lock belongs only to this disposable schema.
async function waitForFence(db, pid, leader) {
  const deadline = performance.now() + 5000;
  do {
    const { rowCount } = await db.owner.query(
      `SELECT 1 FROM pg_locks WHERE pid=$1 AND relation='demo_grants'::regclass
        AND NOT granted AND mode='AccessExclusiveLock' AND $2=ANY(pg_blocking_pids(pid))`,
      [pid, leader],
    );
    if (rowCount === 1) return;
    await delay(10);
  } while (performance.now() < deadline);
  assert.fail('The delegation lock did not wait for the leader');
}

async function workerFirst(t, ctx, n, fail, undo) {
  const { db, original } = ctx;
  if (fail) await abortFirstWrite(db);
  // Release the ledger first on any failure. Both the permission DELETE and
  // the delegation lock can then finish before the worker promises drain.
  await withGate(db, async (change, changer, startWorkers) => {
    await withGate(db, async (pause, gate) => {
      const batch = await withGate(db, async (ledger, pid, startBlocked) => {
        await ledger.query('LOCK TABLE nestarc_action_events IN SHARE MODE');
        const running = await launch(t, ctx, n, pid, startWorkers, true);
        const deleting = startBlocked(withdraw(change, original));
        await waitForBlock(t, db, running.leader, 'withdraw', changer);
        const pausing = startBlocked(
          pause.query('LOCK TABLE demo_grants IN ACCESS EXCLUSIVE MODE'),
        );
        await waitForFence(db, gate, running.leader);
        await ledger.query('COMMIT');
        await Promise.all([deleting, pausing]);
        return running;
      });

      const { workers: followers, leader: next } = await queue(t, db, n - 1, gate);
      assert.deepEqual(followers, new Set([...batch.workers].filter((p) => p !== batch.leader)));
      if (fail) await assert.rejects(batch.first, failure);
      const receipt = fail ? ctx.approved : await batch.first;
      await ctx.check(original, receipt);
      await measure(ctx, 1, fail ? undefined : batch.leader);
      const replacement = await reissue(change, original);
      await change.query(undo ? 'ROLLBACK' : 'COMMIT');
      const live = undo ? original : replacement;
      await ctx.check(live, receipt);
      await pause.query('COMMIT');
      await verify(t, ctx, batch, live, {
        attempts: fail && undo ? 2 : 1,
        writer: fail ? (undo ? next : undefined) : batch.leader,
        failed: fail,
      });
    });
  });
}

// Start everyone together. Let the database order the permission replacement
// against the first lookup after the action row is released.
async function race(t, ctx, n) {
  const { db, original, actionId } = ctx;
  await withGate(db, async (change, _, start) => {
    const batch = await withGate(db, async (gate, pid) => {
      await gate.query("SELECT set_config('nestarc.tenant_id',$1,true)", [actor.tenantId]);
      const locked = await gate.query(
        'SELECT 1 FROM nestarc_actions WHERE tenant_id=$1 AND action_id=$2 FOR UPDATE',
        [actor.tenantId, actionId],
      );
      assert.equal(locked.rowCount, 1);
      const results = start(
        Promise.allSettled(
          Array.from({ length: n }, () => buildCandidate(db, 'issuance').execute(actor, actionId)),
        ),
      );
      const queued = await queue(t, db, n, pid);
      await ctx.check(original);
      await measure(ctx, 0);
      await Promise.all([gate.query('COMMIT'), withdraw(change, original)]);
      return { results, ...queued, racing: true };
    });
    const live = await reissue(change, original);
    await change.query('COMMIT');
    const results = await batch.results;
    if (results.some((result) => result.status === 'fulfilled')) {
      await verify(t, ctx, batch, live, { attempts: 1, writer: batch.leader });
    } else {
      // Only one statement could have waited on the deleted row. All later
      // lookups must see the replacement in the same atomic change.
      const forbidden = results.filter((r) => r.reason.code === 'FORBIDDEN').length;
      assert.ok(forbidden <= 1);
      await verify(t, ctx, batch, live, { attempts: 0, forbidden });
    }
  });
}

const cases = [
  ['two reissues before lookup', beforeLookup],
  ['withdrawal gap', (t, ctx, n) => permissionFirst(t, ctx, n, 'gap')],
  ['replacement during lookup', (t, ctx, n) => permissionFirst(t, ctx, n, 'replace')],
  ['replacement rolls back during lookup', (t, ctx, n) => permissionFirst(t, ctx, n, 'rollback')],
  ['worker commits before replacement', (t, ctx, n) => workerFirst(t, ctx, n, false, false)],
  ['worker commits and replacement aborts', (t, ctx, n) => workerFirst(t, ctx, n, false, true)],
  ['worker aborts before replacement', (t, ctx, n) => workerFirst(t, ctx, n, true, false)],
  ['worker and replacement abort', (t, ctx, n) => workerFirst(t, ctx, n, true, true)],
  ['race after release of the action row', race],
];
for (const n of [2, 8, 20]) {
  for (const [name, run] of cases) {
    test(`P08-5 / ${n} workers / ${name}`, async (t) => {
      const ctx = await setup(t);
      await instrument(ctx.db);
      await run(t, ctx, n);
    });
  }
}

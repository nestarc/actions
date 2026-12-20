import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkpoints } from './frozen/checkpoints.mjs';
import { setTimeout as sleep } from 'node:timers/promises';
import { append, history, initial, install, promote, query, read, replicate } from './cluster.mjs';

const observe = checkpoints('fencing');

// Stop the first transaction with the witness row locked. Release it only
// after PostgreSQL reports that the second transaction really is waiting.
async function overlap(t, first, second) {
  const held = Promise.withResolvers();
  const opened = Promise.withResolvers();
  const release = Promise.withResolvers();
  const a = first({
    locked: (pid) => {
      held.resolve(pid);
      return release.promise;
    },
  });
  a.catch(held.reject);
  const blocker = await held.promise;
  const b = second({ open: opened.resolve });
  b.catch(opened.reject);
  const results = Promise.allSettled([a, b]);
  try {
    const waiter = await opened.promise;
    const deadline = Date.now() + 5000;
    for (;;) {
      const [row] = await query('W', 'SELECT $1::int=ANY(pg_blocking_pids($2)) AS waiting', [
        blocker,
        waiter,
      ]);
      if (row.waiting) break;
      assert.ok(Date.now() < deadline, 'No witness lock contention');
      await sleep(10);
    }
    t.diagnostic('Witness backend ' + waiter + ' blocked by ' + blocker);
  } finally {
    release.resolve();
    await results;
  }
  const [winner, loser] = await results;
  if (winner.status === 'rejected') throw winner.reason;
  assert.equal(loser.status, 'rejected');
  return [winner.value, loser.reason];
}

test('P08-19 / writer certification and promotion share one serialization point', async (t) => {
  await install(t);
  await append(initial, history[0], { mirror: true });
  await t.test(
    'writer first advances the head and invalidates the old promotion check',
    async (t) => {
      const [position, error] = await overlap(
        t,
        (h) => append(initial, history[1], h),
        (h) => promote(initial, h),
      );
      observe('writer wins', { position, incomplete: /Incomplete/.test(error.message) });
      assert.equal(position, 2);
      assert.match(error.message, /Incomplete/);
      assert.deepEqual(await read(initial), history.slice(0, 2));
      assert.equal(await replicate(initial), 2);
    },
  );
  let second;
  await t.test(
    'promotion first fences a writer that had observed the previous token',
    async (t) => {
      const [token, error] = await overlap(
        t,
        (h) => promote(initial, h),
        (h) => append(initial, history[2], h),
      );
      assert.match(error.message, /Fenced/);
      second = observe('promotion wins', token);
      assert.deepEqual(second, { owner: 'B', epoch: 2 });
      assert.equal((await query('A', 'SELECT * FROM entries')).length, 2);
      await assert.rejects(read(initial), /Fenced/);
    },
  );
  await t.test(
    'loss of the witness transaction leaves a durable but invisible orphan',
    async () => {
      const orphan = { ...history[2], id: 'aborted', role: 'member' };
      let terminated = false;
      await assert.rejects(
        append(second, orphan, {
          staged: async (pid) => {
            const [row] = await query('W', 'SELECT pg_terminate_backend($1,3000) AS stopped', [
              pid,
            ]);
            terminated = row.stopped;
          },
        }),
        /terminat|closed|not queryable|connection error/i,
      );
      assert.ok(terminated);
      const [raw] = await query('B', 'SELECT body FROM entries WHERE pos=3');
      assert.deepEqual(JSON.parse(raw.body), orphan);
      observe('kill witness', {
        terminated,
        orphan: JSON.parse(raw.body).id,
        visible: (await read(second)).length,
      });
      assert.deepEqual(await read(second), history.slice(0, 2));
      assert.equal(await append(second, history[2], { mirror: true }), 3);
      assert.deepEqual(await read(second), history.slice(0, 3));
      assert.equal((await query('B', 'SELECT * FROM entries WHERE pos=3')).length, 2);
    },
  );
  let third;
  await t.test(
    'only one promotion wins and the original A token stays stale after A → B → A',
    async (t) => {
      const [token, error] = await overlap(
        t,
        (h) => promote(second, h),
        (h) => promote(second, h),
      );
      assert.match(error.message, /Fenced/);
      third = observe('race promotions', token);
      assert.deepEqual(third, { owner: 'A', epoch: 3 });
      await assert.rejects(append(initial, history[3]), /Fenced/);
      await assert.rejects(append(second, history[3]), /Fenced/);
      await assert.rejects(promote(initial), /Fenced/);
      assert.deepEqual(await read(third), history.slice(0, 3));
    },
  );
  await t.test('concurrent retries and obsolete owners cannot publish a second copy', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 24 }, (_, i) =>
        append([initial, second, third][i % 3], history[3], { mirror: true }),
      ),
    );
    for (const [i, result] of results.entries()) {
      if (i % 3 === 2) assert.deepEqual(result, { status: 'fulfilled', value: 4 });
      else assert.match(result.reason.message, /Fenced/);
    }
    observe(
      'retry across three epochs',
      results.map((r) =>
        r.status === 'fulfilled'
          ? r.value
          : /Fenced/.test(r.reason.message)
            ? 'fenced'
            : 'unexpected',
      ),
    );
    const next = observe('promote after retries', await promote(third));
    assert.deepEqual(await read(next), history);
    assert.equal(await append(next, history[3]), 4);
    for (const node of ['A', 'B'])
      assert.equal(
        observe(
          'copies on ' + node,
          (await query(node, 'SELECT * FROM entries WHERE pos=4')).length,
        ),
        1,
      );
  });
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkpoints } from './frozen/checkpoints.mjs';
import { append, history, initial, promote, query, read } from './cluster.mjs';

const observe = checkpoints('failover-restore');

test('P08-18 / after primary volume loss and two restarts, preserve the exact certified generation', async () => {
  await assert.rejects(read(initial), /Server removed/);
  const [{ pos, digest }] = await query('W', 'SELECT pos,digest FROM fence');
  assert.equal(observe('surviving position', pos), history.length);
  const next = await promote(initial);
  assert.deepEqual(observe('promote B', next), { owner: 'B', epoch: 2 });
  assert.deepEqual(await query('W', 'SELECT pos,digest FROM fence'), [{ pos, digest }]);
  assert.deepEqual(await read(next), history);
  await assert.rejects(read(initial), /Fenced/);
  assert.equal(observe('retry a2', await append(next, history[1])), 2);
  await assert.rejects(append(next, { ...history[1], role: null }), /Conflicting retry/);
  assert.deepEqual(await read(next), history);
  const deletion = { id: 'b2', generation: 'new', version: 2, role: null };
  await assert.rejects(append(next, deletion, { mirror: true }), /Server removed/);
  assert.deepEqual(await read(next), history);
  // Explicit single-copy mode can still advance, with reduced redundancy.
  assert.equal(observe('delete in single-copy mode', await append(next, deletion)), 5);
  await assert.rejects(append(next, deletion, { mirror: true }), /Server removed/);
  const rows = await read(next);
  assert.deepEqual(rows, [...history, deletion]);
  observe(
    'recovered history',
    rows.map((e) => e.id),
  );
});

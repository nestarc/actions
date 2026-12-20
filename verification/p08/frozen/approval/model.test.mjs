import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { check, load } from '../replay.mjs';
import { events, initial, observe, reconstruct, step } from './model.mjs';

const name = ({ phase, grant }) => phase + '/' + grant;
const barred = ({ phase, grant }) =>
  phase === 'done' || (phase === 'ready' && grant !== 'original');
const { inputs, expected } = reconstruct();

test('P08-3 / pinned witnesses and weakened rules match every transition', () => {
  const { inputs: runs } = load('continuity');
  const rows = runs.map(({ key, rule, events }) => {
    assert.ok(['guarded', 'ignoreIssuance', 'ignoreLock'].includes(rule));
    return { key, steps: observe(events, initial, rule === 'guarded' ? {} : { [rule]: true }) };
  });
  check('continuity', runs, rows);
});

test('P08-3 / check every event from every reachable approval state', () => {
  const reachable = new Map([[name(initial), initial]]);
  for (const [from, state] of reachable) {
    for (const event of events) {
      const next = step(state, event);
      const to = name(next);
      if (!reachable.has(to)) reachable.set(to, next);
      if (next.phase === 'held') assert.equal(next.grant, 'original');
      if (next.reply === 'committed') {
        assert.equal(from, 'held/original');
        assert.equal(to, 'done/original');
      }
      // After a grant change or commit, no successor can leave the barred set.
      if (next.reply === 'changed' || next.reply === 'committed') assert.ok(barred(next));
      if (barred(state)) {
        assert.ok(barred(next));
        assert.notEqual(next.reply, 'committed');
      }
      if (state.phase === 'done') {
        assert.equal(next.phase, 'done');
        if (event.startsWith('lookup ')) assert.equal(next.reply, 'replay');
      }
    }
  }
  assert.equal(reachable.size, 7);
  assert.equal(events.length, 7);
});

test('P08-3 / held locks exclude both changes and abort releases the lock', () => {
  for (const loss of ['absent', 'replaced']) {
    const change = 'change ' + loss;
    assert.equal(step(initial, change).reply, 'changed');
    for (const grant of ['original', 'absent', 'replaced']) {
      const held = { phase: 'held', grant };
      assert.deepEqual(step(held, change), { event: change, reply: 'waiting', ...held });
      assert.deepEqual(step(held, 'abort'), {
        event: 'abort',
        reply: 'rolledBack',
        phase: 'ready',
        grant,
      });
    }
  }
});

test('P08-3 / normal commit and six concrete concurrency witnesses', () => {
  for (const [prefix, replies] of [
    ['execute', 'acquired committed'],
    ['deleteFirst/replace/execute', 'changed forbidden changed stale'],
    ['replaceFirst/execute', 'changed forbidden stale'],
    ['undoDelete/execute', 'idle acquired committed replay'],
    ['replaceBefore', 'idle changed stale'],
    [
      'workerDelete/execute/replace/execute',
      'acquired waiting committed changed replay changed replay',
    ],
    [
      'workerDeleteFail/execute/replace/execute',
      'acquired waiting rolledBack changed forbidden changed stale',
    ],
  ]) {
    const ops = prefix.split('/');
    const i = inputs.findIndex((row) => ops.every((op, j) => row.ops[j] === op));
    assert.notEqual(i, -1, prefix);
    const samples = expected[i].steps.slice(0, ops.length).flatMap((group) => group.steps);
    assert.deepEqual(
      samples.map((s) => s.reply),
      replies.split(' '),
      prefix,
    );
  }
});

for (const [guard, prefix, loss, protectedReply] of [
  ['ignoreIssuance', ['change replaced', 'lookup current'], 'replaced', 'stale'],
  ['ignoreLock', ['lookup current', 'change absent'], 'absent', 'waiting'],
]) {
  test('P08-3 / ' + guard + ' permits a commit after loss', () => {
    const sequence = [...prefix, 'finish'];
    const guarded = observe(sequence);
    assert.equal(guarded[1].reply, protectedReply);
    assert.deepEqual(
      [name(guarded[2]), guarded[2].reply],
      guard === 'ignoreIssuance' ? ['ready/replaced', 'idle'] : ['done/original', 'committed'],
    );
    const mutant = { [guard]: true };
    const trace = observe(sequence, initial, mutant);
    assert.equal(name(trace[1]), 'held/' + loss);
    assert.deepEqual(trace[2], { event: 'finish', reply: 'committed', phase: 'done', grant: loss });
    // A witness must change the grant, acquire and commit. Check shorter prefixes directly.
    for (const a of events) {
      for (const b of events) {
        const pair = observe([a, b], initial, mutant);
        assert.ok(pair.every((s) => s.reply !== 'committed' || s.grant === 'original'));
      }
    }
  });
}

test('P08-4 / reconstruct the sealed four-command schedules and their complete traces', () => {
  const pinned = load('approval');
  assert.equal(inputs.length, 232);
  assert.equal(pinned.inputs.length, inputs.length);
  assert.equal(new Set(inputs.map((row) => row.ops.join('/'))).size, 232);
  assert.ok(inputs.every((row) => row.ops.length === 4));
  const paths = expected.map((row) => row.steps);
  const sequences = new Set();
  const states = new Set();
  const transitions = new Set();
  const counts = {};
  for (const [i, path] of paths.entries()) {
    assert.deepEqual(inputs[i], pinned.inputs[i]);
    assert.deepEqual(expected[i], pinned.expected[i], inputs[i].key);
    const samples = path.flatMap((group) => group.steps);
    sequences.add(samples.map((s) => s.event).join('|'));
    let from = name(initial);
    for (const sample of samples) {
      transitions.add(from + '/' + sample.event);
      from = name(sample);
      states.add(from);
      counts[sample.reply] = (counts[sample.reply] ?? 0) + 1;
    }
  }
  assert.equal(sequences.size, 232);
  assert.equal(states.size, 7);
  assert.equal(transitions.size, 23);
  assert.deepEqual(counts, {
    acquired: 172,
    committed: 88,
    rolledBack: 84,
    replay: 94,
    forbidden: 86,
    stale: 122,
    changed: 577,
    waiting: 68,
    idle: 42,
  });
  assert.equal(
    Object.values(counts).reduce((sum, n) => sum + n, 0),
    1333,
  );
  assert.equal(
    createHash('sha256').update(JSON.stringify(paths)).digest('hex'),
    '79b42e1d3141e0ec4af7abf3dc9f6378a1cc3117dc45b2d65d0159f82bcbd385',
  );
});

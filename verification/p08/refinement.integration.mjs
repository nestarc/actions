import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { load, check } from './frozen/replay.mjs';
import { postgresDriver } from './postgres-driver.mjs';

const { inputs, expected } = load('approval');

async function execute(driver, ops) {
  const steps = [];
  for (const op of ops) steps.push({ op, steps: await driver(op) });
  return steps;
}

function compare(actual, target) {
  assert.equal(actual.length, target.length);
  for (const [i, { op, steps }] of actual.entries()) {
    assert.equal(op, target[i].op);
    const prefix = actual
      .slice(0, i + 1)
      .map((group) => group.op)
      .join(' → ');
    assert.deepEqual(steps, target[i].steps, 'First differing command ' + prefix);
  }
}

for (const policy of ['issuance', 'example']) {
  const observed = new Map();
  for (const [i, { key, ops }] of inputs.entries()) {
    test('P08-4 / ' + policy + ' / ' + ops.join(' → '), async (t) => {
      const steps = await execute(await postgresDriver(t, policy), ops);
      compare(steps, expected[i].steps);
      observed.set(key, { key, steps });
    });
  }

  test('P08-4 / ' + policy + ' coverage', (t) => {
    assert.equal(observed.size, 232);
    const actual = inputs.map(({ key }) => observed.get(key));
    const paths = actual.map(({ steps }) => steps);
    const transitions = new Set();
    const counts = {};
    for (const path of paths) {
      let state = 'ready/original';
      for (const sample of path.flatMap(({ steps }) => steps)) {
        transitions.add(state + '/' + sample.event);
        state = sample.phase + '/' + sample.grant;
        counts[sample.reply] = (counts[sample.reply] ?? 0) + 1;
      }
    }
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    assert.equal(total, 1333);
    assert.equal(transitions.size, 23);
    const digest = createHash('sha256').update(JSON.stringify(paths)).digest('hex');
    assert.equal(digest, '79b42e1d3141e0ec4af7abf3dc9f6378a1cc3117dc45b2d65d0159f82bcbd385');
    check('approval', inputs, actual, policy);
    t.diagnostic(
      `${actual.length} paths matched across ${total} observations and ${transitions.size} state/event pairs`,
    );
    t.diagnostic('Observed replies ' + JSON.stringify(counts));
    t.diagnostic('Historical trace SHA-256 ' + digest);
  });
}

// The legacy worker retains the approval binding but ignores the issuance ID.
// An unrelated failure or a mismatch on the replacement must fail this test.
test('P08-4 / control detects a commit after replacement without the ID check', async (t) => {
  const i = inputs.findIndex(({ ops }) => ops[0] === 'replace' && ops[1] === 'execute');
  assert.notEqual(i, -1);
  const driver = await postgresDriver(t, 'legacy');
  const { inputs: control } = load('legacy');
  const [{ key, ops }] = control;
  assert.deepEqual(ops, inputs[i].ops.slice(0, 2));
  const actual = await execute(driver, ops);
  check('legacy', control, [{ key, steps: actual }]);
  assert.throws(
    () => compare(actual, expected[i].steps.slice(0, 2)),
    (error) => {
      assert.equal(error.code, 'ERR_ASSERTION');
      assert.deepEqual(error.expected, [
        { event: 'lookup current', reply: 'stale', phase: 'ready', grant: 'replaced' },
      ]);
      assert.deepEqual(error.actual, [
        { event: 'lookup current', reply: 'committed', phase: 'done', grant: 'replaced' },
      ]);
      return true;
    },
  );
});

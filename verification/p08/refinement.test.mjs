import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { decodePaths, generatePaths } from './antt/paths.mjs';
import { postgresDriver } from './postgres-driver.mjs';

const paths = generatePaths();
const label = (path) => path.map(({ op }) => op).join(' → ');
const digest = (traces) => createHash('sha256').update(JSON.stringify(traces)).digest('hex');

test('P08-4 / refuse truncated, empty or trailing AnTT data', () => {
  const tree = 'branch withdraw (obs (change absent) changed (ready (lost absent)) ∷ []) end end';
  assert.deepEqual(decodePaths(tree), [
    [
      {
        op: 'withdraw',
        steps: [{ event: 'change absent', reply: 'changed', phase: 'ready', grant: 'absent' }],
      },
    ],
  ]);
  for (const text of ['', tree.slice(0, -4), tree + ' end', 'branch execute ([]) end end']) {
    assert.throws(() => decodePaths(text), { code: 'ERR_ASSERTION' });
  }
});

test('P08-4 / AnTT generated the complete four-command suite', () => {
  assert.equal(paths.length, 232);
  assert.equal(new Set(paths.map(label)).size, paths.length);
  assert.ok(paths.every((path) => path.length === 4));
  const events = paths.map((path) =>
    path.flatMap(({ steps }) => steps.map((s) => s.event)).join('|'),
  );
  assert.equal(new Set(events).size, paths.length);
  const samples = paths.flat().flatMap(({ steps }) => steps);
  assert.equal(samples.length, 1333);
  assert.equal(new Set(samples.map((s) => s.phase + '/' + s.grant)).size, 7);
  assert.equal(new Set(samples.map((s) => s.reply)).size, 9);
});

async function compare(driver, path) {
  const observations = [];
  for (const [index, { op, steps }] of path.entries()) {
    const actual = await driver(op);
    assert.deepEqual(actual, steps, 'First differing command ' + label(path.slice(0, index + 1)));
    observations.push({ op, steps: actual });
  }
  return observations;
}

for (const policy of ['issuance', 'example']) {
  const observed = new Map();
  for (const path of paths) {
    test('P08-4 / ' + policy + ' / ' + label(path), async (t) => {
      observed.set(label(path), await compare(await postgresDriver(t, policy), path));
    });
  }

  test('P08-4 / ' + policy + ' coverage', (t) => {
    assert.equal(observed.size, paths.length);
    const actual = paths.map((path) => observed.get(label(path)));
    const transitions = new Set();
    const counts = {};
    for (const path of actual) {
      let state = 'ready/original';
      for (const sample of path.flatMap(({ steps }) => steps)) {
        transitions.add(state + '/' + sample.event);
        state = sample.phase + '/' + sample.grant;
        counts[sample.reply] = (counts[sample.reply] ?? 0) + 1;
      }
    }
    assert.equal(transitions.size, 23);
    assert.equal(digest(actual), digest(paths));
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    t.diagnostic(
      `${actual.length} paths matched across ${total} observations and ${transitions.size} state/event pairs`,
    );
    t.diagnostic('Observed replies ' + JSON.stringify(counts));
    t.diagnostic('AnTT and PostgreSQL trace SHA-256 ' + digest(actual));
  });
}

// Run an AnTT-generated prefix through the legacy execution policy,
// which does not consult the saved issuance ID. Only the known concrete
// mismatch is evidence that the comparison detects a missing check.
test('P08-4 / control detects a commit after replacement without the ID check', async (t) => {
  const prefix = paths
    .find((path) => path[0].op === 'replace' && path[1].op === 'execute')
    .slice(0, 2);
  const driver = await postgresDriver(t, 'legacy');
  await assert.rejects(compare(driver, prefix), (error) => {
    assert.equal(error.code, 'ERR_ASSERTION');
    assert.deepEqual(error.expected, [
      { event: 'lookup current', reply: 'stale', phase: 'ready', grant: 'replaced' },
    ]);
    assert.deepEqual(error.actual, [
      { event: 'lookup current', reply: 'committed', phase: 'done', grant: 'replaced' },
    ]);
    return true;
  });
});

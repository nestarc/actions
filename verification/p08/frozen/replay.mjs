import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// One row per process for suites with their own lock, fault or restart
// schedule. A source and its restore must each supply independent evidence.
export const suites = {
  requests: ['workers', 'recovery', 'delivery', 'retention'],
  receipts: ['effects', 'effect-receipts', 'restore', 'catchup'],
  archive: [
    'durability',
    'durable-restore',
    'visibility',
    'visibility-restore',
    'revision',
    'revision-restore',
    'generation',
    'generation-restore',
  ],
  producer: [
    'producer',
    'producer-restore',
    'failover',
    'failover-restore',
    'fencing',
    'gaps',
    'gaps-restore',
    'external',
    'external-restore',
  ],
  adoption: ['packed'],
};
export const stages = [
  'baseline',
  'concurrency',
  'continuity',
  'approval',
  'legacy',
  'requests',
  'receipts',
  'archive',
  'producer',
  'lifecycle',
  'adoption',
];
const files = stages.flatMap((stage) =>
  ['inputs', 'expected'].map((name) => stage + '/' + name + '.jsonl'),
);
const read = (path) => readFileSync(new URL(path, import.meta.url));
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const jsonl = (rows) => rows.map((row) => JSON.stringify(row) + '\n').join('');

export function pins(text = read('SHA256SUMS').toString('utf8')) {
  const lines = text.split('\n');
  assert.equal(lines.pop(), '', 'manifest final LF');
  const entries = lines.map((line) => {
    assert.match(line, /^[a-f0-9]{64}  [a-z]+\/(inputs|expected)\.jsonl$/);
    return [line.slice(66), line.slice(0, 64)];
  });
  assert.deepEqual(
    entries.map(([path]) => path),
    files,
    'manifest paths and order',
  );
  return new Map(entries);
}

export function decode(bytes, digest, path) {
  assert.equal(sha256(bytes), digest, path + ' SHA-256');
  const lines = bytes.toString('utf8').split('\n');
  assert.equal(lines.pop(), '', path + ' final LF');
  assert.ok(lines.length, path + ' empty dataset');
  const rows = lines.map((line) => JSON.parse(line));
  assert.equal(sha256(jsonl(rows)), digest, path + ' canonical JSONL');
  return rows;
}

export function load(stage) {
  assert.ok(stages.includes(stage), 'unknown P08 stage');
  const digests = pins();
  function rows(type) {
    const path = stage + '/' + type + '.jsonl';
    return decode(read(path), digests.get(path), path);
  }
  const inputs = rows('inputs');
  const expected = rows('expected');
  const keys = inputs.map((row) => row.key);
  assert.ok(
    keys.every((key) => typeof key === 'string' && key.length > 0),
    stage + ' keys',
  );
  assert.equal(new Set(keys).size, keys.length, stage + ' duplicate key');
  assert.deepEqual(
    expected.map((row) => row.key),
    keys,
    stage + ' expected keys',
  );
  if (suites[stage]) assert.deepEqual(keys, suites[stage], stage + ' process coverage');
  for (const [i, row] of expected.entries()) {
    assert.ok(
      Array.isArray(row.steps) && row.steps.length > 0,
      stage + '/' + row.key + ' missing steps',
    );
    if (suites[stage])
      assert.equal(row.steps.length, inputs[i].ops.length, stage + '/' + row.key + ' checkpoints');
  }
  return { inputs, expected };
}

export function compare(stage, pinned, inputs, actual) {
  assert.equal(inputs.length, pinned.inputs.length, stage + ' input count');
  assert.equal(actual.length, pinned.expected.length, stage + ' observation count');
  for (const [i, input] of inputs.entries()) {
    const label = stage + '/' + pinned.inputs[i].key;
    assert.deepEqual(input, pinned.inputs[i], label + ' inputs');
    const row = actual[i],
      target = pinned.expected[i];
    assert.equal(row.key, target.key, label + ' key');
    assert.equal(row.steps.length, target.steps.length, label + ' step count');
    for (const [j, step] of target.steps.entries()) {
      assert.deepEqual(row.steps[j], step, label + ' step ' + (j + 1));
    }
    assert.deepEqual(row, target, label + ' observation');
  }
}

export function save(name, rows, expected) {
  const observed = jsonl(rows);
  const digest = sha256(observed);
  assert.equal(digest, sha256(jsonl(expected)), name + ' observed SHA-256');
  console.log(name, rows.length, 'matched rows, observed SHA-256', digest);
  if (process.env.P08_OUTPUT_DIR)
    writeFileSync(join(process.env.P08_OUTPUT_DIR, name + '.observed.jsonl'), observed, {
      flag: 'wx',
    });
}

export function check(stage, inputs, actual, policy) {
  const pinned = load(stage);
  compare(stage, pinned, inputs, actual);
  if (policy !== undefined) assert.ok(['example', 'issuance'].includes(policy));
  save(policy ? stage + '-' + policy : stage, actual, pinned.expected);
}

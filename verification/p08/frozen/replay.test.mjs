import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { compare, decode, jsonl, load, pins, sha256, stages } from './replay.mjs';

test('P08 / check all paired fixtures before starting any server', () => {
  const counts = stages.map((stage) => load(stage).inputs.length);
  assert.deepEqual(counts, [47, 6, 11, 232, 1, 4, 4, 8, 9, 18, 1]);
});

test('P08 / reject a missing pin, a duplicate, or changed bytes on either side', () => {
  const source = readFileSync(new URL('SHA256SUMS', import.meta.url), 'utf8');
  assert.throws(() => pins(source.slice(source.indexOf('\n') + 1)), /manifest paths/);
  assert.throws(
    () => pins(source.replace('baseline/inputs', 'baseline/expected')),
    /manifest paths/,
  );
  for (const rows of Object.values(load('concurrency'))) {
    const bytes = jsonl(rows);
    const digest = sha256(bytes);
    assert.throws(() => decode(bytes + '\n', digest, 'fixture'), /SHA-256/);
    for (const bad of ['', bytes.trimEnd(), bytes + 'extra\n', ' ' + bytes]) {
      assert.throws(() => decode(bad, sha256(bad), 'fixture'));
    }
  }
});

test('P08 / reject changed input order, missing observations and altered intermediate replies', () => {
  for (const stage of stages) {
    const pinned = load(stage);
    const { inputs, expected } = pinned;
    const changed = structuredClone(inputs);
    changed[0].key = 'unexpected';
    assert.throws(() => compare(stage, pinned, changed, expected), /inputs/);
    assert.throws(() => compare(stage, pinned, inputs, expected.slice(1)), /observation count/);
    if (inputs.length > 1)
      assert.throws(() => compare(stage, pinned, inputs.toReversed(), expected), /inputs/);
    const rows = structuredClone(expected);
    rows[0].steps[0] = { corrupted: true };
    assert.throws(
      () => compare(stage, pinned, inputs, rows),
      (error) =>
        error.code === 'ERR_ASSERTION' &&
        error.message.startsWith(stage + '/' + inputs[0].key + ' step 1'),
    );
  }
});

import assert from 'node:assert/strict';
import { after } from 'node:test';
import { load, save, suites } from './replay.mjs';

// These drivers control their own SQL locks, HTTP calls and process
// boundaries. Compare the order they really reached as well as every result.
export function checkpoints(key) {
  const stage = Object.keys(suites).find((name) => suites[name].includes(key));
  assert.ok(stage, 'unregistered driver ' + key);
  const { inputs, expected } = load(stage);
  const i = suites[stage].indexOf(key);
  const { ops } = inputs[i];
  const steps = [];
  after(() => {
    assert.equal(steps.length, ops.length, key + ' checkpoint count');
    save(key, [{ key, steps }], [expected[i]]);
  });
  return (op, value) => {
    const n = steps.length;
    const label = key + ' step ' + (n + 1) + ' ' + op;
    assert.equal(op, ops[n], label + ' operation');
    assert.deepEqual(value, expected[i].steps[n], label);
    steps.push(structuredClone(value));
    return value;
  };
}

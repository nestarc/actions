import { test } from 'node:test';
import { compare, load } from '../replay.mjs';
import * as baseline from './model.mjs';
import * as concurrency from '../concurrency/model.mjs';

for (const [stage, model] of Object.entries({ baseline, concurrency })) {
  test(stage + ' / reference paths and outcomes match the frozen histories', () => {
    const inputs = [...model.cases()];
    compare(stage, load(stage), inputs, inputs.map(model.predict));
  });
}

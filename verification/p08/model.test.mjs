import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decision, histories } from './model.mts';

test('P08 covers all nine states and only a continuous approval permits a new commit', () => {
  const traces = histories();
  assert.equal(traces.length, 9);
  for (const action of ['approved', 'revoked', 'executed']) {
    for (const permission of ['original', 'absent', 'reissued']) {
      const trace = traces.find((s) => s.action === action && s.permission === permission);
      assert.ok(trace, `missing ${action}/${permission}`);
      const uninterrupted = !trace.steps.includes('withdraw');
      assert.equal(decision(trace) === 'COMMIT', action === 'approved' && uninterrupted);
      assert.equal(decision(trace) === 'REPLAY', trace.steps.includes('execute'));
    }
  }
});

test('the shortest reissue history invalidates the old approval', () => {
  const trace = histories().find((s) => decision(s) === 'STALE_PLAN');
  assert.deepEqual(trace.steps, ['withdraw', 'reissue']);
});

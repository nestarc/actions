const { test } = require('node:test');
const assert = require('node:assert/strict');
const { describeActionFailure, ActionError } = require('@nestarc/actions');

test('failure responses preserve the known ID, mask internal errors and never recommend retrying', () => {
  const id = 'known-action';
  for (const [error, code, next] of [
    [new ActionError('FORBIDDEN'), 'UNAVAILABLE', 'stop'],
    [new ActionError('NOT_FOUND'), 'UNAVAILABLE', 'stop'],
    [new ActionError('STALE_PLAN'), 'STALE_PLAN', 'new_proposal'],
    [new ActionError('EXPIRED'), 'EXPIRED', 'new_proposal'],
    [new ActionError('CONFLICT'), 'CHECK_STATUS', 'inspect'],
    [new ActionError('APPROVAL_REQUIRED'), 'CHECK_STATUS', 'inspect'],
    [new Error('database details'), 'OUTCOME_UNKNOWN', 'inspect'],
    [{ code: 'STALE_PLAN' }, 'OUTCOME_UNKNOWN', 'inspect'],
  ]) {
    assert.deepEqual(describeActionFailure(id, error), { actionId: id, code, next });
  }
});

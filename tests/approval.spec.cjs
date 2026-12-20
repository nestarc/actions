const { test } = require('node:test');
const assert = require('node:assert/strict');
const { bindApproval } = require('@nestarc/actions/postgres');

const check = {
  actor: { tenantId: 'tenant' },
  actionId: 'action',
  approverId: 'reviewer',
  phase: 'approve',
};
const noSql = { query: () => assert.fail('Invalid binding reached the database') };

test('approval binding requires a supported phase and complete identities', async () => {
  const key = { issuanceId: 'permission' };
  for (const phase of ['read', 'propose', 'review', 'reject', 'revoke', 'inspect']) {
    await assert.rejects(bindApproval({ ...check, phase }, noSql, key), { code: 'INVALID_STATE' });
  }
  for (const invalid of [{ actionId: undefined }, { approverId: '' }, { actor: {} }]) {
    await assert.rejects(bindApproval({ ...check, ...invalid }, noSql, key), {
      code: 'INVALID_IDENTITY',
    });
  }
});

test('missing or malformed issuance and generation IDs fail before SQL', async () => {
  for (const invalid of [null, 1, '', ' padded', 'id\u0000', 'x'.repeat(257)]) {
    for (const binding of [{ issuanceId: invalid }, { issuanceId: 'ok', generationId: invalid }]) {
      await assert.rejects(bindApproval(check, noSql, binding), { code: 'INVALID_IDENTITY' });
    }
  }
  await assert.rejects(bindApproval(check, noSql, undefined), { code: 'INVALID_IDENTITY' });
});

test('approval binding requires a single matching insert receipt', async () => {
  for (const rows of [
    [],
    [{ action_id: 'another' }],
    [{ action_id: 'action' }, { action_id: 'action' }],
  ]) {
    const tx = { query: async () => ({ rows }) };
    await assert.rejects(bindApproval(check, tx, { issuanceId: 'permission' }), {
      code: 'INVALID_STATE',
    });
  }
});

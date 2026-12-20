import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ActionError, createActions, type WriteAction } from '../../src/core';
import { bindApproval } from '../../src/postgres';

test('the core and PostgreSQL adapter work without NestJS or decorator support', async () => {
  for (const name of ['@nestjs/common', '@nestjs/core', 'reflect-metadata', 'rxjs']) {
    assert.throws(() => require.resolve(name), { code: 'MODULE_NOT_FOUND' });
  }
  const archive: WriteAction = {
    preview: ({ input }) => ({ version: '1', summary: input }),
    execute: ({ actionId }) => ({ actionId }),
  };
  const service = createActions({
    actions: [
      {
        definition: {
          name: 'reports.get',
          mode: 'read',
          permission: 'reports.read',
          parse: (input) => input,
        },
        handler: { execute: ({ input }) => input },
      },
      {
        definition: {
          name: 'reports.archive',
          mode: 'write',
          permission: 'reports.write',
          parse: (input) => input,
        },
        handler: archive,
      },
    ],
    authorize: ({ permission }) => permission === 'reports.read' && { allowed: true, version: '1' },
  });
  const actor = { tenantId: 't', principalId: 'p', agentId: 'a', grantId: 'g' };
  const input = { reportId: 'one' };
  assert.deepEqual(await service.read(actor, 'reports.get', input), input);
  await assert.rejects(service.propose(actor, 'reports.archive', 'request', input), {
    code: 'STORAGE_REQUIRED',
  });
  await assert.rejects(
    bindApproval(
      { actor, input, name: 'reports.get', permission: 'reports.read', phase: 'read' },
      { query: async () => assert.fail('Invalid approval must fail before SQL') },
      { issuanceId: 'issuance' },
    ),
    (err: unknown) => err instanceof ActionError && err.code === 'INVALID_STATE',
  );
});

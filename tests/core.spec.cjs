const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ActionError, createActions, describeActionFailure } = require('../dist/core');

const actor = { tenantId: 'a', principalId: 'p', agentId: 'worker', grantId: 'g' };
const reviewer = { tenantId: actor.tenantId, approverId: 'human' };
const read = { name: 'notes.get', mode: 'read', permission: 'notes.read', parse: (input) => input };
const write = { ...read, name: 'notes.save', mode: 'write', permission: 'notes.write' };
const handler = { execute: ({ input }) => input };

test('plain registrations snapshot definitions and preserve the handler receiver', async () => {
  const definition = { ...read };
  const actions = [
    {
      definition,
      handler: {
        notes: new Map([['n', 'hello']]),
        execute({ input }) {
          return { text: this.notes.get(input.id) };
        },
      },
    },
  ];
  const denied = createActions({ actions });
  const service = createActions({
    actions,
    authorize: ({ permission }) =>
      permission === read.permission && { allowed: true, version: '1' },
  });
  actions.length = 0;
  definition.permission = 'other';
  definition.parse = () => ({});
  assert.deepEqual(service.list(), [read.name]);
  await assert.rejects(denied.read(actor, read.name, {}), { code: 'FORBIDDEN' });
  await assert.rejects(service.read(actor, read.name, { approved: true }), {
    code: 'INVALID_INPUT',
  });
  assert.deepEqual(await service.read(actor, read.name, { id: 'n' }), { text: 'hello' });
});

test('plain registrations reject duplicates and malformed definitions or handlers at startup', () => {
  const valid = { definition: read, handler };
  for (const actions of [
    [valid, valid],
    [null],
    [{ handler }],
    [{ definition: read }],
    [{ definition: { ...read, parse: null }, handler }],
    [{ definition: { ...read, mode: 'other' }, handler }],
    [{ definition: read, handler: { execute: 1 } }],
    [{ definition: read, handler: { ...handler, preview: undefined } }],
    [{ definition: write, handler }],
    [{ definition: write, handler: { ...handler, preview: true } }],
  ]) {
    assert.throws(() => createActions({ actions }), { code: 'INVALID_CONFIGURATION' });
  }
  for (const field of ['name', 'permission']) {
    assert.throws(
      () => createActions({ actions: [{ definition: { ...read, [field]: ' ' }, handler }] }),
      { code: 'INVALID_IDENTITY' },
    );
  }
});

test('plain writes require a store, recheck the approved plan and reuse the committed receipt', async () => {
  let version = '1';
  let executions = 0;
  const actions = [
    {
      definition: write,
      handler: {
        preview: ({ input }) => ({ version, summary: input }),
        execute: () => ({ executions: ++executions }),
      },
    },
  ];
  const authorize = () => ({ allowed: true, version: 'policy' });
  const input = { id: 'note' };
  await assert.rejects(
    createActions({ actions, authorize }).propose(actor, write.name, 'ticket', input),
    { code: 'STORAGE_REQUIRED' },
  );
  const records = new Map();
  const session = {
    now: async () => 1,
    findByKey: async (name, key) =>
      [...records.values()].find((r) => r.name === name && r.businessKey === key),
    find: async (id) => records.get(id),
    async insert(next) {
      records.set(next.actionId, next);
      return next;
    },
    async transition(before, after) {
      assert.equal(before, records.get(before.actionId));
      records.set(before.actionId, after);
    },
  };
  const store = { transaction: (tenant, readOnly, work) => work(session) };
  const service = createActions({ actions, authorize, store });
  const { actionId } = await service.propose(actor, write.name, 'ticket', input);
  await assert.rejects(service.execute(actor, actionId), { code: 'APPROVAL_REQUIRED' });
  await service.decide(reviewer, actionId, 'approve');
  version = '2';
  await assert.rejects(service.execute(actor, actionId), (error) => {
    assert.ok(error instanceof ActionError);
    assert.deepEqual(describeActionFailure(actionId, error), {
      actionId,
      code: 'STALE_PLAN',
      next: 'new_proposal',
    });
    return true;
  });
  assert.equal(executions, 0);
  const fresh = await service.propose(actor, write.name, 'new-ticket', input);
  await service.decide(reviewer, fresh.actionId, 'approve');
  const receipt = await service.execute(actor, fresh.actionId);
  assert.equal(receipt.state, 'executed');
  assert.deepEqual(await service.execute(actor, fresh.actionId), receipt);
  assert.equal(executions, 1);
});

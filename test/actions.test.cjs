require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { NestFactory } = require('@nestjs/core');
const { Action, ActionsModule, ActionsService } = require('@nestarc/actions');

const actor = { tenantId: 'a', principalId: 'u', agentId: 'app', grantId: 'g' };
const read = {
  name: 'notes.read',
  mode: 'read',
  permission: 'notes.read',
  parse: (input) => input,
};
class Notes {
  execute({ input }) {
    return input;
  }
}
Action(read)(Notes);
const start = (options) =>
  NestFactory.createApplicationContext(ActionsModule.register(options), {
    logger: false,
    abortOnError: false,
  });

test('only registered handlers run, with explicit authorization on each call', async (t) => {
  let canRead = true;
  const app = await start({
    actions: [Notes],
    authorize: (check) =>
      canRead && check.phase === 'read' && check.actor.grantId === 'g'
        ? { allowed: true, version: '1' }
        : false,
  });
  t.after(() => app.close());
  const service = app.get(ActionsService);
  assert.deepEqual(service.list(), ['notes.read']);
  const data = { id: 'note' };
  const pending = service.read(actor, read.name, data);
  data.id = 'replaced';
  assert.deepEqual(await pending, { id: 'note' });
  await assert.rejects(service.read(actor, 'unregistered', {}), { code: 'UNKNOWN_ACTION' });
  await assert.rejects(service.read(actor, read.name, { approved: true }), {
    code: 'INVALID_INPUT',
  });
  await assert.rejects(service.read({ ...actor, principalId: '' }, read.name, {}), {
    code: 'INVALID_IDENTITY',
  });
  canRead = false;
  await assert.rejects(service.read(actor, read.name, {}), { code: 'FORBIDDEN' });
});

test('registration fails before use for duplicate names, missing schema, mode or decorator', async () => {
  class Second extends Notes {}
  Action(read)(Second);
  await assert.rejects(start({ actions: [Notes, Second] }), { code: 'INVALID_CONFIGURATION' });
  for (const obj of [
    null,
    { ...read, parse: null },
    { ...read, mode: 'invalid' },
    { ...read, mode: 'write' },
  ]) {
    class Invalid extends Notes {}
    if (obj) Action(obj)(Invalid);
    await assert.rejects(start({ actions: [Invalid] }), { code: 'INVALID_CONFIGURATION' });
  }
});

test('denies a missing policy, invalid decision, expired policy, and write via the read path', async () => {
  for (const authorize of [
    undefined,
    () => false,
    () => true,
    () => ({ allowed: true }),
    () => ({ allowed: true, version: '1', expiresAt: null }),
  ]) {
    const svc = new ActionsService([new Notes()], { authorize });
    await assert.rejects(svc.read(actor, read.name, {}), (e) =>
      ['INVALID_IDENTITY', 'FORBIDDEN'].includes(e.code),
    );
  }
  const svc = new ActionsService([new Notes()], {
    authorize: () => ({ allowed: true, version: '1', expiresAt: 0 }),
  });
  await assert.rejects(svc.read(actor, read.name, {}), { code: 'EXPIRED' });
  await assert.rejects(svc.propose(actor, read.name, 'id', {}), { code: 'INVALID_INPUT' });
  class Change {
    preview() {
      throw Error();
    }
    execute() {
      throw Error();
    }
  }
  Action({ ...read, name: 'notes.change', mode: 'write' })(Change);
  const writes = new ActionsService([new Change()], {});
  await assert.rejects(writes.read(actor, 'notes.change', {}), { code: 'APPROVAL_REQUIRED' });
  await assert.rejects(writes.propose(actor, 'notes.change', 'id', {}), {
    code: 'STORAGE_REQUIRED',
  });
});

test('receipts cannot modify a summary or result held by a custom store', async () => {
  class Change {
    preview() {
      return { version: '1', summary: { change: { title: 'original' } } };
    }
    execute() {
      return { note: { title: 'saved' } };
    }
  }
  Action({ ...read, name: 'notes.change', mode: 'write' })(Change);
  let record;
  const session = {
    now: async () => 1,
    findByKey: async () => record,
    find: async () => record,
    async insert(next) {
      record = next;
      return record;
    },
    async transition(before, after) {
      assert.equal(before, record);
      record = after;
    },
  };
  const service = new ActionsService([new Change()], {
    authorize: () => ({ allowed: true, version: '1' }),
    store: { transaction: (tenant, readOnly, work) => work(session) },
  });
  const reviewer = { tenantId: actor.tenantId, approverId: 'reviewer' };
  const proposed = await service.propose(actor, 'notes.change', 'ticket', {});
  const { actionId } = proposed;
  proposed.summary.change.title = 'modified';
  assert.equal((await service.review(reviewer, actionId)).summary.change.title, 'original');
  await service.decide(reviewer, actionId, 'approve');
  const receipt = await service.execute(actor, actionId);
  receipt.result.note.title = 'modified';
  assert.equal((await service.get(actor, actionId)).result.note.title, 'saved');
});

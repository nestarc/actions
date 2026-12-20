require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { NestFactory } = require('@nestjs/core');
const { Inject } = require('@nestjs/common');
const { Action, ActionError, ActionsModule, ActionsService } = require('@nestarc/actions');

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

test('the package keeps its public entry points and shared error class', async () => {
  assert.throws(() => require.resolve('@nestarc/actions/core'), {
    code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
  });
  assert.deepEqual(Object.keys(require('@nestarc/actions')).sort(), [
    'Action',
    'ActionError',
    'ActionsModule',
    'ActionsService',
    'describeActionFailure',
  ]);
  const postgres = require('@nestarc/actions/postgres');
  assert.deepEqual(Object.keys(postgres).sort(), [
    'PostgresActionStore',
    'bindActionSession',
    'bindApproval',
  ]);
  for (const file of [
    '001-actions',
    '002-expiry-index',
    '002-expiry-index.down',
    '003-approval-bindings',
  ])
    require.resolve('@nestarc/actions/sql/' + file + '.sql');
  await assert.rejects(
    postgres.bindApproval({ phase: 'read' }, {}, {}),
    (error) => error instanceof ActionError && error.code === 'INVALID_STATE',
  );
});

test('Nest injection and direct construction preserve the provider and decorated definition', async (t) => {
  const token = Symbol('notes');
  class Lookup {
    constructor(notes) {
      this.notes = notes;
    }
    execute({ input }) {
      return { text: this.notes.get(input.id) };
    }
  }
  Inject(token)(Lookup, undefined, 0);
  const definition = { ...read };
  Action(definition)(Lookup);
  definition.permission = 'changed';
  definition.name = 'changed';
  assert.throws(() => Action(read)(Lookup), { code: 'INVALID_CONFIGURATION' });
  const authorize = ({ permission }) =>
    permission === read.permission && { allowed: true, version: '1' };
  const app = await start({
    actions: [Lookup],
    providers: [{ provide: token, useValue: new Map([['note', 'saved']]) }],
    authorize,
  });
  t.after(() => app.close());
  for (const service of [
    app.get(ActionsService),
    new ActionsService([app.get(Lookup)], { authorize }),
  ]) {
    assert.ok(service instanceof ActionsService);
    service.list().pop();
    assert.deepEqual(service.list(), [read.name]);
    assert.deepEqual(await service.read(actor, read.name, { id: 'note' }), { text: 'saved' });
  }
});

test('the public constructor accepts only explicitly decorated handlers and valid TTLs', () => {
  class Undecorated extends Notes {}
  const invalid = { code: 'INVALID_CONFIGURATION' };
  for (const handler of [new Undecorated(), { definition: read, handler: new Notes() }]) {
    assert.throws(() => new ActionsService([handler], {}), invalid);
  }
  for (const ttlMs of [0, 0.5, NaN, 86_400_001]) {
    assert.throws(() => new ActionsService([new Notes()], { ttlMs }), invalid);
  }
  for (const ttlMs of [1, 86_400_000]) {
    assert.deepEqual(new ActionsService([new Notes()], { ttlMs }).list(), [read.name]);
  }
});

test('the first registration error wins even when a later decorator is missing', () => {
  class BadName extends Notes {}
  class Undecorated extends Notes {}
  Action({ ...read, name: ' ' })(BadName);
  assert.throws(() => new ActionsService([new BadName(), new Undecorated()], {}), {
    code: 'INVALID_IDENTITY',
  });
});

test('a subclass can define its own engine field and forward calls through a proxy', async () => {
  class CustomService extends ActionsService {
    engine = 'application';
  }
  const service = new Proxy(
    new CustomService([new Notes()], { authorize: () => ({ allowed: true, version: '1' }) }),
    {},
  );
  assert.equal(service.engine, 'application');
  assert.deepEqual(await service.read(actor, read.name, { id: 'note' }), { id: 'note' });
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

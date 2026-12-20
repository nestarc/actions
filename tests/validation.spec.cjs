const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const {
  parseActor,
  parseApprover,
  identifier,
  parseInput,
  jsonObject,
  fingerprint,
} = require('../dist/core/validation.js');
const { ActionError } = require('../dist/core/errors.js');

const actor = { tenantId: 't', principalId: 'u', agentId: 'a', grantId: 'g' };
const approver = { tenantId: 't', approverId: 'reviewer' };
const invalidIdentity = (error) =>
  error instanceof ActionError && error.code === 'INVALID_IDENTITY';
const invalidInput = (error) => error instanceof ActionError && error.code === 'INVALID_INPUT';

test('identities accept exactly the expected own fields and preserve opaque IDs', () => {
  assert.equal(identifier('project:팀-42'), 'project:팀-42');
  for (const [parse, identity] of [
    [parseActor, actor],
    [parseApprover, approver],
  ]) {
    assert.deepEqual(parse(identity), identity);
    assert.notEqual(parse(identity), identity);
    for (const key of Object.keys(identity)) {
      const partial = { ...identity };
      delete partial[key];
      assert.throws(() => parse(partial), invalidIdentity);
    }
    for (const value of [
      null,
      [],
      Object.create(identity),
      { ...actor, ...approver },
      { ...identity, approved: true },
    ]) {
      assert.throws(() => parse(value), invalidIdentity);
    }
  }
  for (const bad of [
    '',
    ' ',
    ' a',
    'a ',
    'a\nb',
    'a\u007fb',
    'a\u0085b',
    '\ud800',
    'x'.repeat(257),
    1,
    false,
    {},
  ]) {
    assert.throws(() => parseActor({ ...actor, agentId: bad }), invalidIdentity);
    assert.throws(() => parseApprover({ ...approver, tenantId: bad }), invalidIdentity);
  }
});

test('model input cannot supply nested identity or approval fields, even inside arrays', () => {
  for (const field of [
    ...Object.keys(actor),
    'actionId',
    'approverId',
    'approval',
    'approved',
    'approvedBy',
    'is_approved',
    'APPROVAL_TOKEN',
    'tenant-id',
    'skipApproval',
  ]) {
    const input = { changes: [{ [field]: false }] };
    assert.throws(() => parseInput(input), invalidInput);
    assert.deepEqual(jsonObject(input), input);
  }
});

test('no identity, object or array accessors and no proxy traps are invoked', () => {
  let reads = 0;
  const descriptor = {
    enumerable: true,
    get() {
      reads++;
      return 'value';
    },
  };
  const identity = Object.defineProperty({ ...actor }, 'tenantId', descriptor);
  assert.throws(() => parseActor(identity), invalidIdentity);
  const object = Object.defineProperty({}, 'name', descriptor);
  const array = Object.defineProperty([], '0', descriptor);
  const proxy = new Proxy(
    {},
    {
      ownKeys() {
        reads++;
        return [];
      },
    },
  );
  for (const value of [object, array, proxy]) {
    assert.throws(() => parseInput({ value }), invalidInput);
    assert.throws(() => jsonObject({ value }), invalidInput);
  }
  assert.equal(reads, 0);
});

test('input and server output reject non-JSON, ambiguous and prototype-bearing values', () => {
  const cyclic = {};
  cyclic.self = cyclic;
  for (const parse of [parseInput, jsonObject]) {
    for (const value of [null, 0, true, '', [], new Date()])
      assert.throws(() => parse(value), invalidInput);
    for (const item of [
      NaN,
      Infinity,
      -Infinity,
      1n,
      undefined,
      Symbol(),
      () => {},
      new Map(),
      new Date(),
      'bad\0value',
      '\udc00',
      cyclic,
      Array(2),
      Object.assign([1], { extra: true }),
      { [Symbol('hidden')]: 1 },
      Object.defineProperty({}, 'hidden', { value: 1 }),
      Object.create({ inherited: 1 }),
      JSON.parse('{"__proto__":{}}'),
      { constructor: {} },
      { prototype: true },
    ]) {
      assert.throws(() => parse({ item }), invalidInput);
    }
  }
});

test('depth, expanded node count and serialized UTF-8 bytes are bounded', () => {
  let tree = null;
  for (let i = 0; i < 32; i++) tree = { tree };
  assert.deepEqual(parseInput(tree), tree);
  assert.throws(() => parseInput({ tree }), invalidInput);
  let repeated = true;
  for (let i = 0; i < 13; i++) repeated = [repeated, repeated];
  assert.throws(() => jsonObject({ repeated }), invalidInput);
  const exact = 'x'.repeat(65536 - Buffer.byteLength('{"s":""}'));
  assert.equal(parseInput({ s: exact }).s, exact);
  assert.throws(() => parseInput({ s: exact.slice(1) + '한' }), invalidInput);
  assert.throws(() => parseInput({ s: '\n'.repeat(32768) }), invalidInput);
});

test('snapshot detaches input and SHA-256 sorts object keys recursively, preserving array order', () => {
  const shared = { z: 'viewer', a: 12 };
  const snapshot = parseInput({ users: [shared, shared], active: true });
  const canonical = '{"active":true,"users":[{"a":12,"z":"viewer"},{"a":12,"z":"viewer"}]}';
  shared.z = 'admin';
  assert.deepEqual(snapshot, JSON.parse(canonical));
  assert.equal(fingerprint(snapshot), createHash('sha256').update(canonical).digest('hex'));
  assert.equal(fingerprint({ b: 1, a: { y: 2, x: 3 } }), fingerprint({ a: { x: 3, y: 2 }, b: 1 }));
  assert.notEqual(fingerprint({ order: [1, 2] }), fingerprint({ order: [2, 1] }));
  assert.notEqual(fingerprint({ id: 1 }), fingerprint({ id: '1' }));
});

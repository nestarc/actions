const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ActionsService, Action } = require('@nestarc/actions');
const { fixture, actor, reviewer } = require('./fixture.cjs');
const { RoleChange, authorize } = require('../../examples/role-change.cjs');

test('queries retained past commit or rollback never run on a reused connection', async (t) => {
  const { store } = await fixture(t);
  for (const fail of [false, true]) {
    let retained;
    const run = store.transaction(actor.tenantId, true, async ({ tx }) => {
      retained = tx;
      if (fail) throw new Error('failed');
      await tx.query('SELECT 1');
    });
    if (fail) await assert.rejects(run, /failed/);
    else await run;
    await store.transaction('tenant-b', true, async () => {
      await assert.rejects(retained.query('SELECT 1'), { code: 'INVALID_STATE' });
    });
  }
});

test('a shorter deadline at approval persists even if the policy later relaxes', async (t) => {
  const { build, propose, service } = await fixture(t);
  const plan = await propose();
  const limit = plan.expiresAt - 60_000;
  const limited = build({
    authorize: async (check, tx) => {
      const decision = await authorize(check, tx);
      return decision && { ...decision, expiresAt: limit };
    },
  });
  const approved = await limited.decide(reviewer, plan.actionId, 'approve');
  assert.equal(approved.next, 'execute');
  assert.equal(approved.expiresAt, limit);
  assert.equal((await service.get(actor, plan.actionId)).expiresAt, limit);
  assert.equal((await service.execute(actor, plan.actionId)).expiresAt, limit);
});

test('a different permission cannot inherit approval even when the policy version is unchanged', async (t) => {
  const { store, approve, counts } = await fixture(t);
  const id = await approve();
  class Changed extends RoleChange {}
  Action({
    name: 'members.changeRole',
    mode: 'write',
    permission: 'members.manage',
    parse: (input) => input,
  })(Changed);
  const other = new ActionsService([new Changed()], {
    store,
    authorize: (check, tx) => authorize({ ...check, permission: check.name }, tx),
  });
  await assert.rejects(other.execute(actor, id), { code: 'STALE_PLAN' });
  assert.equal((await counts()).changes, 0);
});

test('approval requires the stored summary to match the live preview', async (t) => {
  const { owner, service, propose, counts } = await fixture(t);
  const { actionId } = await propose();
  await owner.query("UPDATE nestarc_actions SET summary='{}'::jsonb");
  await assert.rejects(service.decide(reviewer, actionId, 'approve'), { code: 'STALE_PLAN' });
  assert.equal((await counts()).changes, 0);
});

test('a new parser rejecting a stored input invalidates its approval', async (t) => {
  const { store, propose, service, counts } = await fixture(t);
  const { actionId, name } = await propose();
  class Changed extends RoleChange {}
  Action({
    name,
    mode: 'write',
    permission: name,
    parse() {
      throw new Error('The role is no longer supported');
    },
  })(Changed);
  const updated = new ActionsService([new Changed()], { store, authorize });
  await assert.rejects(updated.decide(reviewer, actionId, 'approve'), { code: 'STALE_PLAN' });
  await service.decide(reviewer, actionId, 'approve');
  await assert.rejects(updated.execute(actor, actionId), { code: 'STALE_PLAN' });
  assert.equal((await service.get(actor, actionId)).state, 'approved');
  assert.equal((await counts()).changes, 0);
});

test('renewing a revoked grant cannot resurrect its old approval', async (t) => {
  const { owner, service, approve, counts } = await fixture(t);
  const id = await approve();
  await owner.query('UPDATE demo_grants SET revoked_at=now()');
  await owner.query('UPDATE demo_grants SET revoked_at=NULL');
  await assert.rejects(service.execute(actor, id), { code: 'STALE_PLAN' });
  assert.equal((await counts()).changes, 0);
});

test('disabling writes preserves authorized access to the last committed result', async (t) => {
  const { build, service, approve, counts } = await fixture(t);
  const id = await approve();
  const restricted = build({
    authorize: (check, tx) => check.phase === 'inspect' && authorize(check, tx),
  });
  await assert.rejects(restricted.execute(actor, id), { code: 'FORBIDDEN' });
  assert.equal((await counts()).changes, 0);
  const receipt = await service.execute(actor, id);
  assert.deepEqual(await restricted.get(actor, id), receipt);
  assert.equal((await counts()).changes, 1);
});

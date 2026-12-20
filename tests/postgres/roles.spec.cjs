const { test } = require('node:test');
const assert = require('node:assert/strict');
const { bindActionSession } = require('@nestarc/actions/postgres');
const { fixture, actor, reviewer, input, name, sql } = require('./fixture.cjs');
const none = { changes: 0, outbox: 0, executions: 0 };
const once = { changes: 1, outbox: 1, executions: 1 };

test('parallel proposals share a receipt. A human can review without executing', async (t) => {
  const { service, propose, counts, owner } = await fixture(t);
  const all = await Promise.all(Array.from({ length: 20 }, propose));
  const plan = all[0];
  assert.equal(new Set(all.map((x) => x.actionId)).size, 1);
  assert.equal(plan.state, 'pending');
  assert.equal(plan.next, 'review');
  assert.deepEqual(plan.summary, { memberId: 'member-1', before: 'member', after: 'admin' });
  assert.deepEqual(await service.review(reviewer, plan.actionId), plan);
  await assert.rejects(service.execute(actor, plan.actionId), { code: 'APPROVAL_REQUIRED' });
  await assert.rejects(service.propose(actor, name, 'ticket-1', { ...input, role: 'member' }), {
    code: 'CONFLICT',
  });
  await assert.rejects(
    service.propose(actor, name, 'ticket-2', { ...input, memberId: 'member-2' }),
    { code: 'FORBIDDEN' },
  );
  assert.deepEqual(await counts(), none);
  assert.equal((await owner.query('select * from nestarc_action_events')).rowCount, 1);
});

test('20 concurrent executions and a fresh service instance reuse one mutation', async (t) => {
  const { service, approve, counts, build, propose, owner } = await fixture(t);
  const id = await approve();
  const results = await Promise.all(Array.from({ length: 20 }, () => service.execute(actor, id)));
  const receipt = results[0];
  assert.deepEqual(receipt.result, input);
  assert.equal(receipt.state, 'executed');
  assert.equal(receipt.next, 'inspect_result');
  for (const result of results) assert.deepEqual(result, receipt);
  assert.deepEqual(await build().execute(actor, id), receipt);
  assert.deepEqual(await propose(), receipt);
  assert.deepEqual(await counts(), once);
  const { rows } = await owner.query(
    'SELECT state,performed_by FROM nestarc_action_events ORDER BY event_id',
  );
  assert.deepEqual(
    rows.map((row) => [row.state, row.performed_by]),
    [
      ['pending', actor.agentId],
      ['approved', reviewer.approverId],
      ['executed', actor.agentId],
    ],
  );
  await owner.query("delete from demo_permissions where subject_type='agent'");
  await assert.rejects(service.get(actor, id), { code: 'FORBIDDEN' });
  await assert.rejects(service.execute(actor, id), { code: 'FORBIDDEN' });
});

test('different tenants can reuse business keys but cannot read or approve each other’s actions', async (t) => {
  const { service, propose, pool, store } = await fixture(t);
  const b = { ...actor, tenantId: 'tenant-b' };
  const [aPlan, bPlan] = await Promise.all([
    propose(),
    service.propose(b, name, 'ticket-1', input),
  ]);
  assert.notEqual(aPlan.actionId, bPlan.actionId);
  await assert.rejects(service.get(b, aPlan.actionId), { code: 'NOT_FOUND' });
  await assert.rejects(service.get({ ...actor, agentId: 'other' }, aPlan.actionId), {
    code: 'NOT_FOUND',
  });
  await assert.rejects(
    service.decide({ ...reviewer, tenantId: 'tenant-b' }, aPlan.actionId, 'approve'),
    { code: 'NOT_FOUND' },
  );
  await store.transaction(actor.tenantId, true, async ({ tx }) => {
    assert.equal((await tx.query('SELECT * FROM nestarc_actions')).rows.length, 1);
    await assert.rejects(bindActionSession(tx, 'tenant-b'), { code: 'FORBIDDEN' });
  });
  assert.equal((await pool.query('SELECT * FROM nestarc_actions')).rowCount, 0);
});

test('self-approval, competing decisions and revoked approvals', async (t) => {
  const { service, propose, counts } = await fixture(t);
  const { actionId } = await propose();
  await assert.rejects(
    service.decide({ ...reviewer, approverId: actor.agentId }, actionId, 'approve'),
    { code: 'FORBIDDEN' },
  );
  const decisions = await Promise.allSettled(
    ['approve', 'reject'].map((d) => service.decide(reviewer, actionId, d)),
  );
  assert.equal(decisions.filter((x) => x.status === 'fulfilled').length, 1);
  const state = (await service.get(actor, actionId)).state;
  if (state === 'approved') await service.decide(reviewer, actionId, 'revoke');
  else assert.equal(state, 'rejected');
  await assert.rejects(service.execute(actor, actionId), { code: 'APPROVAL_REQUIRED' });
  assert.deepEqual(await counts(), none);
});

for (const [label, query, code] of [
  [
    'principal permission',
    "DELETE FROM demo_permissions WHERE subject_type='principal'",
    'FORBIDDEN',
  ],
  ['agent permission', "DELETE FROM demo_permissions WHERE subject_type='agent'", 'FORBIDDEN'],
  ['human permission', "DELETE FROM demo_permissions WHERE subject_type='approver'", 'FORBIDDEN'],
  [
    'reissued human permission even when all original columns are supplied',
    `WITH withdrawn AS (
       DELETE FROM demo_permissions WHERE subject_type='approver' RETURNING *
     ) INSERT INTO demo_permissions SELECT * FROM withdrawn`,
    'STALE_PLAN',
  ],
  ['missing approval binding', 'DELETE FROM nestarc_approval_bindings', 'STALE_PLAN'],
  ['delegation', 'UPDATE demo_grants SET revoked_at=now()', 'FORBIDDEN'],
  ['policy version', 'UPDATE demo_grants SET version=version+1', 'STALE_PLAN'],
  ['resource revision', 'UPDATE demo_members SET version=version+1', 'STALE_PLAN'],
  ['proposal TTL', 'UPDATE nestarc_actions SET expires_at_ms=0', 'EXPIRED'],
]) {
  test('rechecks ' + label + ' after approval', async (t) => {
    const { service, approve, owner, counts } = await fixture(t);
    const id = await approve();
    await owner.query(query);
    await assert.rejects(service.execute(actor, id), { code });
    if (code === 'EXPIRED') assert.equal((await service.get(actor, id)).state, 'expired');
    assert.deepEqual(
      await counts(),
      label === 'resource revision' ? { ...none, changes: 1 } : none,
    );
  });
}

test('a runtime writer cannot add a binding to an already approved legacy action', async (t) => {
  const { build, backfill, service, propose, counts } = await fixture(t);
  const { checkAuthority } = require('../../examples/role-change.cjs');
  const { actionId } = await propose();
  await build({ authorize: checkAuthority }).decide(reviewer, actionId, 'approve');
  await assert.rejects(backfill(actionId), { code: '42501' });
  await assert.rejects(service.execute(actor, actionId), { code: 'STALE_PLAN' });
  assert.deepEqual(await counts(), none);
});

test('a revocation committed while execution is waiting prevents the change', async (t) => {
  const { service, approve, owner, counts, build } = await fixture(t);
  const id = await approve();
  const client = await owner.connect();
  try {
    await client.query('BEGIN');
    await client.query("UPDATE demo_grants SET revoked_at=now() WHERE tenant_id='tenant-a'");
    const { authorize } = require('../../examples/role-change.cjs');
    const { promise, resolve } = Promise.withResolvers();
    const waiting = build({
      authorize: (check, tx) => {
        resolve();
        return authorize(check, tx);
      },
    }).execute(actor, id);
    await promise;
    await client.query('COMMIT');
    await assert.rejects(waiting, { code: 'FORBIDDEN' });
    assert.deepEqual(await counts(), none);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});

test('audit failure rolls back the role, receipt and domain event. A retry is safe', async (t) => {
  const { service, approve, owner, counts } = await fixture(t);
  const id = await approve();
  await owner.query(
    "ALTER TABLE nestarc_action_events ADD CONSTRAINT fail_test CHECK (state <> 'executed')",
  );
  await assert.rejects(service.execute(actor, id), { code: '23514' });
  assert.deepEqual(await counts(), none);
  assert.equal((await service.get(actor, id)).state, 'approved');
  await owner.query('ALTER TABLE nestarc_action_events DROP CONSTRAINT fail_test');
  await service.execute(actor, id);
  assert.deepEqual(await counts(), once);
});

test('upgrading and reverting the optional index preserves v1 receipts. Unknown formats fail closed', async (t) => {
  const { service, approve, owner } = await fixture(t);
  const id = await approve();
  const previous = await service.get(actor, id);
  for (const file of ['002-expiry-index', '002-expiry-index.down']) {
    await owner.query(sql(file));
    assert.deepEqual(await service.get(actor, id), previous);
  }
  await owner.query('UPDATE nestarc_actions SET format_version=2');
  await assert.rejects(service.execute(actor, id), { code: 'UNSUPPORTED_VERSION' });
});

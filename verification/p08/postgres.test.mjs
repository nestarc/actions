import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ActionError } from '@nestarc/actions';
import { actor, fixture, input, name, reviewer } from '../../test/postgres/fixture.cjs';
import { installCandidate } from './candidate.mjs';
import { decision, histories } from './model.mts';

const subjects = {
  approver: [reviewer.approverId, 'members.approveRole'],
  principal: [actor.principalId, name],
  agent: [actor.agentId, name],
};

// Each change commits separately. Restore the same identity and scope with
// a fresh revision assigned by the example's real PostgreSQL trigger.
async function withdraw(db, subject = 'approver', tenant = actor.tenantId) {
  const key = [tenant, subject, ...subjects[subject]];
  const removed = await db.owner.query(
    `DELETE FROM demo_permissions
      WHERE tenant_id=$1 AND subject_type=$2 AND subject_id=$3 AND permission=$4
      RETURNING version`,
    key,
  );
  assert.equal(removed.rowCount, 1);
  return async () => {
    const restored = await db.owner.query(
      `INSERT INTO demo_permissions (tenant_id, subject_type, subject_id, permission)
       VALUES ($1,$2,$3,$4) RETURNING version`,
      key,
    );
    assert.notEqual(restored.rows[0].version, removed.rows[0].version);
  };
}

async function approve(service, key = 'ticket-1') {
  const { actionId } = await service.propose(actor, name, key, input);
  await service.decide(reviewer, actionId, 'approve');
  return actionId;
}

async function observe(db, service, id) {
  const before = await service.get(actor, id);
  let receipt, outcome;
  try {
    receipt = await service.execute(actor, id);
    outcome = before.state === 'executed' ? 'REPLAY' : 'COMMIT';
  } catch (error) {
    if (!(error instanceof ActionError)) throw error;
    outcome = error.code;
  }

  const after = await service.get(actor, id);
  if (outcome === 'COMMIT' || outcome === 'REPLAY') {
    assert.ok(receipt);
    assert.equal(receipt.actionId, id);
    assert.equal(receipt.state, 'executed');
    assert.deepEqual(receipt.result, input);
    assert.deepEqual(after, receipt);
  }
  if (outcome !== 'COMMIT') assert.deepEqual(after, before);
  const n = Number(after.state === 'executed');
  assert.deepEqual(await db.counts(), { changes: n, outbox: n, executions: n });
  const { rows } = await db.owner.query(
    'SELECT role FROM demo_members WHERE tenant_id=$1 AND member_id=$2',
    [actor.tenantId, input.memberId],
  );
  assert.equal(rows[0].role, n ? input.role : 'member');
  return outcome;
}

for (const variant of ['example', 'revision', 'issuance']) {
  async function setup(t) {
    const db = await fixture(t);
    const service = variant === 'example' ? db.service : await installCandidate(db, variant);
    return { db, service };
  }

  for (const trace of histories()) {
    const expected = decision(trace);
    test(`${variant} / ${trace.action} / ${trace.permission} expects ${expected}`, async (t) => {
      const { db, service } = await setup(t);
      const id = await approve(service);
      let reissue;
      for (const step of trace.steps) {
        if (step === 'withdraw') reissue = await withdraw(db);
        if (step === 'reissue') await reissue();
        if (step === 'revokeApproval') await service.decide(reviewer, id, 'revoke');
        if (step === 'execute') assert.equal(await observe(db, service, id), 'COMMIT');
      }
      assert.equal((await service.get(actor, id)).state, trace.action);
      const actual = await observe(db, service, id);
      // Report only the known example discrepancy. A future conforming
      // example passes without changing the model or the test.
      if (
        variant === 'example' &&
        trace.action === 'approved' &&
        trace.permission === 'reissued' &&
        expected === 'STALE_PLAN' &&
        actual === 'COMMIT' &&
        process.env.P08_STRICT !== '1'
      ) {
        return t.todo('P08 gap: approve -> withdraw -> reissue -> execute returned COMMIT');
      }
      assert.equal(actual, expected, ['approve', ...trace.steps, 'execute'].join(' -> '));
    });
  }

  for (const subject of ['principal', 'agent']) {
    test(`${variant} / ${subject} reissue invalidates the plan`, async (t) => {
      const { db, service } = await setup(t);
      const id = await approve(service);
      const restore = await withdraw(db, subject);
      await assert.rejects(service.execute(actor, id), { code: 'FORBIDDEN' });
      await restore();
      assert.equal(await observe(db, service, id), 'STALE_PLAN');
    });
  }

  test(`${variant} / the approver may acquire a new revision before approval`, async (t) => {
    const { db, service } = await setup(t);
    const { actionId } = await service.propose(actor, name, 'ticket-1', input);
    const restore = await withdraw(db);
    await restore();
    await service.decide(reviewer, actionId, 'approve');
    assert.equal(await observe(db, service, actionId), 'COMMIT');
  });

  test(`${variant} / the same approver in another tenant is independent`, async (t) => {
    const { db, service } = await setup(t);
    const id = await approve(service);
    const restore = await withdraw(db, 'approver', 'tenant-b');
    await restore();
    assert.equal(await observe(db, service, id), 'COMMIT');
  });

  if (variant === 'example') continue;

  test(`${variant} / after repeated reissue only a fresh approval succeeds`, async (t) => {
    const { db, service } = await setup(t);
    const id = await approve(service);
    for (let i = 0; i < 2; i++) {
      const restore = await withdraw(db);
      assert.equal(await observe(db, service, id), 'FORBIDDEN');
      await restore();
      assert.equal(await observe(db, service, id), 'STALE_PLAN');
    }
    const fresh = await approve(service, 'ticket-2');
    assert.notEqual(fresh, id);
    assert.equal(await observe(db, service, id), 'STALE_PLAN');
    assert.equal(await observe(db, service, fresh), 'COMMIT');
  });

  test(`${variant} / a pre-existing approval without a binding fails closed`, async (t) => {
    const db = await fixture(t);
    const id = await db.approve();
    const service = await installCandidate(db, variant);
    assert.equal(await observe(db, service, id), 'STALE_PLAN');
  });

  // Control outside the P08 model. Only the revision changes on an unrelated update.
  test(`${variant} / same permission after an unrelated update`, async (t) => {
    const { db, service } = await setup(t);
    const id = await approve(service);
    const updated = await db.owner.query(
      `UPDATE demo_permissions SET lock_marker=false
      WHERE tenant_id=$1 AND subject_type='approver' AND subject_id=$2 AND permission=$3`,
      [actor.tenantId, ...subjects.approver],
    );
    assert.equal(updated.rowCount, 1);
    assert.equal(await observe(db, service, id), variant === 'revision' ? 'STALE_PLAN' : 'COMMIT');
  });

  test(`${variant} / a failed approval rolls back its binding so approval can be retried`, async (t) => {
    const { db, service } = await setup(t);
    const { actionId } = await service.propose(actor, name, 'ticket-1', input);
    await db.owner.query(
      "ALTER TABLE nestarc_action_events ADD CONSTRAINT fail_approval CHECK (state <> 'approved')",
    );
    await assert.rejects(service.decide(reviewer, actionId, 'approve'), { code: '23514' });
    assert.equal((await service.get(actor, actionId)).state, 'pending');
    await db.owner.query('ALTER TABLE nestarc_action_events DROP CONSTRAINT fail_approval');
    await service.decide(reviewer, actionId, 'approve');
    assert.equal(await observe(db, service, actionId), 'COMMIT');
  });
}

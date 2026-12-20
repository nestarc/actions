import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { actor, fixture, input, name, reviewer } from '../../tests/postgres/fixture.cjs';
import { installGenerations } from './generation-state.mjs';
import { captureRevisions, current } from './revision-state.mjs';

export async function legacyMessages(t, observe) {
  const { owner, service } = await fixture(t);
  await installGenerations(owner);
  await captureRevisions(owner);
  await owner.query('CREATE TABLE quarantine (body jsonb PRIMARY KEY)');

  // The receiver can park a rejected body but never fill in missing authority.
  async function receive(op, body, expected) {
    const { rows } = await owner.query(
      `
      WITH delivery AS MATERIALIZED (SELECT apply_revision($1::jsonb) AS outcome),
      parked AS (
        INSERT INTO quarantine SELECT $1::jsonb FROM delivery WHERE outcome='invalid'
        ON CONFLICT DO NOTHING
      )
      SELECT outcome FROM delivery`,
      [body],
    );
    assert.deepEqual(rows, [{ outcome: expected }]);
    observe(op, rows[0].outcome);
  }

  const {
    rows: [member],
  } = await owner.query('SELECT * FROM demo_members WHERE tenant_id=$1 AND member_id=$2', [
    actor.tenantId,
    input.memberId,
  ]);
  const old = { ...member, version: 2, action_id: randomUUID(), role: 'admin' };
  const create = (previous_generation_id) => ({
    ...member,
    action_id: randomUUID(),
    generation_id: randomUUID(),
    previous_generation_id,
    grant_id: randomUUID(),
  });
  const migrated = create(null);
  const replacement = create(migrated.generation_id);

  for (const head of [migrated, replacement]) {
    const phase = head === migrated ? 'migration' : 'replacement';
    await receive(phase + '/create', head, 'applied');
    // The legacy promotion has exactly the next version in both lifetimes.
    const partial = { ...old, previous_generation_id: head.previous_generation_id };
    await receive(phase + '/unbound', old, 'invalid');
    await receive(
      phase + '/generation only',
      { ...partial, generation_id: head.generation_id },
      'invalid',
    );
    await receive(phase + '/grant only', { ...partial, grant_id: head.grant_id }, 'invalid');
    await receive(
      phase + '/null keys',
      { ...partial, generation_id: null, grant_id: null },
      'invalid',
    );
    assert.deepEqual(await current(owner), [head]);
    if (head === migrated) {
      await receive(
        'migration/retire',
        { ...head, version: 2, role: null, action_id: randomUUID() },
        'applied',
      );
    }
  }
  assert.equal((await owner.query('SELECT * FROM changes')).rowCount, 3);

  // A trusted host issues a new grant and obtains a fresh Actions decision.
  // Only this new action carries the replacement binding.
  const caller = { ...actor, grantId: replacement.grant_id };
  await owner.query('UPDATE demo_grants SET grant_id=$1 WHERE tenant_id=$2 AND grant_id=$3', [
    caller.grantId,
    caller.tenantId,
    actor.grantId,
  ]);
  const { actionId } = await service.propose(caller, name, randomUUID(), input);
  assert.notEqual(actionId, old.action_id);
  assert.equal((await service.decide(reviewer, actionId, 'approve')).state, 'approved');
  const receipt = await service.execute(caller, actionId);
  assert.equal(receipt.state, 'executed');
  assert.deepEqual(receipt.result, input);
  const fresh = { ...replacement, version: 2, role: receipt.result.role, action_id: actionId };
  await receive('new promotion', fresh, 'applied');
  await receive('promotion retry', fresh, 'duplicate');
  await receive('late legacy promotion', old, 'invalid');
  assert.deepEqual(await current(owner), [fresh]);
  const parked = await owner.query('SELECT body FROM quarantine');
  assert.equal(parked.rowCount, 7);
  assert.ok(parked.rows.every(({ body }) => body.action_id === old.action_id));
  const journal = await owner.query('SELECT event FROM changes ORDER BY seq');
  assert.equal(journal.rowCount, 4);
  assert.deepEqual(journal.rows[3].event, fresh);
  observe('after quarantine', { parked: parked.rowCount, changes: journal.rowCount });
  t.diagnostic(
    'Unbound deliveries rejected=9, distinct quarantined bodies=7, new approved promotion applied once',
  );
}

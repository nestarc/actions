const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, actor, reviewer, name, input } = require('./fixture.cjs');

test('replaying a rejected intent cannot create a fresh proposal or approve it', async (t) => {
  const { service, propose, counts, owner } = await fixture(t);
  const { actionId } = await propose();
  const rejected = await service.decide(reviewer, actionId, 'reject');
  assert.equal(rejected.next, 'stop');
  assert.equal(rejected.state, 'rejected');
  assert.deepEqual(await propose(), rejected);
  await assert.rejects(service.decide(reviewer, actionId, 'approve'), { code: 'INVALID_STATE' });
  await assert.rejects(service.execute(actor, actionId), { code: 'APPROVAL_REQUIRED' });
  assert.equal((await owner.query('SELECT * FROM nestarc_actions')).rowCount, 1);
  assert.deepEqual(await counts(), { changes: 0, outbox: 0, executions: 0 });
});

test('a suppressed domain event rolls back the change and leaves approval unconsumed', async (t) => {
  const { service, approve, owner, counts } = await fixture(t);
  const id = await approve();
  await owner.query(`CREATE FUNCTION suppress_event() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RETURN NULL; END $$;
    CREATE TRIGGER skip_insert BEFORE INSERT ON demo_outbox FOR EACH ROW EXECUTE FUNCTION suppress_event()`);
  await assert.rejects(service.execute(actor, id), { code: 'INVALID_STATE' });
  assert.equal((await service.get(actor, id)).state, 'approved');
  assert.deepEqual(await counts(), { changes: 0, outbox: 0, executions: 0 });
});

test('two tenants execute identical keys concurrently with independent receipts and RLS', async (t) => {
  const { service, store, pool } = await fixture(t);
  const both = await Promise.all(
    ['tenant-a', 'tenant-b'].map(async (tenantId) => {
      const identity = { ...actor, tenantId };
      const { actionId } = await service.propose(identity, name, 'same-key', input);
      await service.decide({ ...reviewer, tenantId }, actionId, 'approve');
      await service.execute(identity, actionId);
      await store.transaction(tenantId, true, async ({ tx }) => {
        const rows = (
          await tx.query('SELECT tenant_id, action_id FROM nestarc_action_events ORDER BY event_id')
        ).rows;
        assert.deepEqual(
          rows,
          Array.from({ length: 3 }, () => ({ tenant_id: tenantId, action_id: actionId })),
        );
      });
      return actionId;
    }),
  );
  assert.notEqual(both[0], both[1]);
  assert.equal((await pool.query('SELECT * FROM nestarc_action_events')).rowCount, 0);
  await assert.rejects(pool.query('UPDATE demo_grants SET revoked_at=clock_timestamp()'), {
    code: '42501',
  });
  await assert.rejects(pool.query("UPDATE demo_permissions SET permission='other'"), {
    code: '42501',
  });
});

test('expired proposals keep their key and a fresh review needs a new intent', async (t) => {
  const { service, propose, owner, counts } = await fixture(t);
  const { actionId } = await propose();
  await owner.query('UPDATE nestarc_actions SET expires_at_ms=0');
  const expired = await propose();
  assert.equal(expired.actionId, actionId);
  assert.equal(expired.next, 'new_proposal');
  await assert.rejects(service.decide(reviewer, actionId, 'approve'), { code: 'EXPIRED' });
  const fresh = await service.propose(actor, name, 'ticket-2', input);
  assert.notEqual(fresh.actionId, actionId);
  assert.equal(fresh.state, 'pending');
  assert.equal((await counts()).changes, 0);
});

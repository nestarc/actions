const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { fixture, actor, reviewer } = require('./fixture.cjs');
const { authorize } = require('../../examples/role-change.cjs');

test('a process dies after commit and the next process recovers the same receipt', async (t) => {
  const { approve, service, schema, counts } = await fixture(t);
  const id = await approve();
  const run = spawnSync(process.execPath, [require.resolve('./process.cjs'), schema, id], {
    timeout: 15000,
  });
  assert.equal(run.status, 42, run.stderr.toString());
  const result = await service.get(actor, id);
  assert.equal(result.state, 'executed');
  assert.deepEqual(await service.execute(actor, id), result);
  assert.deepEqual(await counts(), { changes: 1, outbox: 1, executions: 1 });
});

test('an explicit revocation prevents further use of a previously approved ID', async (t) => {
  const { approve, service, counts } = await fixture(t);
  const id = await approve();
  await service.decide(reviewer, id, 'revoke');
  await assert.rejects(service.execute(actor, id), { code: 'APPROVAL_REQUIRED' });
  assert.equal((await service.get(actor, id)).state, 'revoked');
  assert.equal((await counts()).changes, 0);
});

test('authority rows remain locked from the policy decision until commit', async (t) => {
  const { approve, owner, build } = await fixture(t);
  const id = await approve();
  const guarded = build({
    authorize: async (check, tx) => {
      const policy = await authorize(check, tx);
      assert.equal(policy.allowed, true);
      await assert.rejects(
        owner.query("SELECT * FROM demo_grants WHERE tenant_id='tenant-a' FOR UPDATE NOWAIT"),
        { code: '55P03' },
      );
      return policy;
    },
  });
  await guarded.execute(actor, id);
});

test('a policy deadline that expires while the handler runs rolls back all effects', async (t) => {
  const { approve, owner, build, counts } = await fixture(t);
  const id = await approve();
  await owner.query(`CREATE FUNCTION delay_role() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN PERFORM pg_sleep(0.12); RETURN NEW; END $$;
    CREATE TRIGGER wait_for_ttl BEFORE UPDATE ON demo_members FOR EACH ROW EXECUTE FUNCTION delay_role()`);
  const service = build({
    authorize: async (check, tx) => {
      const decision = await authorize(check, tx);
      const { rows } = await tx.query(
        'SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS ms',
      );
      return { ...decision, expiresAt: Number(rows[0].ms) + 65 };
    },
  });
  await assert.rejects(service.execute(actor, id), { code: 'EXPIRED' });
  assert.deepEqual(await counts(), { changes: 0, outbox: 0, executions: 0 });
});

test('expiry while recording a decision or execution rolls back the whole transaction', async (t) => {
  const { build, store, service, propose, counts, owner } = await fixture(t);
  const { actionId } = await propose();
  const delayed = build({
    store: {
      transaction: (tenant, readOnly, work) =>
        store.transaction(tenant, readOnly, (session) => {
          // Advance the clock only after the real UPDATE and event INSERT have run.
          const transition = session.transition.bind(session);
          session.transition = async (before, after, by, deadline) => {
            await transition(before, after, by, deadline);
            session.now = async () => deadline;
          };
          return work(session);
        }),
    },
  });
  await assert.rejects(delayed.decide(reviewer, actionId, 'approve'), { code: 'EXPIRED' });
  assert.equal((await service.get(actor, actionId)).state, 'pending');
  await service.decide(reviewer, actionId, 'approve');
  await assert.rejects(delayed.execute(actor, actionId), { code: 'EXPIRED' });
  assert.equal((await service.get(actor, actionId)).state, 'approved');
  assert.equal((await owner.query('SELECT * FROM nestarc_action_events')).rowCount, 2);
  assert.deepEqual(await counts(), { changes: 0, outbox: 0, executions: 0 });
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { ActionsService } = require('@nestarc/actions');
const { ReportRetry, localAdapter, outcome } = require('../../examples/report-retry.cjs');
const { fixture, actor, reviewer } = require('./fixture.cjs');

async function report(t) {
  const { owner, store, schema } = await fixture(t);
  const eventId = randomUUID();
  const failureId = randomUUID();
  await owner.query(`CREATE TABLE demo_delivery(
    tenant_id text NOT NULL, event_id uuid NOT NULL, failure_id uuid NOT NULL, event_type text NOT NULL,
    revision integer NOT NULL, received_revision integer, state text NOT NULL,
    evidence text NOT NULL, deduplicates boolean NOT NULL, requeues integer NOT NULL DEFAULT 0,
    PRIMARY KEY (tenant_id,event_id), UNIQUE (tenant_id,failure_id));
    GRANT SELECT, UPDATE ON demo_delivery TO ${schema}_app`);
  await owner.query(
    `INSERT INTO demo_delivery
    VALUES($1,$2,$3,'report.updated',7,6,'FAILED','rolled_back',true)`,
    [actor.tenantId, eventId, failureId],
  );
  let allowed = true;
  const build = (adapter) =>
    new ActionsService([new ReportRetry(adapter)], {
      store,
      authorize: (check) =>
        allowed &&
        check.permission === 'reports:retry' &&
        check.input.failureId === failureId &&
        Object.keys(actor).every((k) => check.actor[k] === actor[k]) &&
        (['inspect', 'propose'].includes(check.phase) || check.approverId === reviewer.approverId)
          ? { allowed: true, version: '1' }
          : false,
    });
  const service = build(localAdapter);
  const propose = () => service.propose(actor, 'report.retry', 'retry:' + failureId, { failureId });
  const approve = async () => {
    const { actionId } = await propose();
    await service.decide(reviewer, actionId, 'approve');
    return actionId;
  };
  const current = async () => (await owner.query('SELECT * FROM demo_delivery')).rows[0];
  return {
    eventId,
    failureId,
    build,
    service,
    owner,
    propose,
    approve,
    current,
    revoke: () => {
      allowed = false;
    },
  };
}

test('a legacy adapter without conditional retry never falls back to retry()', async (t) => {
  const { build, failureId, current } = await report(t);
  const legacy = build({ retry: assert.fail });
  await assert.rejects(legacy.propose(actor, 'report.retry', 'one', { failureId }), {
    code: 'FORBIDDEN',
  });
  assert.equal((await current()).requeues, 0);
});

test('a single failed attempt queues once. A sender acknowledgement cannot confirm the receiver', async (t) => {
  const { build, service, owner, approve, eventId, current } = await report(t);
  const id = await approve();
  const receipts = await Promise.all(Array.from({ length: 12 }, () => service.execute(actor, id)));
  assert.ok(receipts.every((r) => r.result.eventId === eventId && r.result.delivery === 'queued'));
  assert.equal(outcome(await current()), 'queued');
  await owner.query("UPDATE demo_delivery SET state='SENT',evidence='missing'");
  assert.equal(outcome(await current()), 'unconfirmed');
  const restarted = build(localAdapter);
  assert.deepEqual(await restarted.get(actor, id), receipts[0]);
  await owner.query("UPDATE demo_delivery SET evidence='committed',received_revision=7");
  assert.equal(outcome(await current()), 'confirmed');
  assert.deepEqual(await restarted.execute(actor, id), receipts[0]);
  assert.equal((await current()).requeues, 1);
});

for (const [label, change] of [
  ['already committed', "evidence='committed',received_revision=7"],
  ['unknown outcome', "evidence='missing'"],
  ['newer report', 'received_revision=8'],
  ['no downstream deduplication', 'deduplicates=false'],
  ['another failed attempt', 'failure_id=gen_random_uuid()'],
  ['different report revision', 'revision=8'],
]) {
  test('stops when the reviewed attempt changes: ' + label, async (t) => {
    const { service, owner, approve, current } = await report(t);
    const id = await approve();
    await owner.query('UPDATE demo_delivery SET ' + change);
    await assert.rejects(service.execute(actor, id), { code: 'STALE_PLAN' });
    assert.equal((await current()).requeues, 0);
  });
}

test('a revoked operator cannot requeue or inspect', async (t) => {
  const { service, approve, revoke, current } = await report(t);
  const id = await approve();
  revoke();
  await assert.rejects(service.execute(actor, id), { code: 'FORBIDDEN' });
  await assert.rejects(service.get(actor, id), { code: 'FORBIDDEN' });
  assert.equal((await current()).requeues, 0);
});

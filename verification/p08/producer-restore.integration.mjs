import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkpoints } from './frozen/checkpoints.mjs';
import { name, reviewer } from '../../tests/postgres/fixture.cjs';
import { disconnect } from './catchup-faults.mjs';
import { entries, onArchive } from './durable-archive.mjs';
import { caller, loadBase, producer, recover, state, stream } from './producer.mjs';

const observe = checkpoints('producer-restore');

async function history(owner) {
  const { rows } = await owner.query(`
    SELECT business_key,array_agg(e.state ORDER BY event_id) AS path
      FROM nestarc_actions a JOIN nestarc_action_events e USING (tenant_id,action_id)
      GROUP BY business_key`);
  return Object.fromEntries(rows.map((r) => [r.business_key, r.path]));
}

async function archiveData(db) {
  const {
    rows: [info],
  } = await db.query(
    'SELECT system_identifier,pg_postmaster_start_time()::text AS started FROM pg_control_system()',
  );
  const {
    rows: [{ archive, target }],
  } = await db.query('SELECT archive,target FROM recovery_points WHERE stream=$1', [stream]);
  return { info, archive, target, rows: await entries(db, stream) };
}

test('P08-17 recover the producer from B alone and resume authorized work', async (t) => {
  assert.equal(process.env.P08_ARCHIVE_URL, undefined);
  const { info, archive, target, rows } = await onArchive(archiveData);
  const host = await producer(t, false);
  const { owner, actions } = host;
  await loadBase(host, target.base, archive);
  const {
    rows: [{ action_id: revoked }],
  } = await owner.query(
    "SELECT action_id FROM nestarc_actions WHERE business_key='revoked' AND state='approved'",
  );
  async function closed() {
    await assert.rejects(actions.execute(caller('revoked'), revoked), { code: 'FORBIDDEN' });
    await assert.rejects(
      host.poll(async () => assert.fail('stale event')),
      /Producer is closed/,
    );
    assert.deepEqual(await state(owner), { hashes: target.base.hashes, next: target.base.next });
  }
  const restored = { hashes: target.hashes, next: target.next };

  await t.test(
    'a stale backup repeats a delivery and still allows the revoked approval',
    async (t) => {
      const control = await producer(t, true);
      await loadBase(control, target.base, archive);
      const repeated = [];
      await control.poll(async (record) => repeated.push(record.payload.memberId));
      assert.deepEqual(repeated, ['prior']);
      const result = await control.actions.execute(caller('revoked'), revoked);
      observe('unsafe restore', { repeated, state: result.state });
      assert.equal(result.state, 'executed');
      assert.deepEqual(result.result, { memberId: 'revoked', role: 'admin' });
      t.diagnostic('unguarded baseline accepted one revoked approval and republished one event');
      await closed();
    },
  );

  await t.test(
    'gaps, corruption, counter rewind and incorrect final hashes keep the producer closed',
    async () => {
      await assert.rejects(recover(host, target, rows.slice(1)), /Incomplete journal/);
      await assert.rejects(
        recover(host, target, [{ ...rows[0], body: '{}' }, ...rows.slice(1)]),
        /Journal digest mismatch/,
      );
      const wrong = { ...target, hashes: { ...target.hashes, demo_grants: 'wrong' } };
      await assert.rejects(recover(host, wrong, rows), /Producer differs/);
      const rewind = { ...target, next: target.base.next };
      await assert.rejects(recover(host, rewind, rows), /Producer differs/);
      await closed();
    },
  );

  await t.test('commit interruption and lost reply preserve the promotion decision', async (t) => {
    const lost = /Connection terminated unexpectedly/;
    await assert.rejects(
      recover(host, target, rows, (db) => disconnect(t, db, owner, false, 'producer')),
      lost,
    );
    await closed();
    const copies = [...rows, ...rows].reverse();
    await assert.rejects(
      recover(host, target, copies, (db) =>
        disconnect(t, db, owner, true, 'producer', async () =>
          assert.deepEqual(await state(owner), restored),
        ),
      ),
      lost,
    );
    assert.equal(
      observe('recover after lost reply', await recover(host, target, rows)),
      'verified',
    );
  });

  // Never use a client receipt, prior grant or observed expiry to rebuild a row.
  const { remote, ids, prior, done, deadlines } = JSON.parse(
    readFileSync(process.env.P08_OBSERVATIONS, 'utf8'),
  );
  assert.equal(info.system_identifier, remote.system_identifier);
  assert.notEqual(info.started, remote.started);
  assert.equal(ids.revoked, revoked);
  const approved = ['pending', 'approved'];
  const executed = [...approved, 'executed'];
  const restoredPaths = await history(owner);
  observe(
    'restored action histories',
    Object.entries(restoredPaths).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  assert.deepEqual(restoredPaths, {
    prior: executed,
    revoked: [...approved, 'revoked'],
    withdrawn: approved,
    reissued: approved,
    replaced: approved,
    'short-grant': approved,
    'short-action': approved,
    approved,
    pending: ['pending'],
    rejected: ['pending', 'rejected'],
    done: executed,
  });
  const { rows: actual } = await owner.query(`
    SELECT business_key,action_id,expires_at_ms,expires_at::text AS grant_deadline
    FROM nestarc_actions JOIN demo_grants USING(tenant_id,grant_id) ORDER BY business_key`);
  observe('restored deadlines', {
    changes: rows.length,
    actions: actual.length,
    unchanged: JSON.stringify(actual) === JSON.stringify(deadlines),
  });
  assert.deepEqual(actual, deadlines);
  // Wait for PostgreSQL's clock, never synthesize expiration in restored rows.
  await owner.query(`
    SELECT pg_sleep(greatest(0,least(6,max(expires_at_ms)/1000.0-extract(epoch FROM clock_timestamp())+0.01)))
      FROM nestarc_actions WHERE business_key LIKE 'short-%'`);

  await t.test('permissions and deadlines still limit restored approvals', async () => {
    for (const [key, code] of Object.entries({
      pending: 'APPROVAL_REQUIRED',
      rejected: 'APPROVAL_REQUIRED',
      revoked: 'APPROVAL_REQUIRED',
      withdrawn: 'FORBIDDEN',
      'short-grant': 'FORBIDDEN',
      'short-action': 'EXPIRED',
      reissued: 'STALE_PLAN',
      replaced: 'FORBIDDEN',
    }))
      await assert.rejects(
        actions.execute(caller(key), ids[key]),
        (err) => observe('deny ' + key, err.code) === code,
      );
    await assert.rejects(
      actions.execute(caller('replacement'), ids.replaced),
      (err) => observe('deny replacement', err.code) === 'NOT_FOUND',
    );
    const status = await actions.get(caller('short-action'), ids['short-action']);
    assert.equal(status.state, 'expired');
    assert.deepEqual(await state(owner), restored);
  });

  await t.test(
    'both executed results replay exactly and only the unsent event is published',
    async () => {
      for (const [key, result] of Object.entries({ prior, done })) {
        const receipt = await actions.execute(caller(key), ids[key]);
        assert.deepEqual(receipt, result);
        observe('replay ' + key, receipt.state);
      }
      assert.deepEqual(await state(owner), restored);
      const { rows: outbox } = await owner.query(`
      SELECT id,payload->>'actionId' AS action,status FROM outbox_events ORDER BY status`);
      assert.deepEqual(
        outbox.map(({ action, status }) => [action, status]),
        [
          [ids.done, 'PENDING'],
          [ids.prior, 'SENT'],
        ],
      );
      const published = [];
      await host.poll(async (record) => published.push(record.id), 5);
      observe('poll restored outbox', {
        before: outbox.map((r) => r.status),
        sent: published.length,
      });
      assert.deepEqual(published, [outbox[0].id]);
    },
  );

  await t.test(
    'resume old proposals and authorize a new generation with fresh identities',
    async () => {
      const newKey = 'replacement';
      const proposal = await actions.propose(caller(newKey), name, newKey, {
        memberId: 'replaced',
        role: 'admin',
      });
      await actions.decide(reviewer, proposal.actionId, 'approve');
      await actions.decide(reviewer, ids.pending, 'approve');
      for (const key of ['approved', 'pending', newKey]) {
        const receipt = await actions.execute(
          caller(key),
          key === newKey ? proposal.actionId : ids[key],
        );
        assert.equal(observe('execute ' + key, receipt.state), 'executed');
      }
      const changed = ['approved', 'done', 'pending', 'prior', 'replaced'];
      const { rows: members } = await owner.query(`
      SELECT member_id FROM demo_members WHERE role='admin' AND version=2 ORDER BY member_id`);
      assert.deepEqual(
        members.map((m) => m.member_id),
        changed,
      );
      const paths = await history(owner);
      for (const key of ['approved', 'pending', newKey]) assert.deepEqual(paths[key], executed);
      const {
        rows: [summary],
      } = await owner.query(`
      SELECT count(*)::int AS events, count(DISTINCT payload->>'actionId')::int AS ids,
        count(*) FILTER(WHERE status='SENT')::int AS sent FROM outbox_events`);
      assert.deepEqual(observe('outbox totals', summary), { events: 5, ids: 5, sent: 2 });
      const {
        rows: [next],
      } = await owner.query(`
      INSERT INTO demo_permissions (tenant_id,subject_type,subject_id,permission)
      VALUES ('tenant-a','approver','fresh','members.approveRole') RETURNING version,issuance_id`);
      assert.equal(next.issuance_id, target.next.demo_permissions_issuance_id_seq);
      assert.equal(next.version, target.next.demo_policy_revision);
      const {
        rows: [{ first }],
      } = await owner.query(
        `
      SELECT min(event_id) AS first FROM nestarc_action_events WHERE action_id=$1`,
        [proposal.actionId],
      );
      assert.equal(first, target.next.nestarc_action_events_event_id_seq);
    },
  );
  t.diagnostic(
    `restored 11 actions, ${rows.length} changes, 2 exact replays, 9 blocked attempts and 3 new executions`,
  );
});

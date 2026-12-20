import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkpoints } from './frozen/checkpoints.mjs';
import { actor, name, reviewer } from '../../tests/postgres/fixture.cjs';
import { setupArchive, offline } from './archive-fixture.mjs';
import { buildCandidate } from './candidate.mjs';
import { initialize, publish } from './durable-archive.mjs';
import { caller, checkpoint, producer, seal, stream } from './producer.mjs';

const observe = checkpoints('producer');

const alternate = { ...reviewer, approverId: 'alternate' };
const addReviewer = `INSERT INTO demo_permissions(tenant_id,subject_type,subject_id,permission)
 VALUES ('tenant-a','approver','alternate','members.approveRole') RETURNING issuance_id`;

async function seed(owner) {
  // A reviewer issuance cannot pass through a lossy Number conversion.
  await owner.query(
    'ALTER SEQUENCE demo_permissions_issuance_id_seq RESTART WITH 9007199254740993',
  );
  const keys = [
    'prior',
    'revoked',
    'withdrawn',
    'reissued',
    'replaced',
    'short-action',
    'short-grant',
    'approved',
    'pending',
    'rejected',
    'done',
  ];
  await owner.query(
    `
    WITH fresh AS (
      INSERT INTO demo_members (tenant_id,member_id,role)
      SELECT $1,unnest($2::text[]),'member' RETURNING *
    )
    INSERT INTO demo_grants (tenant_id,grant_id,principal_id,agent_id,member_id,action_name,expires_at,generation_id)
      SELECT tenant_id,member_id,$3,$4,member_id,$5,clock_timestamp()+
        CASE WHEN member_id='short-grant' THEN interval '5 seconds' ELSE interval '1 hour' END,
        generation_id FROM fresh`,
    [actor.tenantId, keys, actor.principalId, actor.agentId, name],
  );
  return (await owner.query(addReviewer)).rows[0].issuance_id;
}

test('P08-17 archive an Actions producer before and after authorization changes', async (t) => {
  const remote = await setupArchive(t);
  const host = await producer(t, true);
  const { owner, actions } = host;
  const short = buildCandidate(
    { build: (options) => host.build({ ...options, ttlMs: 5000 }) },
    'issuance',
  );
  const ids = {};
  async function propose(key, service = actions) {
    const plan = await service.propose(caller(key), name, key, { memberId: key, role: 'admin' });
    assert.equal(plan.state, 'pending');
    observe('propose ' + key, plan.state);
    ids[key] = plan.actionId;
  }
  async function approve(key, human = reviewer) {
    const result = await actions.decide(human, ids[key], 'approve');
    assert.equal(observe('approve ' + key, result.state), 'approved');
  }

  const original = await seed(owner);
  for (const key of [
    'prior',
    'revoked',
    'withdrawn',
    'reissued',
    'replaced',
    'short-action',
    'short-grant',
  ]) {
    await propose(key, key === 'short-action' ? short : actions);
    await approve(key, key === 'reissued' ? alternate : reviewer);
  }
  await propose('approved');
  const prior = await actions.execute(caller('prior'), ids.prior);
  const base = await checkpoint(host);
  await initialize(stream, base);
  const {
    rows: [{ live }],
  } = await owner.query(`
     SELECT count(*)::int AS live FROM nestarc_actions WHERE business_key LIKE 'short-%'
       AND expires_at_ms>extract(epoch FROM clock_timestamp())*1000`);
  observe('backup', { prior: prior.state, actions: Object.keys(ids).length, live });
  assert.equal(live, 2);
  t.diagnostic(
    `pg_dump bytes=${base.archive.length}, backed up 8 actions while both short deadlines were live`,
  );

  const sent = [];
  await host.poll(async (record) => sent.push(record.payload.actionId));
  assert.deepEqual(sent, [ids.prior]);
  observe('publish prior', sent.length);
  observe('revoke', (await actions.decide(reviewer, ids.revoked, 'revoke')).state);
  await owner.query(
    "UPDATE demo_grants SET revoked_at=clock_timestamp() WHERE grant_id='withdrawn'",
  );
  await owner.query("DELETE FROM demo_permissions WHERE subject_id='alternate'");
  const fresh = (await owner.query(addReviewer)).rows[0].issuance_id;
  observe('reissue reviewer', fresh !== original);
  assert.notEqual(original, fresh);
  // Same member, role, version and unexpired old grant. Only the generation changes.
  await owner.query(
    `
    WITH next AS (UPDATE demo_members SET generation_id=gen_random_uuid()
      WHERE member_id='replaced' RETURNING *)
    INSERT INTO demo_grants (tenant_id,grant_id,principal_id,agent_id,member_id,action_name,expires_at,generation_id)
      SELECT tenant_id,'replacement',$1,$2,member_id,$3,clock_timestamp()+interval '1 hour',generation_id
        FROM next`,
    [actor.principalId, actor.agentId, name],
  );
  await approve('approved');
  await propose('pending');
  await propose('rejected');
  observe('reject', (await actions.decide(reviewer, ids.rejected, 'reject')).state);
  await propose('done');
  await approve('done');
  const done = await actions.execute(caller('done'), ids.done);
  const point = await seal(host, base.manifest);
  await offline(async () => {
    await assert.rejects(publish(stream, point), { code: '55000' });
  });
  await publish(stream, point);
  t.diagnostic(
    `${point.target.end} committed row changes archived on B after outage, reviewer issuance ${original} -> ${fresh}`,
  );

  const { rows: deadlines } = await owner.query(`
    SELECT business_key,action_id,expires_at_ms,expires_at::text AS grant_deadline
    FROM nestarc_actions JOIN demo_grants USING(tenant_id,grant_id) ORDER BY business_key`);
  observe('seal after outage', {
    done: done.state,
    changes: point.target.end,
    actions: deadlines.length,
  });
  writeFileSync(
    process.env.P08_OBSERVATIONS,
    JSON.stringify({ remote, prior, done, ids, deadlines }),
    { flag: 'wx', mode: 0o600 },
  );
});

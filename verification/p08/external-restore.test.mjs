import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { onArchive } from './durable-archive.mjs';
import { check, dispatch, jobs, policies, quarantinePending } from './external-dispatch.mjs';
import { changed, send } from './external-provider.mjs';

test('P08-21 retry from durable intents after losing A and restarting B', async (t) => {
  assert.equal(process.env.P08_ARCHIVE_URL, undefined);
  const {
    rows: [info],
  } = await onArchive((db) =>
    db.query(
      'SELECT system_identifier,pg_postmaster_start_time()::text AS started FROM pg_control_system()',
    ),
  );
  const restored = {};

  // Dispatch decisions use only B's durable sender records. No test trace
  // or provider-side status lookup helps the sender decide whether to retry.
  assert.equal(await quarantinePending(), 6);
  assert.equal(await quarantinePending(), 0);
  for (const scenario of Object.keys(policies)) {
    for (const job of await jobs(scenario)) {
      assert.equal(
        job.state,
        scenario === 'race' ? 'done' : job.policy === 'quarantine' ? 'unknown' : 'started',
      );
      const reply = await dispatch(job.reference);
      if (scenario === 'lost' || scenario === 'crash') assert.equal(reply.status, 200);
      else if (scenario === 'blind') assert.equal(reply.status, 201);
      else assert.equal(reply, undefined);
      assert.equal(await dispatch(job.reference), undefined);
    }
  }

  await t.test('keyed payment, mail and API requests recover the original IDs', async () => {
    for (const scenario of ['race', 'lost', 'crash']) {
      for (const job of await jobs(scenario)) {
        const count = scenario === 'race' ? 1 : 2;
        const ids = await check(job, 1, 'done', count);
        if (scenario !== 'race') restored[job.reference] = ids;
        const conflict = await send(changed(job));
        assert.deepEqual(conflict, { status: 409, body: 'CONTENT_CONFLICT' });
        assert.deepEqual(await check(job, 1, 'done', count), ids);
      }
    }
  });
  await t.test('blind retry repeats all three effects', async () => {
    for (const job of await jobs('blind')) restored[job.reference] = await check(job, 2, 'done', 2);
  });
  await t.test('legacy quarantine prevents resends but cannot guarantee completion', async () => {
    for (const scenario of ['accepted', 'absent']) {
      for (const job of await jobs(scenario)) {
        restored[job.reference] = await check(job, scenario === 'accepted' ? 1 : 0, 'unknown', 1);
      }
    }
  });

  const { remote, observed } = JSON.parse(readFileSync(process.env.P08_OBSERVATIONS, 'utf8'));
  assert.equal(info.system_identifier, remote.system_identifier);
  assert.notEqual(info.started, remote.started);
  assert.equal(Object.keys(observed).length, 15);
  assert.equal(Object.keys(restored).length, 15);
  for (const [reference, ids] of Object.entries(observed)) {
    for (const id of ids) assert.ok(restored[reference].includes(id));
  }
  for (const job of await jobs('blind')) assert.notEqual(observed[job.reference][0], job.result);
  t.diagnostic(
    'keyed original results recovered=6/6, extra effects=0, blind retries duplicated=3, quarantined=6 (3 accepted, 3 absent)',
  );
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkpoints } from './frozen/checkpoints.mjs';
import { setupArchive } from './archive-fixture.mjs';
import { batchSender } from './batch-sender.mjs';
import { check, dispatch, enqueue, installDispatch, jobs, policies } from './external-dispatch.mjs';
import { changed, installProvider, send } from './external-provider.mjs';

const observe = checkpoints('external');

test('P08-21 external acceptance and ambiguous responses', async (t) => {
  const remote = await setupArchive(t);
  await installDispatch();
  await installProvider();
  const sender = await batchSender(t);
  const scenarios = Object.keys(policies);
  const messages = new Map();
  const observed = {};
  await sender.send(scenarios.length, async (message) => {
    const scenario = scenarios[messages.size];
    await enqueue(scenario, message);
    messages.set(scenario, message);
  });
  await sender.check();

  await t.test(
    'eight simultaneous first submissions use one provider reservation per effect',
    async () => {
      for (const job of await jobs('race')) await dispatch(job.reference, 'race');
      for (const job of await jobs('race')) {
        const ids = await check(job, 1, 'done', 1);
        const conflict = await send(changed(job));
        observe('race and conflict ' + job.kind, {
          effects: ids.length,
          state: job.state,
          attempts: job.attempts,
          conflict: conflict.status,
        });
        assert.deepEqual(conflict, { status: 409, body: 'CONTENT_CONFLICT' });
        await check(job, 1, 'done', 1);
      }
    },
  );

  await t.test(
    'replacement transport IDs retain the key and changed content is rejected',
    async () => {
      const before = await jobs('race');
      const message = messages.get('race');
      await enqueue('race', { ...message, messageId: randomUUID() });
      await assert.rejects(
        enqueue('race', { ...message, payload: { ...message.payload, role: 'member' } }),
        /Conflicting external intent/,
      );
      assert.deepEqual(await jobs('race'), before);
    },
  );

  for (const [scenario, mode] of Object.entries({
    lost: 'after',
    crash: 'kill',
    blind: 'after',
    accepted: 'after',
    absent: 'before',
  })) {
    await t.test(`${scenario} leaves no confirmed sender result`, async () => {
      for (const job of await jobs(scenario)) await dispatch(job.reference, mode);
      for (const job of await jobs(scenario)) {
        const ids = await check(job, mode === 'before' ? 0 : 1, 'started', 1);
        observe(scenario + ' ' + job.kind, {
          effects: ids.length,
          state: job.state,
          attempts: job.attempts,
        });
        observed[job.reference] = ids;
      }
    });
  }
  t.diagnostic(
    '3 first-use races with 8 clients, 3 conflicts, 3 SIGKILLs, 9 post-commit resets, 3 pre-acceptance resets',
  );
  writeFileSync(process.env.P08_OBSERVATIONS, JSON.stringify({ remote, observed }), {
    flag: 'wx',
    mode: 0o600,
  });
});

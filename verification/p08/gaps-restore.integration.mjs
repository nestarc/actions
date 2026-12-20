import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkpoints } from './frozen/checkpoints.mjs';
import { offline } from './archive-fixture.mjs';
import { receiver } from './delivery.mjs';
import { closeForRecovery, exported, reconcile } from './gaps.mjs';
import { protocol, restoreDump } from './generation-archive.mjs';
import { binding, denied, retry, withMember } from './generation-probes.mjs';
import { installGenerations } from './generation-state.mjs';
import { deliver } from './revision-inbox.mjs';
import { current } from './revision-state.mjs';

const observe = checkpoints('gaps-restore');

test('P08-20 / a new scanner discovers an entire missing suffix without a delivery hint', async (t) => {
  assert.equal(process.env.P08_ARCHIVE_URL, undefined);
  const source = await receiver(t);
  const { pool } = source;
  await installGenerations(pool);
  await closeForRecovery(pool);
  await restoreDump(pool);
  const point = await protocol.readArchive();
  assert.equal(point.decision.end, 5);
  const base = { archive: point.archive, manifest: point.target.base };
  await protocol.recover(pool);
  const [old] = await current(pool, true);
  observe('restore certified prefix', { end: point.decision.end, role: old.role });
  assert.equal(old.role, 'admin');
  await withMember(pool, async (read) => {
    await offline(() =>
      assert.rejects(reconcile(source, base, { recovering: true }), { code: '55000' }),
    );
    assert.equal(observe('unavailable producer', await read()), null);
    await denied(pool, old);
    assert.deepEqual(
      observe('recover silent suffix', await reconcile(source, base, { recovering: true })),
      {
        start: 5,
        end: 10,
        publication: 'published',
      },
    );
    assert.equal(await read(), null);
  });
  assert.deepEqual((await pool.query('SELECT ready FROM recovery_gate')).rows, [{ ready: true }]);
  assert.deepEqual(observe('rescan', await reconcile(source, base)), {
    start: 10,
    end: 10,
    publication: 'duplicate',
  });
  const events = await exported(base);
  const { rows } = await pool.query("SELECT event->>'action_id' AS id FROM changes ORDER BY seq");
  assert.deepEqual(
    rows.map((r) => r.id),
    events.map((e) => e.payload.actionId),
  );
  assert.equal(new Set(rows.map((r) => r.id)).size, 10);
  const [final] = await current(pool);
  assert.equal(final.action_id, events.at(-1).payload.actionId);
  observe('final deletion', { changes: rows.length, role: final.role });
  assert.equal(final.role, null);
  assert.deepEqual(await current(pool, true), [final]);
  assert.equal((await protocol.readArchive()).decision.end, 10);
  await withMember(pool, async (read) => {
    for (const event of events.toReversed()) {
      const outcome = await deliver(source, retry(event));
      observe('retry reverse ' + (events.indexOf(event) + 1), outcome);
      assert.ok(['stale', 'duplicate', 'generation'].includes(outcome));
      await denied(pool, binding(event));
      assert.equal(await read(), null);
    }
  });
  assert.deepEqual(await current(pool), [final]);
  assert.equal(
    observe('changes after retries', (await pool.query('SELECT * FROM changes')).rowCount),
    10,
  );
});

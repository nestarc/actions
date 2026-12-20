import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkpoints } from './frozen/checkpoints.mjs';
import { offline, setupArchive } from './archive-fixture.mjs';
import { receiver } from './delivery.mjs';
import { onArchive } from './durable-archive.mjs';
import { extend, reconcile, startExport } from './gaps.mjs';
import { backup, protocol } from './generation-archive.mjs';
import {
  allowed,
  binding,
  denied,
  memberId,
  publicRow,
  retry,
  withMember,
} from './generation-probes.mjs';
import { generationSender } from './generation-sender.mjs';
import { installGenerations } from './generation-state.mjs';
import { deliver } from './revision-inbox.mjs';

const observe = checkpoints('gaps');

test('P08-20 / reconcile a silent tail and out-of-order generation changes', async (t) => {
  await setupArchive(t);
  const source = await receiver(t);
  const { pool } = source;
  await installGenerations(pool);
  const sender = await generationSender(t, memberId);
  const a1 = await sender.create();
  const a2 = await sender.change('admin');
  for (const msg of [a1, a2])
    assert.equal(await deliver(source, msg, { baseline: true }), 'applied');
  const base = await backup(pool);
  await startExport(base);
  const scan = (options) => reconcile(source, base, options);
  assert.deepEqual(observe('scan baseline', await scan()), {
    start: 0,
    end: 0,
    publication: 'published',
  });
  const a3 = await sender.change('member');
  const a4 = await sender.change('admin');
  const a5 = await sender.retire();
  const b1 = await sender.create();
  const b2 = await sender.change('admin');
  await extend(base, [a3, a4, a5, b1, b2]);
  const position = async () =>
    (await pool.query('SELECT position FROM stream_head')).rows[0].position;

  await withMember(pool, async (read) => {
    await t.test('completed Inbox receipts do not imply applied business versions', async () => {
      assert.equal(observe('deliver a4', await deliver(source, a4)), 'gap');
      assert.equal(observe('deliver b1', await deliver(source, b1)), 'generation');
      assert.equal(observe('deliver retry(a4)', await deliver(source, retry(a4))), 'gap');
      assert.equal(observe('deliver a3', await deliver(source, a3)), 'applied');
      assert.equal(observe('prefix after out-of-order delivery', await position()), 1);
      assert.deepEqual(await read(), publicRow(a2));
    });
    await t.test(
      'no progress from an unavailable, incomplete or corrupt producer copy',
      async () => {
        await offline(() => assert.rejects(scan(), { code: '55000' }));
        await onArchive(async (db) => {
          const {
            rows: [row],
          } = await db.query('DELETE FROM producer_log WHERE seq=3 RETURNING body');
          await assert.rejects(scan(), /Incomplete journal/);
          await db.query("INSERT INTO producer_log VALUES (3,'{}')");
          await assert.rejects(scan(), /digest mismatch/);
          await db.query('UPDATE producer_log SET body=$1 WHERE seq=3', [row.body]);
        });
        assert.equal(observe('prefix after bad producer copies', await position()), 1);
        assert.deepEqual(await read(), publicRow(a2));
      },
    );
    await t.test(
      'resume from the exact committed prefix after interruption and concurrent scans',
      async () => {
        await assert.rejects(
          scan({
            afterApply: (seq) => {
              if (seq === 3) throw new Error('Scanner interrupted');
            },
          }),
          /Scanner interrupted/,
        );
        assert.equal(observe('interrupt during scan', await position()), 3);
        await denied(pool, binding(a2));
        assert.deepEqual(await read(), publicRow(a2));
        const results = await Promise.all([scan(), scan()]);
        assert.deepEqual(
          results.sort((a, b) => a.start - b.start),
          [
            { start: 3, end: 5, publication: 'published' },
            { start: 5, end: 5, publication: 'duplicate' },
          ],
        );
        observe('two scanners', results);
        assert.deepEqual(await read(), publicRow(b2));
        await allowed(pool, binding(b2));
        await denied(pool, binding(a2));
        assert.equal(observe('deliver retry(a5)', await deliver(source, retry(a5))), 'generation');
        assert.equal(observe('after old deletion', await position()), 5);
      },
    );
    await t.test(
      'lose A during the next sweep with a completely silent deletion at the tail',
      async () => {
        await extend(base, [
          await sender.change('member'),
          await sender.retire(),
          await sender.create(),
          await sender.change('admin'),
          await sender.retire(),
        ]);
        await assert.rejects(
          scan({
            afterApply: (seq) => {
              if (seq === 7) throw new Error('Stop before publication');
            },
          }),
          /Stop before publication/,
        );
        assert.equal(observe('stop before publication', await position()), 7);
        assert.equal(
          observe('certified before loss', (await protocol.readArchive()).decision.end),
          5,
        );
        assert.deepEqual(await read(), publicRow(b2));
        await denied(pool, binding(b2));
      },
    );
  });
});

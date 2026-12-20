import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkpoints } from './frozen/checkpoints.mjs';
import { catchUp } from './catchup.mjs';
import { entries, onArchive } from './durable-archive.mjs';
import { evidence, receiptReceiver } from './receipt-fixture.mjs';
import { recoveryGate, restore } from './restore.mjs';
import { confirm, installVisibility, stream } from './visibility.mjs';
import { withReader } from './visibility-reader.mjs';

const observe = checkpoints('visibility-restore');

test('P08-14 recover every observed tuple from B alone', async (t) => {
  assert.equal(process.env.P08_ARCHIVE_URL, undefined);
  const stage = await receiptReceiver(t);
  const { pool } = stage;
  const { info, base } = await onArchive(async (db) => {
    const {
      rows: [info],
    } = await db.query(
      'SELECT system_identifier,pg_postmaster_start_time()::text AS started FROM pg_control_system()',
    );
    const {
      rows: [{ archive, target }],
    } = await db.query('SELECT archive,target FROM recovery_points WHERE stream=$1', [stream]);
    assert.equal(target.end, 48);
    await restore(pool, target.base, archive);
    const result = await catchUp(stage, recoveryGate(target), target, await entries(db, stream));
    assert.deepEqual(result, { applied: true, live: 48, retired: 0 });
    observe('replay archive', {
      applied: result.applied,
      live: result.live,
      retired: result.retired,
    });
    return { info, base: target.base };
  });
  await installVisibility(pool);
  await withReader(pool, async (get) => {
    assert.deepEqual(await get('/history'), []);
    assert.equal(await get('/count'), 0);
    const published = await confirm(pool, base);
    assert.equal(published, 48);
    const repeated = await confirm(pool, base);
    assert.equal(repeated, 0);
    observe('publish twice', { published, repeated });
    const list = await get('/history');
    assert.equal(await get('/count'), 48);
    assert.equal(list.length, 48);
    const recovered = new Map(list.map((r) => [r.action_id, r]));
    assert.equal(recovered.size, 48);
    for (const row of list) {
      assert.equal(row.state, 'CONFIRMED');
      assert.deepEqual(await get('/history/' + row.action_id), row);
    }
    const state = await evidence(pool);
    assert.deepEqual(
      [state.history, state.applied, state.receipts.length, state.inbox],
      [48, 48, 48, 48],
    );
    observe('public and stored counts', {
      public: list.length,
      history: state.history,
      applied: state.applied,
      receipts: state.receipts.length,
      inbox: state.inbox,
    });

    // Read the private client trace only after independently rebuilding the
    // database and recording the complete new public response.
    const { remote, observations, liveReads, raw } = JSON.parse(
      readFileSync(process.env.P08_OBSERVATIONS, 'utf8'),
    );
    assert.equal(info.system_identifier, remote.system_identifier);
    assert.notEqual(info.started, remote.started);
    const seen = new Set();
    let compared = 0;
    function compare(rows, label) {
      for (const row of rows) {
        assert.deepEqual(recovered.get(row.action_id), row, label);
        seen.add(row.action_id);
        compared++;
      }
    }
    for (const sample of observations) {
      assert.equal(sample.list.length, sample.count);
      assert.equal(sample.details.length, sample.count);
      compare(sample.list, sample.label);
      compare(sample.details, sample.label);
    }
    for (const rows of liveReads) {
      assert.equal(rows.length, 40);
      compare(rows, 'live read during outage');
    }
    assert.equal(seen.size, 40);
    const missing = raw.filter((r) => !recovered.has(r.action_id));
    assert.equal(missing.length, 8);
    assert.ok(missing.every((r) => !seen.has(r.action_id)));
    observe('compare recovered public reads', {
      snapshots: observations.length,
      sampled: liveReads.length > 0,
      seen: seen.size,
      recovered: recovered.size,
      missingRaw: missing.length,
      missingPublic: missing.filter((r) => seen.has(r.action_id)).length,
    });
    t.diagnostic(
      `raw control=${raw.length}, missing=${missing.length}, public snapshots=${observations.length}, live reads=${liveReads.length}, tuple comparisons=${compared}`,
    );
    t.diagnostic(
      `observed=${seen.size}, recovered=${recovered.size}, missing=0, additional durable=${recovered.size - seen.size}`,
    );
  });
});

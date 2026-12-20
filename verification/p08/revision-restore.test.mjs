import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkpoints } from './frozen/checkpoints.mjs';
import { disconnect } from './catchup-faults.mjs';
import { receiver } from './delivery.mjs';
import { onArchive } from './durable-archive.mjs';
import { digest } from './journal.mjs';
import { fold, readArchive, recover, snapshot } from './revision-archive.mjs';
import { deliver } from './revision-inbox.mjs';
import { withMembers } from './revision-reader.mjs';
import { current, installState } from './revision-state.mjs';

const observe = checkpoints('revision-restore');

const lost = /Connection terminated unexpectedly/;

function redelivery(row) {
  return {
    scope: { kind: 'tenant', id: row.tenant_id },
    source: 'members',
    consumer: 'member-state.v1',
    eventType: 'member.state.changed',
    schemaVersion: 1,
    messageId: randomUUID(),
    payload: {
      memberId: row.member_id,
      version: row.version,
      role: row.role,
      actionId: row.action_id,
    },
  };
}

// Show what a consumer that forgets deletion markers and overwrites by
// arrival order would do when the original baseline is delivered late.
async function unsafeReplay(pool, archive) {
  const db = await pool.connect();
  try {
    await db.query(`
      CREATE TEMP TABLE naive (LIKE publication INCLUDING ALL);
      INSERT INTO naive SELECT * FROM publication WHERE role IS NOT NULL;
    `);
    await db.query(
      `
      INSERT INTO naive SELECT * FROM jsonb_populate_recordset(NULL::naive,$1)
      ON CONFLICT (tenant_id,member_id) DO UPDATE
      SET version=excluded.version,action_id=excluded.action_id,role=excluded.role`,
      [archive.toString()],
    );
    const {
      rows: [counts],
    } = await db.query(`
      SELECT count(*) FILTER (WHERE p.role IS NOT NULL AND n.version<p.version)::int AS overwritten,
             count(*) FILTER (WHERE p.role IS NULL AND n.role IS NOT NULL)::int AS revived
        FROM naive n JOIN publication p USING (tenant_id,member_id)`);
    return counts;
  } finally {
    db.release(true);
  }
}

test('P08-15 recover confirmed revisions from the surviving archive', async (t) => {
  assert.equal(process.env.P08_ARCHIVE_URL, undefined);
  const info = await onArchive(
    async (db) =>
      (
        await db.query(
          'SELECT system_identifier,pg_postmaster_start_time()::text AS started FROM pg_control_system()',
        )
      ).rows[0],
  );
  const source = await receiver(t);
  const { pool } = source;
  await installState(pool);
  const point = await readArchive();
  assert.equal(point.target.end, 20);
  assert.equal(point.decision.end, 18);
  observe('prefix ends after restart', { archived: point.target.end, decided: point.decision.end });
  await t.test('reject a missing deletion, a version gap and a change after deletion', () => {
    const { archive, target, rows } = point;
    assert.deepEqual(fold(archive, target, [...rows].reverse().concat(rows)), point.prepared);
    const missing = rows.filter((row) => JSON.parse(row.body).role !== null);
    assert.throws(() => fold(archive, target, missing), /Incomplete journal/);
    const append = (event) => {
      const end = target.end + 1;
      const altered = [...rows, { seq: end, body: JSON.stringify(event) }];
      return fold(archive, { ...target, end, digest: digest(target.base, altered) }, altered);
    };
    const keep = point.confirmed.find((r) => r.member_id === 'keep');
    const deleted = point.confirmed.find((r) => r.member_id === 'retire');
    assert.throws(() => append({ ...keep, version: keep.version + 2 }), /Broken revision sequence/);
    assert.throws(
      () => append({ ...deleted, role: 'admin', version: deleted.version + 1 }),
      /Revision after deletion/,
    );
  });
  await withMembers(pool, async (read) => {
    const empty = async () => assert.deepEqual(await read(), []);
    await empty();
    await assert.rejects(
      recover(pool, async (db) => {
        await empty();
        return disconnect(t, db, pool, false, 'restore');
      }),
      lost,
    );
    await empty();
    const aborted = await current(pool);
    assert.deepEqual(aborted, []);
    observe('aborted restore', aborted);
    let visible;
    await assert.rejects(
      recover(pool, (db) =>
        disconnect(t, db, pool, true, 'restore', async () => {
          visible = await read();
          assert.equal(visible.length, 5);
        }),
      ),
      lost,
    );
    assert.equal(await recover(pool), 'duplicate');
    assert.deepEqual(await read(), visible);
    const heads = await current(pool, true);
    observe('restore after lost reply', {
      public: visible.length,
      versions: heads.map((r) => r.version),
      deleted: heads.filter((r) => r.role === null).map((r) => r.member_id),
    });
    assert.deepEqual(
      heads.filter((r) => r.role === null).map((r) => [r.member_id, r.version]),
      [
        ['raced', 5],
        ['retire', 4],
      ],
    );
    // Observations are an oracle only. They are opened after recovery.
    const { remote, observations } = JSON.parse(readFileSync(process.env.P08_OBSERVATIONS, 'utf8'));
    assert.equal(info.system_identifier, remote.system_identifier);
    assert.notEqual(info.started, remote.started);
    assert.equal(observations.length, 17);
    assert.deepEqual(visible, observations.at(-1).list);
    for (const observation of observations) {
      for (const row of observation.list) {
        const head = heads.find(
          (h) => h.tenant_id === row.tenant_id && h.member_id === row.member_id,
        );
        assert.ok(head.version >= row.version, observation.label);
        if (head.version === row.version) assert.deepEqual({ ...head, state: 'CONFIRMED' }, row);
      }
    }
    t.diagnostic(`latest=${visible.length} deleted=${heads.length - visible.length} missing=0`);
    await t.test(
      'an unguarded upsert regresses live members and revives deleted members',
      async (t) => {
        const control = await unsafeReplay(pool, point.archive);
        assert.deepEqual(control, { overwritten: 5, revived: 2 });
        observe('unsafe replay', { overwritten: control.overwritten, revived: control.revived });
        t.diagnostic(`control overwritten=${control.overwritten} revived=${control.revived}`);
      },
    );
    await t.test('fresh Inbox IDs cannot rewind or recreate members after restart', async (t) => {
      const events = [
        ...JSON.parse(point.archive.toString()),
        ...point.rows.map((row) => JSON.parse(row.body)),
      ];
      const counts = { stale: 0, duplicate: 0, conflict: 0, retired: 0 };
      async function check(row, expected) {
        const result = await deliver(source, redelivery(row));
        assert.equal(result, expected);
        counts[result]++;
        assert.deepEqual(await current(pool), point.prepared);
        assert.deepEqual(await current(pool, true), heads);
        assert.deepEqual(await read(), visible);
      }
      for (const row of events.reverse()) {
        const latest = point.prepared.find((r) => r.member_id === row.member_id);
        await check(row, latest.version === row.version ? 'duplicate' : 'stale');
      }
      for (const deleted of heads.filter((r) => r.role === null)) {
        await check({ ...deleted, role: 'admin' }, 'conflict');
        await check(
          { ...deleted, role: 'admin', version: deleted.version + 1, action_id: randomUUID() },
          'retired',
        );
      }
      const keep = heads.find((r) => r.member_id === 'keep');
      await check(
        { ...keep, role: null, version: keep.version - 1, action_id: randomUUID() },
        'stale',
      );
      await check({ ...keep, role: 'admin' }, 'conflict');
      assert.deepEqual(counts, { stale: 21, duplicate: 7, conflict: 3, retired: 2 });
      observe('guarded replay', counts);
      assert.deepEqual(
        await snapshot(pool, { archive: point.archive, manifest: point.target.base }),
        { target: point.target, rows: point.rows },
      );
      t.diagnostic(
        `replayed=33 stale=${counts.stale} duplicate=${counts.duplicate} conflict=${counts.conflict} retired=${counts.retired} overwritten=0 revived=0`,
      );
    });
  });
});

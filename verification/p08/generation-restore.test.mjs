import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { disconnect } from './catchup-faults.mjs';
import { receiver } from './delivery.mjs';
import { onArchive } from './durable-archive.mjs';
import { protocol, restoreDump } from './generation-archive.mjs';
import {
  binding,
  denied,
  memberId,
  publicRow,
  rejectPast,
  retry,
  withMember,
} from './generation-probes.mjs';
import { generationSender } from './generation-sender.mjs';
import { installGenerations } from './generation-state.mjs';
import { deliver } from './revision-inbox.mjs';
import { current } from './revision-state.mjs';

const lost = /Connection terminated unexpectedly/;

// Test the same three inputs against an isolated copy that uses a member
// key and version alone. Each trial starts from the recovered v2 admin.
async function control(pool, oldGrant, demotion, deletion) {
  const db = await pool.connect();
  try {
    await db.query('CREATE TEMP TABLE naive AS SELECT * FROM publication');
    const write = await db.query(
      `
      UPDATE naive n SET role='member' FROM issued_grants g
        WHERE n.tenant_id=g.tenant_id AND n.member_id=g.member_id
        AND g.grant_id=$1 AND n.role='admin'`,
      [oldGrant.grant_id],
    );
    assert.equal(write.rowCount, 1);
    for (const { scope, payload } of [demotion, deletion]) {
      await db.query('TRUNCATE naive; INSERT INTO naive SELECT * FROM publication');
      const change = await db.query(
        `
        UPDATE naive SET version=$3,role=$4
          WHERE tenant_id=$1 AND member_id=$2 AND version+1=$3 RETURNING role`,
        [scope.id, payload.memberId, payload.version, payload.role],
      );
      assert.deepEqual(change.rows, [{ role: payload.role }]);
    }
  } finally {
    db.release(true);
  }
}

test('P08-16 recover and reuse a member after restoring a prior admin grant', async (t) => {
  assert.equal(process.env.P08_ARCHIVE_URL, undefined);
  const {
    rows: [info],
  } = await onArchive((db) =>
    db.query(
      'SELECT system_identifier,pg_postmaster_start_time()::text AS started FROM pg_control_system()',
    ),
  );
  const source = await receiver(t);
  const { pool } = source;
  await installGenerations(pool);
  const bytes = await restoreDump(pool);
  const [initial] = await current(pool);
  assert.equal(initial.role, 'admin');
  assert.equal(initial.version, 2);
  const point = await protocol.readArchive();
  const [final] = point.confirmed;
  assert.notEqual(initial.generation_id, final.generation_id);
  assert.equal(final.role, initial.role);
  assert.equal(final.version, initial.version);
  assert.equal(point.decision.end, 8);
  t.diagnostic(`pg_restore bytes=${bytes}, old v2 admin present, public access closed`);

  await withMember(pool, async (read) => {
    const closed = async () => {
      assert.equal(await read(), null);
      assert.deepEqual(await current(pool), [initial]);
      await denied(pool, initial);
      await denied(pool, final);
    };
    await closed();
    await t.test('a mixed backup cannot activate the wrong delegation', async () => {
      await pool.query('UPDATE issued_grants SET grant_id=$1', [final.grant_id]);
      await assert.rejects(protocol.recover(pool), /Grant registry differs/);
      await closed();
      await pool.query('UPDATE issued_grants SET grant_id=$1', [initial.grant_id]);
    });
    await assert.rejects(
      protocol.recover(pool, async (db) => {
        await closed();
        return disconnect(t, db, pool, false, 'restore');
      }),
      lost,
    );
    await closed();
    let visible;
    await assert.rejects(
      protocol.recover(pool, (db) =>
        disconnect(t, db, pool, true, 'restore', async () => {
          visible = await read();
          assert.equal(visible.generation_id, final.generation_id);
          await denied(pool, initial);
        }),
      ),
      lost,
    );
    assert.equal(await protocol.recover(pool), 'duplicate');
    assert.deepEqual(await read(), visible);
    assert.deepEqual(await current(pool), [final]);
    // Open the private client trace only after reconstructing the member,
    // grants and public response from B alone.
    const { remote, observations, old, approvalA, approvalB, c1, c2 } = JSON.parse(
      readFileSync(process.env.P08_OBSERVATIONS, 'utf8'),
    );
    assert.equal(info.system_identifier, remote.system_identifier);
    assert.notEqual(info.started, remote.started);
    assert.deepEqual(visible, observations.at(-1));
    assert.deepEqual(visible, publicRow(c2));
    await t.test('ignoring generation allows an old grant, demotion and deletion', async (t) => {
      const next = old.filter((m) => m.payload.version === final.version + 1);
      assert.deepEqual(
        next.map((m) => m.payload.role),
        ['member', null],
      );
      await control(pool, initial, ...next);
      t.diagnostic('control old writes=1, stale demotions=1, stale deletions=1');
    });
    const host = await generationSender(t, memberId, final);
    await t.test(
      'old Actions grants and delayed Inbox events stay isolated after restore',
      async (t) => {
        await host.assertRevoked(approvalA);
        await host.assertRevoked(approvalB);
        await rejectPast(t, source, read, old, c2);
        assert.equal(await protocol.recover(pool), 'duplicate');
      },
    );
    const base = { archive: point.archive, manifest: point.target.base };
    async function publish() {
      const snapshot = await protocol.snapshot(pool, base);
      await protocol.replicate(snapshot);
      await protocol.decide(snapshot.target);
      assert.equal(await protocol.expose(pool), 'published');
    }
    await t.test('recovered host can retire the member and issue a fourth lifetime', async (t) => {
      const c3 = await host.change('member');
      assert.equal(await deliver(source, c3), 'applied');
      await denied(pool, binding(c2));
      await publish();
      assert.deepEqual(await read(), publicRow(c3));
      const approvalC = await host.approve('admin');
      const c4 = await host.retire();
      assert.equal(await deliver(source, c4), 'applied');
      await publish();
      assert.equal(await read(), null);
      const d1 = await host.create();
      await host.assertRevoked(approvalC);
      const starts = [...old, c1].filter((m) => m.payload.version === 1);
      assert.equal(starts.length, 3);
      for (const issued of starts) {
        const { generationId, grantId } = issued.payload;
        assert.equal(
          await deliver(source, retry(d1, { generationId })),
          generationId === c1.payload.generationId ? 'binding' : 'reused',
        );
        assert.equal(await deliver(source, retry(d1, { grantId })), 'reused');
      }
      assert.equal(await deliver(source, d1), 'applied');
      await publish();
      assert.deepEqual(await read(), publicRow(d1));
      const d2 = await host.change('admin');
      assert.equal(await deliver(source, d2), 'applied');
      await publish();
      await rejectPast(t, source, read, [...old, c1, c2, c3, c4], d2);
      const { rows } = await pool.query('SELECT DISTINCT generation_id FROM authorized_writes');
      assert.deepEqual(
        new Set(rows.map((r) => r.generation_id)),
        new Set([c2.payload.generationId, d2.payload.generationId]),
      );
      t.diagnostic('restored generations=3, next generation=4, old successful writes=0');
    });
  });
});

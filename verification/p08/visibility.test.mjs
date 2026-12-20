import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkpoints } from './frozen/checkpoints.mjs';
import { offline, setupArchive } from './archive-fixture.mjs';
import { disconnect } from './catchup-faults.mjs';
import { initialize, onArchive, snapshot } from './durable-archive.mjs';
import { capture } from './journal.mjs';
import { receiptReceiver } from './receipt-fixture.mjs';
import { checkpoint } from './restore.mjs';
import { archiveCompleted, confirm, installVisibility, stream } from './visibility.mjs';
import { withReader } from './visibility-reader.mjs';
import { enqueue, processWave } from './visibility-workers.mjs';

const observe = checkpoints('visibility');

const lost = /Connection terminated unexpectedly/;
const offlineError = { code: '55000' };

test('P08-14 public reads during concurrent processing and archive faults', async (t) => {
  const remote = await setupArchive(t);
  const source = await receiptReceiver(t);
  const { pool } = source;
  const base = await checkpoint(pool);
  await capture(pool);
  await initialize(stream, base);
  await installVisibility(pool);
  const messages = await enqueue(t, source, 64);
  const ids = messages.map((m) => m.payload.actionId);
  const observations = [];
  const liveReads = [];
  const wave = (fn) => processWave(t, source, 8, fn);
  const release = (options) => confirm(pool, base.manifest, options);
  const replicate = (commit) => archiveCompleted(pool, base.manifest, commit);

  await withReader(pool, async (get) => {
    async function probe(label, local, visible) {
      const { rows: states } = await pool.query('SELECT action_id,state FROM publication');
      const { rows: journal } = await pool.query('SELECT seq,event FROM changes ORDER BY seq');
      assert.equal(journal.length, local);
      const expected = new Map(ids.map((id) => [id, 'PENDING']));
      for (const { seq, event } of journal) {
        expected.set(event.history.action_id, seq <= visible ? 'CONFIRMED' : 'PREPARED');
      }
      assert.deepEqual(new Map(states.map((r) => [r.action_id, r.state])), expected);
      const list = await get('/history');
      const count = await get('/count');
      assert.equal(count, visible);
      assert.equal(list.length, visible);
      const byId = new Map(list.map((row) => [row.action_id, row]));
      assert.equal(byId.size, visible);
      const details = [];
      for (const { scope, payload } of messages) {
        const id = payload.actionId;
        const detail = await get('/history/' + id);
        if (expected.get(id) === 'CONFIRMED') {
          assert.deepEqual(detail, {
            tenant_id: scope.id,
            action_id: id,
            member_id: payload.memberId,
            role: payload.role,
            state: 'CONFIRMED',
          });
          assert.deepEqual(byId.get(id), detail);
          details.push(detail);
        } else {
          assert.ok(!byId.has(id));
          assert.equal(detail, null);
        }
      }
      assert.equal(await get('/history/absent'), null);
      observe(label, {
        local: journal.length,
        prepared: states.filter((r) => r.state === 'PREPARED').length,
        confirmed: states.filter((r) => r.state === 'CONFIRMED').length,
        public: count,
      });
      observations.push({ label, count, list, details });
      t.diagnostic(
        `${label} PENDING=${64 - local} PREPARED=${local - visible} CONFIRMED=${visible} public=${count}`,
      );
    }

    await t.test(
      'pending and locally committed effects stay private throughout an outage',
      async () => {
        await probe('queued', 0, 0);
        await offline(async () => {
          await wave(() => probe('first claims', 0, 0));
          await assert.rejects(replicate(), offlineError);
          await probe('wave committed during outage', 8, 0);
        });
        let revert;
        await wave(async () => {
          await offline(async () => {
            await assert.rejects(replicate(), offlineError);
            await assert.rejects(release(), offlineError);
            await probe('archive offline', 8, 0);
          });
          // Eight other workers still have active transactions. A snapshot
          // including their pending Inbox claims could never be replayed.
          await assert.rejects(snapshot(pool, base.manifest), /Incomplete receiver transaction/);
          await replicate();
          // An out-of-band edit must block the entire publication transaction.
          const {
            rows: [first],
          } = await pool.query(
            'SELECT action_id,role FROM member_history ORDER BY action_id LIMIT 1',
          );
          const edit = async (role) => {
            const result = await pool.query(
              'UPDATE member_history SET role=$1 WHERE action_id=$2',
              [role, first.action_id],
            );
            assert.equal(result.rowCount, 1);
          };
          assert.equal(first.role, 'admin');
          await edit('member');
          await assert.rejects(release(), /Publication differs from the archive/);
          await probe('mismatched prepared row', 8, 0);
          await edit(first.role);
          assert.equal(
            await release({
              commit: async (db) => {
                const {
                  rows: [{ n }],
                } = await db.query('SELECT count(*)::int AS n FROM visible_history');
                assert.equal(n, 8);
                await probe('local publication uncommitted', 8, 0);
                await db.query('COMMIT');
              },
            }),
            8,
          );
          await probe('first confirmed prefix', 8, 8);
          await edit('member');
          await probe('unarchived raw edit', 8, 8);
          revert = () => edit(first.role);
        });
        await assert.rejects(replicate(), /Unjournaled receiver change/);
        assert.equal(await release(), 0);
        await probe('second wave prepared', 16, 8);
        await revert();
      },
    );

    await t.test(
      'an interrupted and delayed remote commit cannot expose a newer local wave',
      async (t) => {
        await assert.rejects(
          replicate((db) => onArchive((observer) => disconnect(t, db, observer, false, 'archive'))),
          lost,
        );
        assert.equal(await release(), 0);
        await probe('archive aborted', 16, 8);
        await replicate(async (db) => {
          await wave(() => probe('remote write in progress', 16, 8));
          assert.equal(await release(), 0);
          await probe('newer local rows while B is uncommitted', 24, 8);
          await db.query('COMMIT');
        });
        assert.equal(await release(), 8);
        await probe('only the committed prefix', 24, 16);
      },
    );

    await t.test('remote reply lost and local publication aborted, then reconciled', async (t) => {
      await wave(async () => {
        await assert.rejects(
          replicate((db) =>
            onArchive((observer) =>
              disconnect(t, db, observer, true, 'archive', () =>
                probe('remote reply lost', 24, 16),
              ),
            ),
          ),
          lost,
        );
        await assert.rejects(
          release({ commit: (db) => disconnect(t, db, pool, false, 'publication') }),
          lost,
        );
        await probe('local publication aborted', 24, 16);
        assert.equal(await release(), 8);
        assert.equal(await release(), 0);
        await probe('fresh archive read', 24, 24);
      });
    });

    await t.test('a late publisher cannot undo a larger confirmed prefix', async (t) => {
      await replicate();
      const late = await release({
        afterRead: async (end) => {
          assert.equal(end, 32);
          await wave(() => probe('older publisher delayed', 32, 24));
          await replicate();
          await assert.rejects(
            release({
              commit: (db) =>
                disconnect(t, db, pool, true, 'publication', () =>
                  probe('local commit reply lost', 40, 40),
                ),
            }),
            lost,
          );
        },
      });
      assert.equal(late, 0);
      assert.equal(await release(), 0);
      await probe('older publisher returned', 40, 40);
    });

    await t.test(
      'lose the source with a durable but unconfirmed wave and a local-only wave',
      async (t) => {
        await wave(() => probe('sixth wave active', 40, 40));
        await assert.rejects(
          replicate((db) =>
            onArchive((observer) =>
              disconnect(t, db, observer, true, 'archive', () =>
                probe('final remote reply lost', 48, 40),
              ),
            ),
          ),
          lost,
        );
        await offline(async () => {
          // Sample the actual HTTP response continuously through the last
          // eight transactions, including the interval between commits.
          const expected = observations.at(-1).list;
          let active = true;
          async function monitor() {
            while (active) liveReads.push(await get('/history'));
          }
          const writers = wave(async () => {
            await assert.rejects(release(), offlineError);
          }).finally(() => {
            active = false;
          });
          await Promise.all([writers, monitor()]);
          assert.ok(liveReads.length > 0);
          for (const rows of liveReads) assert.deepEqual(rows, expected);
          await assert.rejects(replicate(), offlineError);
          await assert.rejects(release(), offlineError);
          await probe('last public read', 56, 40);
        });
      },
    );

    // A deliberately unsafe control using the owner's connection. Never
    // grant this access to the reader role.
    const { rows: raw } = await pool.query(
      'SELECT tenant_id,action_id,member_id,role FROM member_history',
    );
    assert.equal(raw.length, 56);
    observe('raw control during outage', {
      raw: raw.length,
      sampled: liveReads.length > 0,
      stable: liveReads.every((rows) => rows.length === observations.at(-1).count),
    });
    writeFileSync(
      process.env.P08_OBSERVATIONS,
      JSON.stringify({ remote, observations, liveReads, raw }),
      {
        flag: 'wx',
        mode: 0o600,
      },
    );
  });
});

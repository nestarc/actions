import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkpoints } from './frozen/checkpoints.mjs';
import { offline, setupArchive } from './archive-fixture.mjs';
import { disconnect } from './catchup-faults.mjs';
import { receiver } from './delivery.mjs';
import { onArchive } from './durable-archive.mjs';
import {
  checkpoint,
  decide,
  expose,
  readArchive,
  replicate,
  snapshot,
} from './revision-archive.mjs';
import { deliver, race } from './revision-inbox.mjs';
import { ids, withMembers } from './revision-reader.mjs';
import { revisionSender } from './revision-sender.mjs';
import { current, installState } from './revision-state.mjs';

const observe = checkpoints('revision');

const lost = /Connection terminated unexpectedly/;
const offlineError = { code: '55000' };
const replay = (message, patch = {}) => ({
  ...message,
  messageId: randomUUID(),
  payload: { ...message.payload, ...patch },
});

test('P08-15 publish successive member revisions and terminal deletions', async (t) => {
  const remote = await setupArchive(t);
  const source = await receiver(t);
  const { pool } = source;
  await installState(pool);
  const emit = await revisionSender(t, ids);
  const messages = new Map();
  const observations = [];
  async function next(id, role) {
    const message = await emit(id, role);
    messages.set(id + '/' + message.payload.version, message);
    return message;
  }
  const at = (id, n) => messages.get(id + '/' + n);
  const apply = async (message) => assert.equal(await deliver(source, message), 'applied');
  for (const id of ids) await apply(await next(id, 'admin'));
  const base = await checkpoint(pool);
  const copy = () => snapshot(pool, base);
  const initial = await copy();
  assert.equal(initial.target.end, 0);
  await decide(initial.target);
  const cut = (label, committed, probe) => (db) =>
    onArchive((observer) => disconnect(t, db, observer, committed, label, probe));

  await withMembers(pool, async (read) => {
    // Independently derive the expected rows from the producer's messages.
    // A published deletion is checked both as a private head and a public 404.
    async function probe(label, version, overrides = {}) {
      const heads = ids.map((id) => {
        const { scope, payload } = at(id, overrides[id] ?? version);
        return {
          tenant_id: scope.id,
          member_id: id,
          version: payload.version,
          action_id: payload.actionId,
          role: payload.role,
        };
      });
      const list = await read();
      assert.deepEqual(
        list,
        heads.filter((r) => r.role !== null).map((r) => ({ ...r, state: 'CONFIRMED' })),
        label,
      );
      const published = await current(pool, true);
      assert.deepEqual(published, heads, label);
      observe(label, {
        public: list.length,
        versions: published.map((r) => r.version),
        deleted: published.filter((r) => r.role === null).map((r) => r.member_id),
      });
      observations.push({ label, list });
      t.diagnostic(
        `${label} visible=${list.length} versions=${heads.map((r) => r.version + (r.role === null ? 'D' : '')).join(',')}`,
      );
    }
    await t.test(
      'a delayed or uncommitted update cannot replace the confirmed baseline',
      async () => {
        assert.deepEqual(await read(), []);
        assert.equal(await expose(pool), 'published');
        await probe('baseline', 1);
        for (const id of ids) await apply(await next(id, 'member'));
        const second = await copy();
        await offline(async () => {
          await assert.rejects(replicate(second), offlineError);
          await assert.rejects(expose(pool), offlineError);
          await probe('B offline', 1);
        });
        await assert.rejects(replicate(second, cut('archive', false)), lost);
        await probe('archive aborted', 1);
        await replicate(second);
        await assert.rejects(decide(second.target, cut('decision', false)), lost);
        assert.equal(await expose(pool), 'duplicate');
        await probe('decision aborted', 1);
        await decide(second.target);
        await assert.rejects(
          expose(pool, { finish: (db) => disconnect(t, db, pool, false, 'publication') }),
          lost,
        );
        await probe('local publish aborted', 1);
        assert.equal(await expose(pool), 'published');
        await probe('version two', 2);
      },
    );

    await t.test('role returns to its initial value without losing revision identity', async () => {
      for (const id of ids) await apply(await next(id, 'admin'));
      const third = await copy();
      await replicate(third);
      await assert.rejects(
        decide(
          third.target,
          cut('decision', true, () => probe('decision reply lost', 2)),
        ),
        lost,
      );
      assert.equal(await expose(pool), 'published');
      await probe('version three', 3);
      assert.equal(await deliver(source, replay(at('keep', 2))), 'stale');
      assert.equal(await deliver(source, replay(at('keep', 2), { role: null })), 'stale');
      assert.equal(await deliver(source, replay(at('keep', 3))), 'duplicate');
      assert.equal(await deliver(source, replay(at('keep', 3), { role: 'member' })), 'conflict');
      assert.equal(
        await deliver(source, replay(at('keep', 3), { actionId: randomUUID() })),
        'conflict',
      );
      assert.deepEqual(await copy(), third);
      await probe('replays rejected', 3);
    });

    const final = { keep: 4, raced: 5, retire: 4 };
    await t.test(
      'update and deletion take the same row lock, late publications cannot rewind',
      async (t) => {
        const old = await copy();
        const result = await expose(pool, {
          afterRead: async (end) => {
            assert.equal(end, 14);
            const update = await next('raced', 'member');
            const deletion = await next('raced', null);
            // A copy arrives before its predecessor. The original delivery
            // will retry that business revision while v4 holds the row lock.
            assert.equal(await deliver(source, replay(deletion)), 'gap');
            assert.deepEqual(await copy(), old);
            await offline(async () => {
              assert.deepEqual(
                await race(t, source, update, deletion, async () => {
                  await assert.rejects(expose(pool), offlineError);
                  await probe('update holds lock during outage', 3);
                }),
                ['applied', 'applied'],
              );
              await assert.rejects(replicate(await copy()), offlineError);
            });
            const other = await next('retire', null);
            assert.deepEqual(
              await race(t, source, other, replay(at('retire', 2)), async () => {
                const partial = await copy();
                assert.equal(partial.target.end, 16);
                await assert.rejects(
                  replicate(partial, cut('archive during deletion', false)),
                  lost,
                );
                await probe('deletion holds lock during disconnect', 3);
              }),
              ['applied', 'stale'],
            );
            await apply(await next('keep', 'member'));
            const point = await copy();
            assert.equal(point.target.end, 18);
            await replicate(point);
            await probe('private deletions', 3);
            await decide(point.target);
            await assert.rejects(
              expose(pool, {
                finish: (db) =>
                  disconnect(t, db, pool, true, 'publication', () =>
                    probe('local reply lost', 3, final),
                  ),
              }),
              lost,
            );
            await assert.rejects(replicate(old), /Stale recovery point/);
            await assert.rejects(decide(old.target), /Superseded decision/);
          },
        });
        assert.equal(result, 'stale');
        observe('delayed publication result', result);
        assert.equal(await expose(pool), 'duplicate');
        await probe('late publisher', 3, final);
      },
    );

    await t.test('a prepared edit and deletion on B remain private at source loss', async () => {
      await apply(await next('held-edit', 'member'));
      await apply(await next('held-delete', null));
      const held = await copy();
      await assert.rejects(
        replicate(
          held,
          cut('archive', true, () => probe('archive reply lost', 3, final)),
        ),
        lost,
      );
      const point = await readArchive();
      assert.equal(point.target.end, 20);
      assert.equal(point.decision.end, 18);
      t.diagnostic(`archived=${point.target.end} confirmed=${point.decision.end}`);
      assert.equal(await expose(pool), 'duplicate');
      await probe('archived without decision', 3, final);
      await offline(async () => {
        await apply(await next('local-edit', 'member'));
        await apply(await next('local-delete', null));
        const local = await copy();
        assert.equal(local.target.end, 22);
        observe('prefix ends at source loss', {
          local: local.target.end,
          archived: point.target.end,
          decided: point.decision.end,
        });
        t.diagnostic(`local=${local.target.end} base=${ids.length} revisions=${messages.size}`);
        await assert.rejects(replicate(local), offlineError);
        await probe('last read', 3, final);
      });
    });
  });
  assert.equal(messages.size, 29);
  writeFileSync(process.env.P08_OBSERVATIONS, JSON.stringify({ remote, observations }), {
    flag: 'wx',
    mode: 0o600,
  });
});

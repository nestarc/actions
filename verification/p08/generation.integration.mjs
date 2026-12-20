import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkpoints } from './frozen/checkpoints.mjs';
import { offline, setupArchive } from './archive-fixture.mjs';
import { disconnect } from './catchup-faults.mjs';
import { receiver } from './delivery.mjs';
import { onArchive } from './durable-archive.mjs';
import { backup, protocol } from './generation-archive.mjs';
import {
  allowed,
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
import { deliver, race } from './revision-inbox.mjs';

const observe = checkpoints('generation');

const lost = /Connection terminated unexpectedly/;

test('P08-16 reuse one business ID across independent generations', async (t) => {
  const remote = await setupArchive(t);
  const source = await receiver(t);
  const { pool } = source;
  await installGenerations(pool);
  const sender = await generationSender(t, memberId);
  async function apply(message, options) {
    assert.equal(await deliver(source, message, options), 'applied');
    return message;
  }
  const a1 = await apply(await sender.create(), { baseline: true });
  const approvalA = await sender.approve('admin');
  const a2 = await apply(await sender.change('admin'), { baseline: true });
  const base = await backup(pool);
  const copy = () => protocol.snapshot(pool, base);
  async function publish() {
    const point = await copy();
    await protocol.replicate(point);
    await protocol.decide(point.target);
    assert.equal(await protocol.expose(pool), 'published');
  }
  const observations = [];
  const lifetimes = new Set();
  await withMember(pool, async (read) => {
    async function check(label, message) {
      const row = await read();
      assert.deepEqual(row, publicRow(message));
      if (row) lifetimes.add(row.generation_id);
      observe(
        label,
        row && {
          lifetime: [...lifetimes].indexOf(row.generation_id) + 1,
          version: row.version,
          role: row.role,
        },
      );
      observations.push(row);
    }
    await publish();
    await check('A published', a2);
    await allowed(pool, binding(a2));
    const oldPoint = await copy();
    const a3 = await apply(await sender.change('member'));
    const a4 = await apply(await sender.change('admin'));
    const a5 = await sender.retire();
    const b1 = await sender.create();
    const approvalB = await sender.approve('admin');
    const a = [a1, a2, a3, a4, a5];
    await t.test(
      'recreation waits for retirement and does not inherit the admin role',
      async (t) => {
        await sender.assertRevoked(approvalA);
        assert.equal(await deliver(source, retry(b1)), 'generation');
        await offline(async () => {
          assert.deepEqual(
            await race(t, source, a5, b1, async () => {
              await assert.rejects(protocol.expose(pool), { code: '55000' });
              await check('A retirement pending', a2);
            }),
            ['applied', 'applied'],
          );
          await denied(pool, binding(a2));
          await denied(pool, binding(b1));
          await assert.rejects(protocol.replicate(await copy()), { code: '55000' });
        });
        await publish();
        await check('B issued', b1);
        await denied(pool, binding(b1));
        assert.equal(await deliver(source, retry(a2)), 'generation');
        await check('A retry rejected', b1);
      },
    );

    const b2 = await apply(await sender.change('admin'));
    await publish();
    await check('B promoted', b2);
    await allowed(pool, binding(b2));
    await denied(pool, binding(a2));
    const b3 = await sender.retire();
    const c1 = await sender.create();
    const old = [...a, b1, b2, b3];
    let c2;
    await t.test(
      'prior grants, delayed updates and late publishers cannot cross a second reset',
      async (t) => {
        const late = await protocol.expose(pool, {
          afterRead: async () => {
            await apply(b3);
            await publish();
            await check('B retired', b3);
            await denied(pool, binding(b2));
            await sender.assertRevoked(approvalA);
            await sender.assertRevoked(approvalB);
            assert.equal(
              await deliver(source, retry(c1, { generationId: a1.payload.generationId })),
              'reused',
            );
            assert.equal(
              await deliver(source, retry(c1, { grantId: a1.payload.grantId })),
              'reused',
            );
            assert.equal(
              await deliver(source, retry(c1, { previousGenerationId: a1.payload.generationId })),
              'generation',
            );
            assert.deepEqual(
              await race(t, source, c1, retry(a2), () => check('C issuance pending', b3)),
              ['applied', 'generation'],
            );
            await publish();
            await check('C issued', c1);
            await denied(pool, binding(c1));
            c2 = await apply(await sender.change('admin'));
            await denied(pool, binding(c1));
            const point = await copy();
            await protocol.replicate(point);
            await assert.rejects(
              protocol.decide(point.target, (db) =>
                onArchive((observer) =>
                  disconnect(t, db, observer, true, 'decision', () =>
                    check('C decision reply lost', c1),
                  ),
                ),
              ),
              lost,
            );
            assert.equal(await protocol.expose(pool), 'published');
            await check('C promoted', c2);
          },
        });
        assert.equal(late, 'stale');
        await assert.rejects(protocol.replicate(oldPoint), /Stale recovery point/);
        await assert.rejects(protocol.decide(oldPoint.target), /Superseded decision/);
        await check('late B publication', c2);
      },
    );

    await t.test('generation must match even for a valid next revision', async (t) => {
      assert.equal(new Set([a2, b2, c2].map((m) => m.payload.generationId)).size, 3);
      assert.equal(new Set([a2, b2, c2].map((m) => m.payload.grantId)).size, 3);
      assert.equal(a3.payload.version, c2.payload.version + 1);
      assert.equal(b3.payload.version, c2.payload.version + 1);
      const point = await copy();
      await rejectPast(t, source, read, old, c2);
      const unbound = retry(c2, { version: 3, role: null });
      delete unbound.payload.generationId;
      assert.equal(await deliver(source, unbound), 'invalid');
      assert.equal(
        await deliver(source, retry(c2, { generationId: randomUUID(), version: 3, role: null })),
        'generation',
      );
      assert.deepEqual(await copy(), point);
      assert.equal(point.target.end, 8);
      observe('post-backup events', point.target.end);
      await check('C after old messages', c2);
      t.diagnostic(
        'same member ID, three distinct generations, final v2 admin, post-backup events=8',
      );
    });
    writeFileSync(
      process.env.P08_OBSERVATIONS,
      JSON.stringify({ remote, observations, old, approvalA, approvalB, c1, c2 }),
      { flag: 'wx', mode: 0o600 },
    );
  });
});

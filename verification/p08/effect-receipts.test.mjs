import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { deliver, redeliver } from './delivery-http.mjs';
import { route, sender } from './delivery.mjs';
import { race } from './effect-workers.mjs';
import { historyEffect } from './effects.mjs';
import { fingerprint, receiptWriter } from './effect-receipts.mjs';
import { checkFirst, eraseOriginals, evidence, receiptReceiver } from './receipt-fixture.mjs';
import { checkpoints } from './frozen/checkpoints.mjs';

const observe = checkpoints('effect-receipts');

async function cleaned(t, mode = 'ack') {
  const outbox = await sender(t);
  const inbox = await receiptReceiver(t);
  const first = await deliver(outbox, inbox, mode);
  assert.equal(first.writes, 1);
  if (mode === 'drop') await outbox.check('PENDING', 1, first.error);
  else await outbox.check('SENT', 0);
  const before = await checkFirst(inbox, first.message, first.receipt.id);
  const kept = await eraseOriginals(inbox, before);
  return { outbox, inbox, first, kept };
}

async function unchanged(op, inbox, kept, result, code) {
  assert.equal(result.receipt.kind, 'accepted');
  assert.equal(result.receipt.status, 'PENDING');
  assert.equal(result.claims, 1);
  assert.equal(result.writes, 0);
  const { rows } = await inbox.pool.query(
    `SELECT status, attempt_count, last_error_code,
            payload IS NOT NULL AND NOT payload_purged AS has_payload
       FROM public.nestarc_inbox WHERE id=$1`,
    [result.receipt.id],
  );
  assert.equal(inbox.rejections.get(result.receipt.id), code);
  assert.deepEqual(rows, [
    {
      status: code ? 'DEAD' : 'COMPLETED',
      has_payload: true,
      attempt_count: 1,
      last_error_code: code ? 'PERMANENT_ERROR' : null,
    },
  ]);
  const after = await evidence(inbox.pool);
  assert.deepEqual(after, { ...kept, inbox: 1 });
  observe(op, {
    status: rows[0].status,
    code: inbox.rejections.get(result.receipt.id) ?? null,
    writes: result.writes,
    receipts: after.receipts.length,
    applied: after.applied,
  });
  return after;
}

for (const newId of [false, true]) {
  const transport = newId ? 'new ID' : 'same ID';
  test(`lost response and erased originals, retry with ${transport}`, async (t) => {
    const { outbox, inbox, first, kept } = await cleaned(t, 'drop');
    const retry = await deliver(outbox, inbox, newId ? 'new-id' : 'ack');
    assert.notEqual(retry.receipt.id, first.receipt.id);
    assert.equal(retry.message.messageId !== first.message.messageId, newId);
    await unchanged(transport + '/retry', inbox, kept, retry);
    await outbox.replay();
    await outbox.check('SENT', 1, first.error);
    t.diagnostic(`retry newId=${newId}, fresh Inbox COMPLETED, writer=${kept.writer}, applied=1`);
  });

  for (const [field, value] of [
    ['role', 'member'],
    ['memberId', 'another-member'],
  ]) {
    test(`changed ${field} with ${transport} after erasure`, async (t) => {
      const { outbox, inbox, first, kept } = await cleaned(t);
      const changed = structuredClone(first.message);
      if (newId) changed.messageId = randomUUID();
      changed.payload[field] = value;
      const rejected = await inbox.receive(changed, false);
      const scenario = transport + '/' + field;
      const after = await unchanged(scenario + '/reject', inbox, kept, rejected, 'EFFECT_CONFLICT');
      // Remove even the DEAD delivery. The valid original must still match.
      await eraseOriginals(inbox, after);
      await unchanged(scenario + '/original', inbox, kept, await redeliver(inbox, first.message));
      await outbox.check('SENT', 0);
      t.diagnostic(
        `changed=${field}, newId=${newId}, EFFECT_CONFLICT, original=COMPLETED, applied=1`,
      );
    });
  }
}

test('fixed fingerprint encoding and repeated archive delivery with reordered fields', async (t) => {
  // Independently computed over the UTF-8 tuple documented in effect-receipts.md.
  assert.equal(
    fingerprint(
      ['tenant-a', '00000000-0000-4000-8000-000000000001', historyEffect],
      'member-1',
      'admin',
    ),
    'bcaff1c40ac00ab4635dbfc2682ba0df94dfa738d395ffd09b0c00a19853b537',
  );
  const { inbox, outbox, first, kept } = await cleaned(t);
  const { actionId, role, memberId } = first.message.payload;
  let copy = 0;
  for (const messageId of [randomUUID(), first.message.messageId, randomUUID()]) {
    const message = { ...first.message, messageId, payload: { role, memberId, actionId } };
    const after = await unchanged(
      'reordered/' + ++copy,
      inbox,
      kept,
      await redeliver(inbox, message),
    );
    await eraseOriginals(inbox, after);
  }
  for (const change of [{ extra: true }, { actionId: ' ' }]) {
    const invalid = { ...first.message, payload: { ...first.message.payload, ...change } };
    const after = await unchanged(
      'invalid/' + Object.keys(change)[0],
      inbox,
      kept,
      await inbox.receive(invalid, false),
      'INVALID_EFFECT',
    );
    await eraseOriginals(inbox, after);
  }
  await outbox.check('SENT', 0);
});

for (const changed of [false, true]) {
  test(`control: deleting the effect receipt admits ${changed ? 'changed' : 'identical'} content`, async (t) => {
    const { inbox, outbox, first, kept } = await cleaned(t);
    const removed = await inbox.pool.query('DELETE FROM effect_receipts RETURNING action_id');
    assert.deepEqual(removed.rows, [{ action_id: first.message.payload.actionId }]);
    assert.deepEqual(await evidence(inbox.pool), { ...kept, receipts: [] });
    const message = structuredClone(first.message);
    if (changed) message.payload.role = 'member';
    const retry = await redeliver(inbox, message);
    assert.equal(retry.writes, 1);
    const next = await checkFirst(inbox, message, retry.receipt.id, 2);
    assert.notEqual(next.writer, kept.writer);
    assert.equal(next.receipts[0].fingerprint.equals(kept.receipts[0].fingerprint), !changed);
    observe('delete/' + (changed ? 'changed' : 'same'), {
      sameFingerprint: next.receipts[0].fingerprint.equals(kept.receipts[0].fingerprint),
      writes: retry.writes,
      applied: next.applied,
    });
    await outbox.check('SENT', 0);
    t.diagnostic(`receipt deleted, changed=${changed}, applied=2`);
  });
}

for (const beforeHistory of [true, false]) {
  test(`rollback ${beforeHistory ? 'before' : 'after'} history insert leaves no receipt`, async (t) => {
    const outbox = await sender(t);
    const inbox = await receiptReceiver(t);
    if (beforeHistory) {
      // The sequence survives rollback and proves the receipt was staged before the fault.
      await inbox.pool.query(`
        CREATE SEQUENCE staged;
        CREATE FUNCTION stop_history() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF EXISTS (SELECT 1 FROM effect_receipts WHERE action_id=NEW.action_id) THEN
            PERFORM nextval('staged');
          END IF;
          RAISE EXCEPTION 'injected history failure';
        END $$;
        CREATE TRIGGER stop_history BEFORE INSERT ON member_history
          FOR EACH ROW EXECUTE FUNCTION stop_history()`);
    }
    const before = await evidence(inbox.pool);
    const failed = await deliver(outbox, inbox, 'rollback');
    assert.equal(failed.writes, beforeHistory ? 0 : 1);
    assert.equal(failed.rows[0].status, 'RETRYABLE');
    await outbox.check('PENDING', 1, failed.error);
    const after = await evidence(inbox.pool);
    assert.deepEqual(after, { ...before, inbox: 1 });
    const scenario = beforeHistory ? 'before-history' : 'after-history';
    observe(scenario + '/rollback', {
      status: failed.rows[0].status,
      writes: failed.writes,
      receipts: after.receipts.length,
      applied: after.applied,
    });
    if (beforeHistory) {
      assert.equal(
        (await inbox.pool.query('SELECT is_called FROM staged')).rows[0].is_called,
        true,
      );
      await inbox.pool.query('DROP TRIGGER stop_history ON member_history');
    }
    const retry = await deliver(outbox, inbox, 'ack');
    assert.equal(retry.receipt.id, failed.receipt.id);
    assert.equal(retry.rows[0].attempt_count, 2);
    const state = await checkFirst(inbox, retry.message, retry.receipt.id);
    const kept = await eraseOriginals(inbox, state);
    observe(scenario + '/retry', { attempts: retry.rows[0].attempt_count, applied: state.applied });
    await unchanged(scenario + '/replay', inbox, kept, await redeliver(inbox, retry.message));
    await outbox.check('SENT', 1, failed.error);
  });
}

test('changing each business key component independently permits a new effect', async (t) => {
  const { inbox, first, kept } = await cleaned(t);
  const { scope, payload } = first.message;
  const keys = [
    [scope.id, payload.actionId, historyEffect],
    ['tenant-b', payload.actionId, historyEffect],
    [scope.id, randomUUID(), historyEffect],
    [scope.id, payload.actionId, 'member.role.audit'],
  ];
  let state = kept;
  for (const [tenant, actionId, type] of keys.slice(1)) {
    // The receiver selects the handler. A message cannot choose its own effect type.
    const write = receiptWriter(type);
    const component =
      tenant !== scope.id ? 'tenant' : actionId !== payload.actionId ? 'action' : 'type';
    await inbox.withInbox({ handlers: [{ ...route, handle: write }] }, async (worker) => {
      for (const expected of [1, 0]) {
        const receipt = await worker.accept({
          ...first.message,
          scope: { ...scope, id: tenant },
          messageId: randomUUID(),
          payload: { ...payload, actionId },
        });
        assert.equal(receipt.kind, 'accepted');
        assert.equal(await worker.runOnce(), 1);
        assert.equal((await worker.admin.forTenant(tenant).get(receipt.id)).status, 'COMPLETED');
        const current = await evidence(inbox.pool);
        assert.equal(current.applied, state.applied + expected);
        assert.equal(current.history, expected);
        assert.equal(current.receipts.length, current.applied);
        observe(component + (expected ? '/first' : '/repeat'), {
          history: current.history,
          applied: current.applied,
          receipts: current.receipts.length,
        });
        if (!expected) assert.deepEqual(current, { ...state, inbox: 1 });
        state = await eraseOriginals(inbox, current);
      }
    });
  }
  assert.deepEqual(
    new Set(state.receipts.map((r) => [r.tenant_id, r.action_id, r.effect_type])),
    new Set(keys),
  );
});

for (const rollback of [false, true]) {
  test(`eight workers contend for a new receipt, first writer ${rollback ? 'rolls back' : 'commits'}`, async (t) => {
    const result = await race(t, 8, rollback, {
      create: receiptReceiver,
      write: receiptWriter(historyEffect),
      keyTable: 'effect_receipts',
      nextTable: 'member_history',
      async checkPending(pool) {
        const state = await evidence(pool);
        assert.equal(state.receipts.length, 0);
        assert.equal(state.history, 0);
        assert.equal(state.applied, 0);
      },
      async checkWinner(inbox, message, id, count) {
        return (await checkFirst(inbox, message, id, 1, count)).writer;
      },
    });
    observe('race/' + (rollback ? 'rollback' : 'commit'), result);
  });
}

test('eight workers compare matching and conflicting content after erasure', async (t) => {
  const { inbox, first, kept } = await cleaned(t);
  const pending = new Map();
  await inbox.withInbox({ consumers: [route.consumer] }, async (ingress) => {
    for (let i = 0; i < 8; i++) {
      const message = structuredClone(first.message);
      if (i) message.messageId = randomUUID();
      if (i === 4 || i === 5) message.payload.role = 'member';
      if (i >= 6) message.payload.memberId = 'another-member';
      const receipt = await ingress.accept(message);
      assert.equal(receipt.kind, 'accepted');
      pending.set(receipt.id, i < 4 ? 'COMPLETED' : 'DEAD');
    }
  });
  assert.equal(pending.size, 8);
  const clients = new Set();
  const ready = Promise.withResolvers();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ready.resolve();
  }, 5000);
  async function handle(payload, ctx) {
    const [row] = await ctx.tx.$queryRawUnsafe('SELECT pg_backend_pid() AS pid');
    clients.add(row.pid);
    if (clients.size === pending.size) {
      clearTimeout(timer);
      ready.resolve();
    }
    await ready.promise;
    return inbox.write(payload, ctx);
  }
  const results = await Promise.allSettled(
    Array.from(pending, () =>
      inbox.withInbox(
        {
          handlers: [{ ...route, handle }],
          worker: { enabled: false, concurrency: 1 },
        },
        (worker) => worker.runOnce(),
      ),
    ),
  );
  clearTimeout(timer);
  assert.equal(timedOut, false);
  assert.equal(clients.size, pending.size);
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
    assert.equal(result.value, 1);
  }
  const { rows } = await inbox.pool.query(
    'SELECT id, status, attempt_count FROM public.nestarc_inbox',
  );
  assert.equal(rows.length, pending.size);
  for (const row of rows) {
    assert.equal(row.status, pending.get(row.id));
    assert.equal(row.attempt_count, 1);
    assert.equal(
      inbox.rejections.get(row.id),
      row.status === 'DEAD' ? 'EFFECT_CONFLICT' : undefined,
    );
  }
  assert.equal(inbox.rejections.size, 4);
  observe('mixed/race', {
    clients: clients.size,
    completed: rows.filter((row) => row.status === 'COMPLETED').length,
    conflicts: inbox.rejections.size,
  });
  await eraseOriginals(inbox, { ...kept, inbox: 8 });
  await unchanged('mixed/replay', inbox, kept, await redeliver(inbox, first.message));
  t.diagnostic('after cleanup, 8 workers, 4 matching, 4 EFFECT_CONFLICT, applied=1');
});

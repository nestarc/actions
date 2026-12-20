import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { deliver, redeliver } from './delivery-http.mjs';
import { route, sender } from './delivery.mjs';
import { race } from './effect-workers.mjs';
import { checkSingle, effectReceiver, effects, effectWriter, historyEffect } from './effects.mjs';
import { checkpoints } from './frozen/checkpoints.mjs';

const observe = checkpoints('effects');

async function forget(inbox, result) {
  const { rows } = await inbox.pool.query(
    `DELETE FROM public.nestarc_inbox
      WHERE id=$1 AND scope_kind='tenant' AND scope_id=$2 AND status='COMPLETED'
      RETURNING message_id`,
    [result.receipt.id, result.message.scope.id],
  );
  assert.deepEqual(rows, [{ message_id: result.message.messageId }]);
}

function completed(result, writes) {
  assert.equal(result.receipt.kind, 'accepted');
  assert.equal(result.receipt.status, 'PENDING');
  assert.equal(result.claims, 1);
  assert.equal(result.writes, writes);
  const row = result.rows.find((r) => r.id === result.receipt.id);
  assert.equal(row.status, 'COMPLETED');
  assert.equal(row.attempt_count, 1);
  assert.equal(row.writer, writes ? row.xid : null);
}

for (const keyed of [false, true]) {
  for (const [name, remove, rekey] of [
    ['delete receipt, keep message ID', true, false],
    ['keep receipt, change message ID', false, true],
    ['delete receipt and change message ID', true, true],
  ]) {
    test(`${keyed ? 'business key' : 'control'} / ${name}`, async (t) => {
      const outbox = await sender(t);
      const inbox = await effectReceiver(t, keyed);
      const first = await deliver(outbox, inbox, 'drop');
      completed(first, 1);
      await outbox.check('PENDING', 1, first.error);
      const before = await checkSingle(inbox, first.message, first.receipt.id);
      const scenario = (keyed ? 'keyed/' : 'control/') + name;
      observe(scenario + '/drop', { writes: first.writes, applied: before.totals[0].applied });
      if (remove) await forget(inbox, first);
      assert.deepEqual(await effects(inbox.pool), before);

      const retry = await deliver(outbox, inbox, rekey ? 'new-id' : 'ack');
      completed(retry, keyed ? 0 : 1);
      assert.notEqual(retry.receipt.id, first.receipt.id);
      assert.equal(retry.message.messageId !== first.message.messageId, rekey);
      const { rows } = await inbox.pool.query('SELECT id, status FROM public.nestarc_inbox');
      assert.deepEqual(
        new Set(rows.map((r) => r.id)),
        new Set(remove ? [retry.receipt.id] : [first.receipt.id, retry.receipt.id]),
      );
      assert.ok(rows.every((r) => r.status === 'COMPLETED'));
      const after = await effects(inbox.pool);
      if (keyed) {
        assert.deepEqual(after, before);
      } else {
        assert.equal(after.history.length, 2);
        assert.equal(after.totals[0].applied, 2);
        const next = after.history.find((r) => r.inbox_id === retry.receipt.id);
        assert.notEqual(next.writer, before.history[0].writer);
        assert.deepEqual(next, {
          ...before.history[0],
          inbox_id: retry.receipt.id,
          message_id: retry.message.messageId,
          writer: after.totals[0].writer,
        });
      }
      await outbox.replay();
      await outbox.check('SENT', 1, first.error);
      observe(scenario + '/retry', {
        writes: retry.writes,
        newId: retry.message.messageId !== first.message.messageId,
        receipts: rows.length,
        history: after.history.length,
        applied: after.totals[0].applied,
      });
      t.diagnostic(
        `keyed=${keyed}, deleted=${remove}, newId=${rekey}, ` +
          `retry=${retry.receipt.kind}, applied=${after.totals[0].applied}, writers=${after.history.map((r) => r.writer)}`,
      );
    });
  }
}

test('SENT event, repeated receipt deletion and archived messages with changing IDs', async (t) => {
  const outbox = await sender(t);
  const inbox = await effectReceiver(t);
  const original = await deliver(outbox, inbox, 'ack');
  const before = await checkSingle(inbox, original.message, original.receipt.id);
  let previous = original;
  let replay = 0;
  for (const messageId of [
    original.message.messageId,
    randomUUID(),
    randomUUID(),
    original.message.messageId,
  ]) {
    await forget(inbox, previous);
    const message = { ...original.message, messageId };
    const retry = await redeliver(inbox, message);
    completed(retry, 0);
    assert.notEqual(retry.receipt.id, previous.receipt.id);
    const after = await effects(inbox.pool);
    assert.deepEqual(after, before);
    observe('archive/' + ++replay, {
      newId: messageId !== original.message.messageId,
      writes: retry.writes,
      applied: after.totals[0].applied,
    });
    previous = { ...retry, message };
  }
  await outbox.check('SENT', 0);
});

test('limit: removing both the receipt and its business key permits another increment', async (t) => {
  const outbox = await sender(t);
  const inbox = await effectReceiver(t);
  const first = await deliver(outbox, inbox, 'ack');
  const before = await checkSingle(inbox, first.message, first.receipt.id);
  await forget(inbox, first);
  const removed = await inbox.pool.query('DELETE FROM member_history WHERE inbox_id=$1', [
    first.receipt.id,
  ]);
  assert.equal(removed.rowCount, 1);
  assert.deepEqual(await effects(inbox.pool), { history: [], totals: before.totals });
  const retry = await redeliver(inbox, first.message);
  completed(retry, 1);
  const after = await effects(inbox.pool);
  assert.equal(after.history.length, 1);
  assert.equal(after.history[0].inbox_id, retry.receipt.id);
  assert.notEqual(after.history[0].writer, before.history[0].writer);
  assert.equal(after.totals[0].applied, 2);
  assert.equal(after.totals[0].writer, after.history[0].writer);
  observe('delete-both/retry', {
    removed: removed.rowCount,
    writes: retry.writes,
    history: after.history.length,
    applied: after.totals[0].applied,
  });
  await outbox.check('SENT', 0);
  t.diagnostic('business key deleted, history=1, applied=2');
});

test('rollback after both writes frees the business key for a real Outbox retry', async (t) => {
  const outbox = await sender(t);
  const inbox = await effectReceiver(t);
  const failed = await deliver(outbox, inbox, 'rollback');
  assert.equal(failed.writes, 1);
  assert.equal(failed.rows[0].status, 'RETRYABLE');
  const rolledBack = await effects(inbox.pool);
  assert.deepEqual(rolledBack, { history: [], totals: [] });
  observe('rollback/abort', {
    status: failed.rows[0].status,
    staged: failed.writes,
    history: rolledBack.history.length,
  });
  await outbox.check('PENDING', 1, failed.error);

  const recovered = await deliver(outbox, inbox, 'drop');
  assert.equal(recovered.receipt.id, failed.receipt.id);
  assert.equal(recovered.receipt.status, 'RETRYABLE');
  assert.equal(recovered.rows[0].attempt_count, 2);
  assert.equal(recovered.writes, 1);
  const before = await checkSingle(inbox, recovered.message, recovered.receipt.id);
  await outbox.check('PENDING', 2, recovered.error);
  await forget(inbox, recovered);
  const retry = await deliver(outbox, inbox, 'new-id');
  completed(retry, 0);
  observe('rollback/recover', {
    attempts: recovered.rows[0].attempt_count,
    applied: before.totals[0].applied,
    retryWrites: retry.writes,
  });
  assert.deepEqual(await effects(inbox.pool), before);
  await outbox.check('SENT', 2, recovered.error);
});

test('a new receipt with conflicting role or member is rejected after deletion', async (t) => {
  const outbox = await sender(t);
  const inbox = await effectReceiver(t);
  const original = await deliver(outbox, inbox, 'ack');
  const before = await checkSingle(inbox, original.message, original.receipt.id);
  await forget(inbox, original);
  for (const change of [{ role: 'member' }, { memberId: 'another-member' }]) {
    const message = {
      ...original.message,
      messageId: randomUUID(),
      payload: { ...original.message.payload, ...change },
    };
    const rejected = await inbox.receive(message, false);
    assert.equal(rejected.receipt.kind, 'accepted');
    assert.equal(rejected.claims, 1);
    const { rows } = await inbox.pool.query(
      'SELECT status, last_error_code FROM public.nestarc_inbox WHERE id=$1',
      [rejected.receipt.id],
    );
    assert.deepEqual(rows, [{ status: 'DEAD', last_error_code: 'PERMANENT_ERROR' }]);
    observe('conflict/' + Object.keys(change)[0], rows[0]);
    assert.deepEqual(await effects(inbox.pool), before);
  }
  const valid = await redeliver(inbox, original.message);
  completed(valid, 0);
  observe('conflict/valid', { claims: valid.claims, writes: valid.writes });
  assert.deepEqual(await effects(inbox.pool), before);
  await outbox.check('SENT', 0);
});

test('each key component independently admits a distinct effect', async (t) => {
  const outbox = await sender(t);
  const inbox = await effectReceiver(t);
  const { message } = await deliver(outbox, inbox, 'ack');
  const { scope, payload } = message;
  const keys = [
    [scope.id, payload.actionId, historyEffect],
    ['tenant-b', payload.actionId, historyEffect],
    [scope.id, randomUUID(), historyEffect],
    [scope.id, payload.actionId, 'member.role.audit'],
  ];
  // Synthetic routing controls. A separate registered handler chooses the second effect type.
  for (const [tenant, actionId, effectType] of keys.slice(1)) {
    const write = effectWriter(effectType);
    const writes = [];
    await inbox.withInbox(
      {
        handlers: [
          {
            ...route,
            async handle(body, ctx) {
              writes.push(await write(body, ctx));
            },
          },
        ],
      },
      async (worker) => {
        for (let i = 0; i < 2; i++) {
          const accepted = await worker.accept({
            ...message,
            scope: { ...scope, id: tenant },
            payload: { ...payload, actionId },
            messageId: randomUUID(),
          });
          assert.equal(accepted.kind, 'accepted');
          assert.equal(await worker.runOnce(), 1);
          assert.equal((await worker.admin.forTenant(tenant).get(accepted.id)).status, 'COMPLETED');
        }
      },
    );
    assert.deepEqual(writes, [1, 0]);
    observe(
      'distinct/' +
        (tenant !== scope.id ? 'tenant' : actionId !== payload.actionId ? 'action' : 'type'),
      writes,
    );
  }
  const { history, totals } = await effects(inbox.pool);
  observe('distinct/totals', { history: history.length, applied: totals.map((r) => r.applied) });
  assert.equal(history.length, keys.length);
  assert.deepEqual(
    new Set(history.map((r) => [r.tenant_id, r.action_id, r.effect_type])),
    new Set(keys),
  );
  assert.deepEqual(
    totals.map((r) => [r.tenant_id, r.applied]),
    [
      [scope.id, 3],
      ['tenant-b', 1],
    ],
  );
});

for (const count of [2, 8, 20]) {
  for (const rollback of [false, true]) {
    test(`${count} competing Inbox workers, first writer ${rollback ? 'rolls back' : 'commits'}`, async (t) => {
      observe(`race/${count}/${rollback ? 'rollback' : 'commit'}`, await race(t, count, rollback));
    });
  }
}

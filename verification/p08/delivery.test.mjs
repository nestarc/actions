import assert from 'node:assert/strict';
import { test } from 'node:test';
import { receiver, sender } from './delivery.mjs';
import { deliver } from './delivery-http.mjs';
import { checkpoints } from './frozen/checkpoints.mjs';

const observe = checkpoints('delivery');

function checkHistory(row, message, attempts) {
  assert.deepEqual(row, {
    id: row.id,
    message_id: message.messageId,
    status: 'COMPLETED',
    attempt_count: attempts,
    xid: row.xid,
    writer: row.xid,
    tenant_id: message.scope.id,
    action_id: message.payload.actionId,
    member_id: message.payload.memberId,
    role: message.payload.role,
  });
}

const cases = [
  ['normal delivery', ['ack']],
  ['lost response after commit', ['drop', 'ack']],
  ['three lost responses in succession', ['drop', 'drop', 'drop', 'ack']],
  ['permission reissued, eight concurrent copies of the retry', ['drop', 'reissue', 'burst']],
  ['rollback, successful retry with lost response, then redelivery', ['rollback', 'drop', 'ack']],
  ['same identity with changed content conflicts', ['drop', 'changed', 'ack']],
  ['control: replacing the message ID repeats the business change', ['drop', 'new-id']],
];

for (const [name, steps] of cases) {
  test(name, async (t) => {
    const outbox = await sender(t);
    const inbox = await receiver(t);
    let retries = 0;
    let attempts = 0;
    let lastError = null;
    let inboxId;
    let completed;
    for (const [i, step] of steps.entries()) {
      const op = name + '/' + (i + 1) + '-' + step;
      if (step === 'reissue') {
        await outbox.reissuePermission();
        await outbox.replay();
        const rows = await inbox.snapshot();
        observe(op, { receipts: rows.length, commits: rows.filter((row) => row.writer).length });
        continue;
      }
      const result = await deliver(outbox, inbox, step);
      const { receipt, writes, claims, message, rows, response } = result;
      if (result.error) {
        lastError = result.error;
        retries++;
      }
      const state = result.error ? 'PENDING' : 'SENT';
      await outbox.check(state, retries, lastError);
      if (step === 'changed') {
        assert.equal(result.conflict, 'IDENTITY_CONFLICT');
        assert.equal(writes, 0);
        assert.deepEqual(await inbox.snapshot(), [completed]);
        observe(op, { response, conflict: result.conflict, writes });
        t.diagnostic(`HTTP ${response}, IDENTITY_CONFLICT, Outbox ${state}`);
        continue;
      }
      const fresh = !inboxId || step === 'new-id';
      assert.equal(receipt.kind, fresh ? 'accepted' : 'duplicate');
      assert.equal(receipt.status, fresh ? 'PENDING' : completed ? 'COMPLETED' : 'RETRYABLE');
      if (step === 'new-id') {
        assert.notEqual(receipt.id, inboxId);
        t.diagnostic(`publisher replaced the original event ID with ${message.messageId}`);
      } else {
        inboxId ??= receipt.id;
        assert.equal(receipt.id, inboxId);
      }
      const shouldRun = fresh || !completed;
      assert.equal(claims, Number(shouldRun));
      assert.equal(writes, Number(shouldRun));
      attempts += writes;
      const row = rows.find((entry) => entry.id === receipt.id);
      assert.equal(rows.length, step === 'new-id' ? 2 : 1);
      assert.ok(row);
      if (step === 'rollback') {
        assert.equal(row.message_id, message.messageId);
        assert.equal(row.status, 'RETRYABLE');
        assert.equal(row.attempt_count, 1);
        assert.equal(row.writer, null);
      } else {
        checkHistory(row, message, step === 'new-id' ? 1 : attempts);
        if (completed)
          assert.deepEqual(
            rows.find((entry) => entry.id === inboxId),
            completed,
          );
        completed ??= row;
      }
      t.diagnostic(
        `${response}, copies=${result.copies}, Outbox ${state} retries=${retries}, ` +
          `Inbox ${receipt.id} ${receipt.kind} ${row.status}, writes=${writes}, committed=` +
          rows.filter((entry) => entry.writer).length +
          `, writer XID=${row.writer}`,
      );
      assert.deepEqual(await inbox.snapshot(), rows);
      observe(op, {
        response,
        copies: result.copies,
        kind: receipt.kind,
        status: row.status,
        claims,
        writes,
        commits: rows.filter((entry) => entry.writer).length,
      });
      if (step === 'drop') await outbox.replay();
    }
    let extra = 0;
    await outbox.poll(() => extra++);
    assert.equal(extra, 0);
    await outbox.replay();
    await outbox.check('SENT', retries, lastError);
    observe(name + '/final-poll', { retries, extra });
  });
}

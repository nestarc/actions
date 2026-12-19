import assert from 'node:assert/strict';
import { receiver, InboxPermanentError } from './delivery.mjs';
import { historyEffect } from './effects.mjs';
import { fingerprint, receiptSql, receiptWriter } from './effect-receipts.mjs';

export async function receiptReceiver(t) {
  const rejections = new Map();
  const write = receiptWriter(historyEffect);
  async function observedWrite(payload, ctx) {
    try {
      return await write(payload, ctx);
    } catch (error) {
      // Inbox persists the generic PERMANENT_ERROR. Observe the handler's exact reason too.
      if (error instanceof InboxPermanentError) rejections.set(ctx.inboxId, error.code);
      throw error;
    }
  }
  const inbox = await receiver(t, observedWrite);
  await inbox.pool.query(receiptSql);
  // Count every history insert in its own transaction context, even if history is later deleted.
  // This test observer stores one number and never participates in a deduplication decision.
  await inbox.pool.query(`
    CREATE TABLE test_commits (applied integer NOT NULL);
    INSERT INTO test_commits VALUES (0);
    CREATE FUNCTION count_commit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE public.test_commits SET applied=applied+1;
      RETURN NEW;
    END $$;
    CREATE TRIGGER count_commit AFTER INSERT ON member_history
      FOR EACH ROW EXECUTE FUNCTION count_commit();
  `);
  return { ...inbox, write: observedWrite, rejections };
}

export async function evidence(pool) {
  const [receipts, counts] = await Promise.all([
    pool.query(
      'SELECT *, xmin::text AS writer FROM effect_receipts ORDER BY tenant_id,action_id,effect_type',
    ),
    pool.query(`SELECT applied, xmin::text AS writer,
      (SELECT count(*)::int FROM member_history) AS history,
      (SELECT count(*)::int FROM public.nestarc_inbox) AS inbox FROM test_commits`),
  ]);
  assert.equal(counts.rowCount, 1);
  return { receipts: receipts.rows, ...counts.rows[0] };
}

export async function checkFirst(inbox, message, id, applied = 1, inboxCount = 1) {
  const { scope, messageId, payload } = message;
  const key = [scope.id, payload.actionId, historyEffect];
  const state = await evidence(inbox.pool);
  const { writer } = state;
  const { rows } = await inbox.pool.query(`
    SELECT h.*, h.xmin::text AS writer, i.xmin::text AS completion
      FROM member_history h JOIN public.nestarc_inbox i ON i.id=h.inbox_id
     WHERE i.status='COMPLETED' AND i.message_id=h.message_id`);
  assert.deepEqual(rows, [
    {
      tenant_id: scope.id,
      message_id: messageId,
      action_id: payload.actionId,
      member_id: payload.memberId,
      role: payload.role,
      inbox_id: id,
      writer,
      completion: writer,
    },
  ]);
  // SELECT * also detects accidental retention of extra columns.
  assert.deepEqual(state, {
    receipts: [
      {
        tenant_id: scope.id,
        action_id: payload.actionId,
        effect_type: historyEffect,
        fingerprint: Buffer.from(fingerprint(key, payload.memberId, payload.role), 'hex'),
        writer,
      },
    ],
    applied,
    writer,
    history: 1,
    inbox: inboxCount,
  });
  return state;
}

// Both tables belong exclusively to this case's newly created receiver database.
export async function eraseOriginals(inbox, before) {
  const { rows } = await inbox.pool.query(`
    WITH h AS (DELETE FROM member_history RETURNING 1),
         i AS (DELETE FROM public.nestarc_inbox WHERE status IN ('COMPLETED','DEAD') RETURNING 1)
    SELECT (SELECT count(*)::int FROM h) AS history, (SELECT count(*)::int FROM i) AS inbox`);
  assert.deepEqual(rows, [{ history: before.history, inbox: before.inbox }]);
  const expected = { ...before, history: 0, inbox: 0 };
  assert.deepEqual(await evidence(inbox.pool), expected);
  return expected;
}

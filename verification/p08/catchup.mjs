import { isDeepStrictEqual } from 'node:util';
import { route } from './delivery.mjs';
import { identifyEffect } from './effect-receipts.mjs';
import { historyEffect } from './effects.mjs';
import { ordered } from './journal.mjs';
import { contents } from './restore.mjs';

function plan(target, copies) {
  const receipts = [];
  const live = new Map();
  const retired = new Map();
  const completions = [];
  // Resolve all deletions before writing any post-backup business data.
  for (const event of ordered(target, copies)) {
    const { tenant_id, action_id, effect_type, fingerprint } = event.receipt;
    const key = JSON.stringify([tenant_id, action_id, effect_type]);
    if (retired.has(key)) throw new Error('Change after retirement');
    if (event.op === 'retire') {
      live.delete(key);
      retired.set(key, { tenant_id, action_id, fingerprint });
    } else if (event.op === 'copy') {
      completions.push({ key, inbox: event.inbox });
    } else if (event.op === 'apply' && !live.has(key)) {
      receipts.push(event.receipt);
      live.set(key, event);
    } else {
      throw new Error('Unexpected journal event');
    }
  }
  const extra = completions.filter((e) => !retired.has(e.key)).map((e) => e.inbox);
  return { receipts, live: [...live.values()], retired, extra };
}

async function materialize(db, { receipts, live, retired, extra }) {
  // A retirement may refer to a row in the base. Keep its original receipt.
  await db.query(
    `WITH removed AS (
       DELETE FROM member_history h
        USING jsonb_to_recordset($1) AS r(tenant_id text, action_id text)
        WHERE h.tenant_id=r.tenant_id AND h.action_id=r.action_id RETURNING h.tenant_id,h.action_id
     ) DELETE FROM nestarc_inbox i USING removed r
        WHERE i.scope_id=r.tenant_id AND i.payload->>'actionId'=r.action_id`,
    [JSON.stringify([...retired.values()])],
  );
  for (const [table, rows] of [
    ['effect_receipts', receipts],
    ['member_history', live.map((e) => e.history)],
    ['nestarc_inbox', [...live.map((e) => e.inbox), ...extra]],
  ]) {
    await db.query(
      `INSERT INTO public.${table} SELECT * FROM jsonb_populate_recordset(NULL::public.${table},$1)`,
      [JSON.stringify(rows)],
    );
  }
}

// The trusted route handles one effect type. Check tombstones before Inbox
// acceptance so even replacement IDs cannot store a retired payload again.
function protect(stage, retired) {
  return {
    pool: stage.pool,
    async receive(message, rollback) {
      if (
        message.consumer !== route.consumer ||
        message.eventType !== route.eventType ||
        message.schemaVersion !== route.schemaVersion
      )
        throw new Error('Unexpected route');
      const { key, digest } = identifyEffect(historyEffect, message.payload, message);
      const tombstone = retired.get(JSON.stringify(key));
      if (!tombstone) return stage.receive(message, rollback);
      if (tombstone.fingerprint !== '\\x' + digest)
        return { conflict: 'EFFECT_CONFLICT', writes: 0 };
      return { retired: true, writes: 0 };
    },
  };
}

// Call with a fresh, unopened gate after each restart. The recovery transaction
// can begin only at the verified base or the already committed target.
export async function catchUp(stage, gate, target, copies, commit = (db) => db.query('COMMIT')) {
  const changes = plan(target, copies);
  const db = await stage.pool.connect();
  let applied = false;
  try {
    await db.query('BEGIN');
    await db.query(`LOCK TABLE nestarc_inbox, member_history, effect_receipts
                    IN SHARE ROW EXCLUSIVE MODE`);
    const current = await contents(db);
    if (!isDeepStrictEqual(current, target.hashes)) {
      if (!isDeepStrictEqual(current, target.base.hashes)) throw new Error('Invalid recovery base');
      await materialize(db, changes);
      if (!isDeepStrictEqual(await contents(db), target.hashes))
        throw new Error('Invalid recovery result');
      applied = true;
    }
    await commit(db);
  } finally {
    // Discard a failed or ambiguous connection. PostgreSQL aborts any open transaction.
    db.release(db.getTransactionStatus() !== 'I');
  }
  await gate.promote(protect(stage, changes.retired));
  return { applied, live: changes.live.length, retired: changes.retired.size };
}

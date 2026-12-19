import assert from 'node:assert/strict';
import { InboxPermanentError, receiver } from './delivery.mjs';

export const historyEffect = 'member.role.history';

// The receiving handler chooses its operation. Transport IDs are provenance only.
export function effectWriter(effectType, keyed = true) {
  const onConflict = keyed ? 'ON CONFLICT (tenant_id, action_id, effect_type) DO NOTHING' : '';
  return async function write(payload, ctx) {
    if (
      ctx.scope.kind !== 'tenant' ||
      ctx.source !== 'members' ||
      typeof payload.actionId !== 'string' ||
      !payload.actionId
    ) {
      throw new InboxPermanentError('Missing or invalid business identity');
    }
    const { tx } = ctx;
    const key = [ctx.scope.id, payload.actionId, effectType];
    const inserted = await tx.$executeRawUnsafe(
      `INSERT INTO member_history
         (tenant_id, action_id, effect_type, member_id, role, message_id, inbox_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7::uuid) ${onConflict}`,
      ...key,
      payload.memberId,
      payload.role,
      ctx.messageId,
      ctx.inboxId,
    );
    if (inserted === 0) {
      // A separate READ COMMITTED statement sees a winner that committed during the insert.
      const [prior] = await tx.$queryRawUnsafe(
        `SELECT member_id, role FROM member_history
          WHERE tenant_id=$1 AND action_id=$2 AND effect_type=$3`,
        ...key,
      );
      if (!prior) throw new Error('Missing effect after a key conflict');
      if (prior.member_id !== payload.memberId || prior.role !== payload.role) {
        throw new InboxPermanentError('Conflicting content for the same business effect');
      }
      return 0;
    }
    // This increment would count every duplicate if the handler reached it twice.
    await tx.$executeRawUnsafe(
      `INSERT INTO member_totals (tenant_id, member_id, applied) VALUES ($1, $2, 1)
       ON CONFLICT (tenant_id, member_id) DO UPDATE SET applied=member_totals.applied+1`,
      ctx.scope.id,
      payload.memberId,
    );
    return inserted;
  };
}

export async function effectReceiver(t, keyed = true) {
  const inbox = await receiver(t, effectWriter(historyEffect, keyed));
  await inbox.pool.query(`
    ALTER TABLE member_history
      ALTER COLUMN tenant_id SET NOT NULL,
      ALTER COLUMN action_id SET NOT NULL,
      ALTER COLUMN member_id SET NOT NULL,
      ALTER COLUMN role SET NOT NULL,
      ADD COLUMN effect_type text NOT NULL;
    CREATE TABLE member_totals (
      tenant_id text, member_id text, applied integer NOT NULL,
      PRIMARY KEY (tenant_id, member_id)
    );
  `);
  if (keyed) {
    await inbox.pool.query(
      'ALTER TABLE member_history ADD PRIMARY KEY (tenant_id, action_id, effect_type)',
    );
  }
  return inbox;
}

export async function effects(pool) {
  const [history, totals] = await Promise.all([
    pool.query(`SELECT *, xmin::text AS writer FROM member_history
      ORDER BY tenant_id, action_id, effect_type, inbox_id`),
    pool.query('SELECT *, xmin::text AS writer FROM member_totals ORDER BY tenant_id, member_id'),
  ]);
  return { history: history.rows, totals: totals.rows };
}

// Called immediately after the original commit, before any receipt is deleted.
export async function checkSingle(inbox, message, receiptId) {
  const { pool } = inbox;
  const { rows } = await pool.query(
    `SELECT xmin::text AS writer FROM public.nestarc_inbox
      WHERE id=$1 AND message_id=$2 AND status='COMPLETED'`,
    [receiptId, message.messageId],
  );
  assert.equal(rows.length, 1);
  const { writer } = rows[0];
  const { memberId, actionId, role } = message.payload;
  const state = await effects(pool);
  assert.deepEqual(state, {
    history: [
      {
        tenant_id: message.scope.id,
        action_id: actionId,
        effect_type: historyEffect,
        member_id: memberId,
        role,
        message_id: message.messageId,
        inbox_id: receiptId,
        writer,
      },
    ],
    totals: [{ tenant_id: message.scope.id, member_id: memberId, applied: 1, writer }],
  });
  return state;
}

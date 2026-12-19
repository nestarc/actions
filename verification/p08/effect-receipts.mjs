import { createHash } from 'node:crypto';
import { appendHistory, InboxPermanentError } from './delivery.mjs';

// The Actions producer assigns a canonical UUID with randomUUID().
const actionId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// The receipt deliberately has no reference to the disposable Inbox or history rows.
export const receiptSql = `
  CREATE TABLE effect_receipts (
    tenant_id text NOT NULL,
    action_id text NOT NULL,
    effect_type text NOT NULL,
    fingerprint bytea NOT NULL CHECK (octet_length(fingerprint) = 32),
    PRIMARY KEY (tenant_id, action_id, effect_type)
  )`;

export function fingerprint(key, memberId, role) {
  // Fixed order and a versioned domain. Only validated strings enter the tuple.
  const bytes = JSON.stringify(['member-role/v1', ...key, memberId, role]);
  return createHash('sha256').update(bytes, 'utf8').digest('hex');
}

export function identifyEffect(effectType, payload, ctx) {
  const { scope } = ctx;
  if (
    scope.kind !== 'tenant' ||
    ctx.source !== 'members' ||
    !payload ||
    Object.keys(payload).length !== 3 ||
    typeof payload.actionId !== 'string' ||
    !actionId.test(payload.actionId) ||
    typeof payload.memberId !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,64}$/.test(payload.memberId) ||
    !['member', 'admin'].includes(payload.role)
  ) {
    throw new InboxPermanentError('Invalid role change', 'INVALID_EFFECT');
  }
  const key = [scope.id, payload.actionId, effectType];
  return { key, digest: fingerprint(key, payload.memberId, payload.role) };
}

export function receiptWriter(effectType) {
  return async function write(payload, ctx) {
    const { tx } = ctx;
    const { key, digest } = identifyEffect(effectType, payload, ctx);
    const inserted = await tx.$executeRawUnsafe(
      `INSERT INTO effect_receipts (tenant_id, action_id, effect_type, fingerprint)
       VALUES ($1, $2, $3, decode($4,'hex'))
       ON CONFLICT (tenant_id, action_id, effect_type) DO NOTHING`,
      ...key,
      digest,
    );
    if (inserted === 1) {
      const written = await appendHistory(payload, ctx);
      if (written !== 1) throw new Error('Receipt requires one history write');
      return written;
    }

    // A new statement at READ COMMITTED sees the winner after a concurrent insert.
    const [prior] = await tx.$queryRawUnsafe(
      `SELECT fingerprint=decode($4,'hex') AS matches FROM effect_receipts
        WHERE tenant_id=$1 AND action_id=$2 AND effect_type=$3`,
      ...key,
      digest,
    );
    if (!prior) throw new Error('Receipt disappeared during delivery');
    if (!prior.matches) {
      throw new InboxPermanentError('Conflicting role change', 'EFFECT_CONFLICT');
    }
    return 0;
  };
}

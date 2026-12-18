// Shared handler for the local demonstration table and the conditional Outbox adapter.
const { Action, ActionError } = require('@nestarc/actions');

function outcome(row) {
  if (row.evidence === 'committed' && row.received_revision === row.revision) return 'confirmed';
  if (row.received_revision !== null && row.received_revision >= row.revision) return 'review';
  if (row.state !== 'FAILED') return row.state === 'PENDING' ? 'queued' : 'unconfirmed';
  if (row.evidence !== 'rolled_back' || !row.deduplicates) return 'review';
  return 'eligible';
}

class ReportRetry {
  constructor(adapter) {
    this.adapter = adapter;
  }
  async preview({ actor, input }, tx) {
    if (typeof this.adapter?.retryIfUnchanged !== 'function') throw new ActionError('FORBIDDEN');
    const row = await this.adapter.inspect(tx, actor.tenantId, input.failureId);
    if (!row || outcome(row) !== 'eligible') throw new ActionError('STALE_PLAN');
    return {
      version: row.failure_token ?? row.failure_id,
      summary: { eventId: row.event_id, revision: row.revision, reason: 'receiver_rolled_back' },
    };
  }
  async execute({ actor, input }, tx) {
    return this.adapter.retryIfUnchanged(tx, actor.tenantId, input.failureId);
  }
}
Action({
  name: 'report.retry',
  permission: 'reports:retry',
  mode: 'write',
  parse(input) {
    if (
      Object.keys(input).length !== 1 ||
      typeof input.failureId !== 'string' ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(input.failureId)
    )
      throw new ActionError('INVALID_INPUT');
    return input;
  },
})(ReportRetry);

// A failure ID identifies one failed attempt. The event ID stays stable across attempts.
// This fixture stores reconciled receiver evidence alongside the sender's row.
// Real integrations must obtain trustworthy, current evidence from the receiver.
const localAdapter = {
  async inspect(tx, tenantId, failureId) {
    const { rows } = await tx.query(
      `SELECT * FROM demo_delivery
      WHERE tenant_id=$1 AND failure_id=$2 AND event_type='report.updated' FOR UPDATE`,
      [tenantId, failureId],
    );
    return rows[0];
  },
  async retryIfUnchanged(tx, tenantId, failureId) {
    const { rows } = await tx.query(
      `UPDATE demo_delivery SET state='PENDING',requeues=requeues+1
      WHERE tenant_id=$1 AND failure_id=$2 AND event_type='report.updated'
      AND state='FAILED' AND evidence='rolled_back' AND deduplicates
      AND (received_revision IS NULL OR received_revision < revision)
      RETURNING event_id`,
      [tenantId, failureId],
    );
    if (rows.length !== 1) throw new ActionError('CONFLICT');
    return { eventId: rows[0].event_id, delivery: 'queued' };
  },
};

module.exports = { ReportRetry, localAdapter, outcome };

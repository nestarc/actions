// Optional host adapter for the Outbox candidate with failure tracking enabled.
const { ActionError } = require('@nestarc/actions');
const { outcome } = require('./report-retry.cjs');

function outboxRetryAdapter(admin) {
  // Only host code can map a review ID to an event and an observed failure token.
  // Lock the report as well as its evidence until the action transaction commits.
  async function inspect(tx, tenant, failureId) {
    const scope = admin.forTenant(tenant);
    if (typeof scope.getFailure !== 'function' || typeof scope.retryIfUnchanged !== 'function') {
      throw new ActionError('FORBIDDEN');
    }
    const { rows } = await tx.query(
      `
      SELECT f.*, r.revision AS received_revision
      FROM report_failures f JOIN reports r USING (tenant_id,report_id)
      WHERE f.tenant_id=$1 AND f.failure_id=$2::uuid
        AND NOT EXISTS (
          SELECT 1 FROM report_receipts c WHERE c.tenant_id=f.tenant_id AND c.event_id=f.event_id
        )
      FOR UPDATE OF f,r`,
      [tenant, failureId],
    );
    const row = rows[0];
    if (!row) return;
    const failed = await scope.getFailure(tx, row.event_id);
    if (
      !failed ||
      failed.failureToken !== row.failure_token ||
      failed.eventType !== 'report.updated' ||
      failed.payload.reportId !== row.report_id ||
      failed.payload.revision !== row.revision
    )
      return;
    return { ...row, state: failed.status };
  }

  return {
    inspect,
    async retryIfUnchanged(tx, tenant, failureId) {
      const row = await inspect(tx, tenant, failureId);
      if (!row || outcome(row) !== 'eligible') throw new ActionError('STALE_PLAN');
      const result = await admin
        .forTenant(tenant)
        .retryIfUnchanged(tx, row.event_id, row.failure_token);
      if (result.outcome !== 'applied') throw new ActionError('CONFLICT');
      return { eventId: row.event_id, delivery: 'queued' };
    },
  };
}

module.exports = { outboxRetryAdapter };

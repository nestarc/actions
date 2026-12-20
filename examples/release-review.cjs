// Repository example only. The worker records a review and has no publishing capability.
const { ActionError, createActions } = require('../dist/core');
const { PostgresActionStore } = require('../dist/postgres');

const definition = {
  name: 'releases.review',
  permission: 'releases.review',
  mode: 'write',
  parse(input) {
    const { candidateId } = input;
    if (
      Object.keys(input).length !== 1 ||
      typeof candidateId !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(candidateId)
    ) {
      throw new ActionError('INVALID_INPUT');
    }
    return { candidateId };
  },
};

class ReleaseReview {
  async preview({ actor, input }, tx) {
    const { rows } = await tx.query(
      `SELECT package_name, package_version, digest, revision FROM demo_releases
        WHERE tenant_id = $1 AND candidate_id = $2 AND reviewed_by IS NULL FOR UPDATE`,
      [actor.tenantId, input.candidateId],
    );
    if (!rows.length) throw new ActionError('STALE_PLAN');
    const { package_name, package_version, digest, revision } = rows[0];
    return {
      version: String(revision),
      summary: {
        candidateId: input.candidateId,
        package: package_name,
        version: package_version,
        digest,
      },
    };
  }

  async execute({ actor, input, approverId }, tx) {
    // The execution preview holds the candidate lock until the receipt commits.
    const { rows } = await tx.query(
      `UPDATE demo_releases SET reviewed_by = $3
        WHERE tenant_id = $1 AND candidate_id = $2 AND reviewed_by IS NULL RETURNING digest`,
      [actor.tenantId, input.candidateId, approverId],
    );
    if (rows.length !== 1) throw new ActionError('STALE_PLAN');
    return { candidateId: input.candidateId, digest: rows[0].digest, reviewed: true };
  }
}

// The host supplies its live policy and resolves the original delegation from trusted state.
function createReviewWorker(pool, authorize) {
  const service = createActions({
    actions: [{ definition, handler: new ReleaseReview() }],
    store: new PostgresActionStore(pool),
    authorize,
  });
  return (actor, actionId) => service.execute(actor, actionId);
}

module.exports = { definition, ReleaseReview, createReviewWorker };

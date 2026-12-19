import { ActionError } from '@nestarc/actions';
import { checkAuthority } from '../../examples/role-change.cjs';

// Research policy for the role-change fixture only. The proposed action's
// policyVersion is already fixed before the reviewer is known.
export function buildCandidate({ build }, strategy) {
  if (!['revision', 'issuance'].includes(strategy)) throw new Error('Unknown binding strategy');
  return build({ authorize: (check, tx) => checkBinding(check, tx, strategy) });
}

export async function installCandidate(db, strategy) {
  const { owner, schema } = db;
  const service = buildCandidate(db, strategy);
  await owner.query(`
    ALTER TABLE demo_permissions ADD COLUMN issuance_id bigint GENERATED ALWAYS AS IDENTITY;
    CREATE TABLE approval_bindings (
      tenant_id text NOT NULL, action_id text NOT NULL,
      approver_id text NOT NULL, permission_key bigint NOT NULL,
      PRIMARY KEY (tenant_id, action_id),
      FOREIGN KEY (tenant_id, action_id) REFERENCES nestarc_actions
    );
    ALTER TABLE approval_bindings ENABLE ROW LEVEL SECURITY;
    ALTER TABLE approval_bindings FORCE ROW LEVEL SECURITY;
    CREATE POLICY approval_tenant ON approval_bindings
      USING (tenant_id = current_setting('nestarc.tenant_id', true));
    GRANT SELECT, INSERT ON approval_bindings TO ${schema}_app;
  `);
  return service;
}

async function checkBinding(check, tx, strategy) {
  // The example checks current authority and locks the permission FOR SHARE
  // until the same transaction commits or rolls back.
  const policy = await checkAuthority(check, tx);
  if (!policy || !['approve', 'execute'].includes(check.phase)) return policy;

  const { tenantId } = check.actor;
  const { actionId, approverId } = check;
  const { rows } = await tx.query(
    `SELECT version, issuance_id FROM demo_permissions
      WHERE tenant_id=$1 AND subject_type='approver' AND subject_id=$2
        AND permission='members.approveRole'`,
    [tenantId, approverId],
  );
  if (!rows.length) return false;
  const key = strategy === 'revision' ? rows[0].version : rows[0].issuance_id;
  const binding = [tenantId, actionId, approverId, key];
  if (check.phase === 'approve') {
    await tx.query(
      `INSERT INTO approval_bindings (tenant_id, action_id, approver_id, permission_key)
       VALUES ($1,$2,$3,$4)`,
      binding,
    );
  } else {
    const match = await tx.query(
      `SELECT 1 FROM approval_bindings
        WHERE tenant_id=$1 AND action_id=$2 AND approver_id=$3 AND permission_key=$4`,
      binding,
    );
    if (!match.rows.length) throw new ActionError('STALE_PLAN');
  }
  return policy;
}

const { Action, ActionError } = require('@nestarc/actions');
const { bindApproval } = require('@nestarc/actions/postgres');

const name = 'members.changeRole';

function parse(input) {
  const { memberId, role } = input;
  if (
    Object.keys(input).length !== 2 ||
    !Object.hasOwn(input, 'memberId') ||
    !Object.hasOwn(input, 'role') ||
    typeof memberId !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,64}$/.test(memberId) ||
    !['member', 'admin'].includes(role)
  ) {
    throw new ActionError('INVALID_INPUT');
  }
  return { memberId, role };
}

// Preview and authorization also run in read-only transactions, where row locks are illegal.
async function writable(tx) {
  const { rows } = await tx.query(
    "SELECT current_setting('transaction_read_only') = 'off' AS writable",
  );
  return rows[0].writable;
}

class RoleChange {
  async preview({ actor, input }, tx) {
    const { rows } = await tx.query(
      `SELECT version, role FROM demo_members
        WHERE tenant_id = current_setting('nestarc.tenant_id', true)
          AND tenant_id = $1 AND member_id = $2
        ${(await writable(tx)) ? 'FOR UPDATE' : ''}`,
      [actor.tenantId, input.memberId],
    );
    if (!rows.length) throw new ActionError('NOT_FOUND');
    return {
      version: String(rows[0].version),
      summary: { memberId: input.memberId, before: rows[0].role, after: input.role },
    };
  }

  async execute({ actor, input, actionId }, tx) {
    // ActionsService rechecks the preview digest while the member row is locked.
    const { memberId, role } = input;
    const { rows } = await tx.query(
      `UPDATE demo_members SET role = $3, version = version + 1
        WHERE tenant_id = current_setting('nestarc.tenant_id', true)
          AND tenant_id = $1 AND member_id = $2 AND role <> $3
        RETURNING member_id`,
      [actor.tenantId, memberId, role],
    );
    if (!rows.length) throw new ActionError('STALE_PLAN');
    const staged = await tx.query(
      'INSERT INTO demo_outbox (tenant_id, action_id, member_id, role) VALUES ($1, $2, $3, $4) RETURNING action_id',
      [actor.tenantId, actionId, memberId, role],
    );
    if (staged.rows.length !== 1 || staged.rows[0].action_id !== actionId) {
      throw new ActionError('INVALID_STATE');
    }
    return { memberId, role };
  }
}

Action({ name, permission: name, mode: 'write', parse })(RoleChange);

async function checkAuthority(check, tx) {
  if (check.name !== name || check.permission !== name) return false;
  const needsReviewer = ['review', 'approve', 'reject', 'revoke', 'execute'].includes(check.phase);
  if (!needsReviewer && !['propose', 'inspect'].includes(check.phase)) return false;
  const { tenantId, grantId, principalId, agentId } = check.actor;
  const lock = (await writable(tx)) ? 'FOR SHARE' : '';
  // Keep these rows locked until commit so revocation and execution have a definite order.
  const { rows } = await tx.query(
    `SELECT concat_ws(':', g.version, p.version, a.version) AS version,
            floor(extract(epoch FROM g.expires_at) * 1000) AS expires_ms
       FROM demo_grants g
       JOIN demo_permissions p ON p.tenant_id = g.tenant_id
         AND p.subject_type = 'principal' AND p.subject_id = g.principal_id AND p.permission = g.action_name
       JOIN demo_permissions a ON a.tenant_id = g.tenant_id
         AND a.subject_type = 'agent' AND a.subject_id = g.agent_id AND a.permission = g.action_name
      WHERE g.tenant_id = current_setting('nestarc.tenant_id', true)
        AND g.tenant_id = $1 AND g.grant_id = $2 AND g.principal_id = $3 AND g.agent_id = $4
        AND g.member_id = $5 AND g.action_name = $6
        AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
      ${lock}`,
    [tenantId, grantId, principalId, agentId, check.input.memberId, name],
  );
  if (!rows.length) return false;

  // The reviewer is unknown at proposal time. Recheck their permission separately at execution.
  let issuanceId;
  if (needsReviewer) {
    if (!check.approverId || check.approverId === agentId) return false;
    const reviewer = await tx.query(
      `SELECT * FROM demo_permissions
        WHERE tenant_id = $1 AND subject_type = 'approver' AND subject_id = $2
          AND permission = 'members.approveRole' ${lock}`,
      [tenantId, check.approverId],
    );
    if (!reviewer.rows.length) return false;
    issuanceId = reviewer.rows[0].approval_key;
  }
  return {
    allowed: true,
    version: rows[0].version,
    expiresAt: Number(rows[0].expires_ms),
    issuanceId,
  };
}

async function authorize(check, tx) {
  const authority = await checkAuthority(check, tx);
  if (!authority) return false;
  const { issuanceId, ...policy } = authority;
  if (check.phase === 'approve' || check.phase === 'execute') {
    await bindApproval(check, tx, { issuanceId });
  }
  return policy;
}

// Apply once to the host's permission table. A change of subject or scope
// ends the old issuance, even if a later update restores the original values.
async function installApprovalKeys(pool) {
  await pool.query(`
    ALTER TABLE demo_permissions ADD COLUMN approval_key uuid NOT NULL DEFAULT gen_random_uuid();
    CREATE FUNCTION assign_approval_key() RETURNS trigger
      LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
      BEGIN
        IF TG_OP='INSERT' OR
           (NEW.tenant_id, NEW.subject_type, NEW.subject_id, NEW.permission)
           IS DISTINCT FROM (OLD.tenant_id, OLD.subject_type, OLD.subject_id, OLD.permission)
        THEN NEW.approval_key := gen_random_uuid();
        ELSE NEW.approval_key := OLD.approval_key;
        END IF;
        RETURN NEW;
      END;
    $$;
    CREATE TRIGGER permission_issuance BEFORE INSERT OR UPDATE ON demo_permissions
      FOR EACH ROW EXECUTE FUNCTION assign_approval_key();
  `);
}

// Run once in a fresh, disposable schema using the host pool's search_path.
async function setup(pool, { legacy = false } = {}) {
  await pool.query(`
    CREATE TABLE demo_members (
      tenant_id text NOT NULL, member_id text NOT NULL,
      role text NOT NULL CHECK (role IN ('member', 'admin')), version integer NOT NULL DEFAULT 1,
      PRIMARY KEY (tenant_id, member_id)
    );
    CREATE TABLE demo_permissions (
      tenant_id text NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL,
      permission text NOT NULL, version bigint NOT NULL,
      lock_marker boolean NOT NULL DEFAULT false CHECK (NOT lock_marker),
      PRIMARY KEY (tenant_id, subject_type, subject_id, permission)
    );
    CREATE TABLE demo_grants (
      tenant_id text NOT NULL, grant_id text NOT NULL, principal_id text NOT NULL, agent_id text NOT NULL,
      member_id text NOT NULL, action_name text NOT NULL, version bigint NOT NULL,
      lock_marker boolean NOT NULL DEFAULT false CHECK (NOT lock_marker),
      expires_at timestamptz NOT NULL, revoked_at timestamptz,
      PRIMARY KEY (tenant_id, grant_id),
      FOREIGN KEY (tenant_id, member_id) REFERENCES demo_members
    );
    -- A restored grant or permission must not reuse a previously approved revision.
    CREATE SEQUENCE demo_policy_revision;
    CREATE FUNCTION assign_policy_revision() RETURNS trigger
      LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
      BEGIN
        NEW.version := nextval('demo_policy_revision');
        RETURN NEW;
      END;
    $$;
    CREATE TRIGGER grant_revision BEFORE INSERT OR UPDATE ON demo_grants
      FOR EACH ROW EXECUTE FUNCTION assign_policy_revision();
    CREATE TRIGGER permission_revision BEFORE INSERT OR UPDATE ON demo_permissions
      FOR EACH ROW EXECUTE FUNCTION assign_policy_revision();
    CREATE TABLE demo_outbox (
      tenant_id text NOT NULL, action_id text NOT NULL, member_id text NOT NULL, role text NOT NULL,
      PRIMARY KEY (tenant_id, action_id)
    );
    INSERT INTO demo_members (tenant_id, member_id, role)
      VALUES ('tenant-a', 'member-1', 'member'), ('tenant-b', 'member-1', 'member');
    INSERT INTO demo_permissions (tenant_id, subject_type, subject_id, permission)
      SELECT tenant_id, subject_type, subject_id, permission FROM demo_members CROSS JOIN (VALUES
        ('principal', 'user-1', 'members.changeRole'),
        ('agent', 'agent-1', 'members.changeRole'),
        ('approver', 'reviewer-1', 'members.approveRole')
      ) AS permissions(subject_type, subject_id, permission);
    INSERT INTO demo_grants (tenant_id, grant_id, principal_id, agent_id, member_id, action_name, expires_at)
      SELECT tenant_id, 'grant-1', 'user-1', 'agent-1', member_id, 'members.changeRole',
             clock_timestamp() + interval '1 hour'
        FROM demo_members;
  `);
  if (!legacy) await installApprovalKeys(pool);
}

module.exports = { RoleChange, authorize, setup, checkAuthority, installApprovalKeys };

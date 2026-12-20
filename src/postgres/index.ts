import type {
  ActionRecord,
  ActionSession,
  ActionStore,
  ActionTransaction,
  PolicyCheck,
  StoredState,
} from '../core/contracts';
import { ActionError } from '../core/errors';
import { identifier } from '../core/validation';

export interface ApprovalBinding {
  /** Rotate on every loss and regrant of effective reviewer authority. */
  readonly issuanceId: string;
  /** For a reusable target ID, also bind this lifetime in the proposal's preview. */
  readonly generationId?: string;
}

/**
 * Record the issuance on approve and require the same binding on execute.
 * Call in both phases after checking and locking trusted host rows until commit.
 * Missing or changed bindings throw STALE_PLAN. Requires migration 003.
 */
export async function bindApproval(
  check: PolicyCheck,
  tx: ActionTransaction,
  binding: ApprovalBinding,
): Promise<void> {
  if (check.phase !== 'approve' && check.phase !== 'execute')
    throw new ActionError('INVALID_STATE');
  const key = [
    identifier(check.actor.tenantId),
    identifier(check.actionId),
    identifier(check.approverId),
    identifier(binding?.issuanceId),
    binding.generationId === undefined ? null : identifier(binding.generationId),
  ];
  if (check.phase === 'approve') {
    const { rows } = await tx.query(
      `INSERT INTO nestarc_approval_bindings
       (tenant_id,action_id,approver_id,issuance_id,generation_id)
       VALUES ($1,$2,$3,$4,$5) RETURNING action_id`,
      key,
    );
    if (rows.length !== 1 || rows[0]?.action_id !== check.actionId)
      throw new ActionError('INVALID_STATE');
    return;
  }
  const { rows } = await tx.query(
    `SELECT 1 FROM nestarc_approval_bindings
     WHERE tenant_id=$1 AND action_id=$2 AND approver_id=$3 AND issuance_id=$4
       AND generation_id IS NOT DISTINCT FROM $5`,
    key,
  );
  if (rows.length !== 1) throw new ActionError('STALE_PLAN');
}

interface Connection extends ActionTransaction {
  release(error?: Error | boolean): void;
}
export interface ActionPool {
  connect(): Promise<Connection>;
}

type RecordRow = {
  format_version: number;
  action_id: string;
  tenant_id: string;
  name: string;
  principal_id: string;
  agent_id: string;
  grant_id: string;
  business_key: string;
  input: ActionRecord['input'];
  digest: string;
  preview_digest: string;
  summary: ActionRecord['summary'];
  policy_version: string;
  expires_at_ms: string;
  state: StoredState;
  approver_id: string | null;
  result: ActionRecord['result'];
};

function decode(row?: RecordRow): ActionRecord | undefined {
  if (!row) return undefined;
  if (row.format_version !== 1) throw new ActionError('UNSUPPORTED_VERSION');
  return {
    actionId: row.action_id,
    name: row.name,
    businessKey: row.business_key,
    actor: {
      tenantId: row.tenant_id,
      principalId: row.principal_id,
      agentId: row.agent_id,
      grantId: row.grant_id,
    },
    input: row.input,
    digest: row.digest,
    previewDigest: row.preview_digest,
    summary: row.summary,
    policyVersion: row.policy_version,
    expiresAt: Number(row.expires_at_ms),
    state: row.state,
    approverId: row.approver_id,
    result: row.result,
  };
}

class Session implements ActionSession {
  constructor(
    readonly tx: ActionTransaction,
    private readonly tenant: string,
  ) {}

  async now(): Promise<number> {
    const { rows } = await this.tx.query<{ ms: string }>(
      'SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS ms',
    );
    const now = Number(rows[0]?.ms);
    if (!Number.isSafeInteger(now)) throw new ActionError('INVALID_STATE');
    return now;
  }

  async find(actionId: string, lock: boolean) {
    const { rows } = await this.tx.query<RecordRow>(
      'SELECT * FROM nestarc_actions WHERE tenant_id=$1 AND action_id=$2' +
        (lock ? ' FOR UPDATE' : ''),
      [this.tenant, actionId],
    );
    return decode(rows[0]);
  }

  async findByKey(name: string, key: string) {
    const { rows } = await this.tx.query<RecordRow>(
      'SELECT * FROM nestarc_actions WHERE tenant_id=$1 AND name=$2 AND business_key=$3',
      [this.tenant, name, key],
    );
    return decode(rows[0]);
  }

  private async append(r: ActionRecord, performedBy: string) {
    const { rows } = await this.tx.query(
      `INSERT INTO nestarc_action_events (tenant_id,action_id,state,performed_by)
      VALUES ($1,$2,$3,$4) RETURNING event_id`,
      [this.tenant, r.actionId, r.state, performedBy],
    );
    if (rows.length !== 1) throw new ActionError('INVALID_STATE');
  }

  async insert(r: ActionRecord) {
    const { rows } = await this.tx.query<RecordRow>(
      `INSERT INTO nestarc_actions
      (tenant_id,action_id,name,business_key,principal_id,agent_id,grant_id,
       input,digest,preview_digest,summary,policy_version,expires_at_ms,state)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11::jsonb,$12,$13,'pending')
      ON CONFLICT (tenant_id,name,business_key) DO NOTHING RETURNING *`,
      [
        this.tenant,
        r.actionId,
        r.name,
        r.businessKey,
        r.actor.principalId,
        r.actor.agentId,
        r.actor.grantId,
        JSON.stringify(r.input),
        r.digest,
        r.previewDigest,
        JSON.stringify(r.summary),
        r.policyVersion,
        r.expiresAt,
      ],
    );
    const created = decode(rows[0]);
    if (created) {
      await this.append(created, r.actor.agentId);
      return created;
    }
    // A new statement sees the winning concurrent commit at READ COMMITTED.
    const existing = await this.findByKey(r.name, r.businessKey);
    if (!existing) throw new ActionError('CONFLICT');
    return existing;
  }

  async transition(
    before: ActionRecord,
    after: ActionRecord,
    performedBy: string,
    deadlineMs: number,
  ) {
    const { rows } = await this.tx.query(
      `UPDATE nestarc_actions
      SET state=$4, approver_id=$5, result=$6::jsonb, expires_at_ms=LEAST(expires_at_ms,$7::bigint)
      WHERE tenant_id=$1 AND action_id=$2 AND state=$3 AND format_version=1
        AND LEAST(expires_at_ms, $7::bigint) > floor(extract(epoch FROM clock_timestamp())*1000)
        AND ((state='pending' AND $4 IN ('approved','rejected','revoked'))
          OR (state='approved' AND $4 IN ('revoked','executed')))
      RETURNING action_id`,
      [
        this.tenant,
        before.actionId,
        before.state,
        after.state,
        after.approverId,
        after.result === null ? null : JSON.stringify(after.result),
        deadlineMs,
      ],
    );
    if (rows.length !== 1) throw new ActionError('CONFLICT');
    await this.append(after, performedBy);
  }
}

/** Adapt an existing host transaction. The caller owns its full commit/rollback boundary. */
export async function bindActionSession(
  tx: ActionTransaction,
  tenantId: string,
): Promise<ActionSession> {
  identifier(tenantId);
  const { rows } = await tx.query(
    `SELECT set_config('nestarc.tenant_id',$1,true)
    WHERE coalesce(nullif(current_setting('nestarc.tenant_id',true),''),$1)=$1`,
    [tenantId],
  );
  if (rows.length !== 1) throw new ActionError('FORBIDDEN');
  return new Session(tx, tenantId);
}

/** Pass a pg.Pool. Each operation checks out and releases exactly one connection. */
export class PostgresActionStore implements ActionStore {
  constructor(private readonly pool: ActionPool) {}
  async transaction<T>(
    tenantId: string,
    readOnly: boolean,
    work: (s: ActionSession) => Promise<T>,
  ): Promise<T> {
    const conn = await this.pool.connect();
    let discard = false;
    try {
      await conn.query(
        readOnly
          ? 'BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY'
          : 'BEGIN ISOLATION LEVEL READ COMMITTED',
      );
      let active = true;
      const tx: ActionTransaction = {
        async query<Row extends Record<string, unknown>>(sql: string, values?: unknown[]) {
          if (!active) throw new ActionError('INVALID_STATE');
          return conn.query<Row>(sql, values);
        },
      };
      let result: T;
      try {
        result = await work(await bindActionSession(tx, tenantId));
      } finally {
        // A retained handler reference must never access a later pool checkout.
        active = false;
      }
      const receipt = await conn.query('COMMIT');
      if ('command' in receipt && receipt.command !== 'COMMIT')
        throw new ActionError('INVALID_STATE');
      return result;
    } catch (error) {
      try {
        await conn.query('ROLLBACK');
      } catch {
        discard = true;
      }
      throw error;
    } finally {
      conn.release(discard);
    }
  }
}

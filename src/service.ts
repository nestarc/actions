import { randomUUID } from 'node:crypto';
import type {
  ActionHandler,
  ActionRecord,
  ActionSession,
  ActionStatus,
  ActionsOptions,
  ActionTransaction,
  Actor,
  Approver,
  Invocation,
  JsonObject,
  PolicyCheck,
  WriteAction,
} from './contracts';
import { ActionError } from './errors';
import { Registry } from './core/registry';
import { registrationFor } from './nest/decorator';
import {
  fingerprint,
  identifier,
  jsonObject,
  parseActor,
  parseApprover,
  parseInput,
} from './validation';

const noDatabase: ActionTransaction = {
  async query() {
    throw new ActionError('STORAGE_REQUIRED');
  },
};

function ownedBy(record: ActionRecord, actor: Actor) {
  return (
    record.actor.tenantId === actor.tenantId &&
    record.actor.principalId === actor.principalId &&
    record.actor.agentId === actor.agentId &&
    record.actor.grantId === actor.grantId
  );
}

const nextStep: Record<ActionStatus['state'], ActionStatus['next']> = {
  pending: 'review',
  approved: 'execute',
  executed: 'inspect_result',
  rejected: 'stop',
  revoked: 'stop',
  expired: 'new_proposal',
};

function snapshot(record: ActionRecord, now: number): ActionStatus {
  const { actionId, name, expiresAt, summary, result, state } = record;
  const expired = (state === 'pending' || state === 'approved') && expiresAt <= now;
  const current = expired ? 'expired' : state;
  // A custom store may retain the same record across calls.
  return {
    actionId,
    name,
    expiresAt,
    summary: jsonObject(summary),
    result: result === null ? null : jsonObject(result),
    state: current,
    next: nextStep[current],
  };
}

async function transition(
  session: ActionSession,
  before: ActionRecord,
  after: ActionRecord,
  performedBy: string,
) {
  await session.transition(before, after, performedBy, after.expiresAt);
  // Recording the transition event can block after the conditional row update.
  const now = await session.now();
  if (after.expiresAt <= now) throw new ActionError('EXPIRED');
  return snapshot(after, now);
}

async function plan(
  handler: WriteAction,
  permission: string,
  invocation: Invocation,
  tx: ActionTransaction,
) {
  const { version, summary } = await handler.preview(
    { actor: { ...invocation.actor }, input: jsonObject(invocation.input) },
    tx,
  );
  const safe = jsonObject(summary);
  return {
    summary: safe,
    previewDigest: fingerprint({ permission, version: identifier(version), summary: safe }),
  };
}

export class ActionsService {
  private readonly registry: Registry;
  private readonly ttl: number;

  constructor(
    handlers: readonly ActionHandler[],
    private readonly options: ActionsOptions,
  ) {
    this.registry = new Registry(handlers.map(registrationFor));
    this.ttl = options.ttlMs ?? 300_000;
    if (!Number.isSafeInteger(this.ttl) || this.ttl < 1 || this.ttl > 86_400_000) {
      throw new ActionError('INVALID_CONFIGURATION');
    }
  }

  /** For trusted server-side discovery. Never grant access from this list. */
  list(): readonly string[] {
    return this.registry.list();
  }

  private write(name: string) {
    const entry = this.registry.get(name);
    if (entry.mode !== 'write') throw new ActionError('INVALID_INPUT');
    return entry;
  }

  private store() {
    if (!this.options.store) throw new ActionError('STORAGE_REQUIRED');
    return this.options.store;
  }

  private async check(check: PolicyCheck, tx: ActionTransaction) {
    const decision = await this.options.authorize?.(
      { ...check, actor: { ...check.actor }, input: jsonObject(check.input) },
      tx,
    );
    if (!decision || decision.allowed !== true) throw new ActionError('FORBIDDEN');
    const version = identifier(decision.version);
    const expiresAt =
      decision.expiresAt === undefined ? Number.MAX_SAFE_INTEGER : decision.expiresAt;
    if (!Number.isSafeInteger(expiresAt)) throw new ActionError('FORBIDDEN');
    return { version, expiresAt };
  }

  private input(
    name: string,
    value: unknown,
    failure: 'INVALID_INPUT' | 'STALE_PLAN' = 'INVALID_INPUT',
  ) {
    const { definition } = this.registry.get(name);
    try {
      return parseInput(definition.parse(parseInput(value)));
    } catch {
      throw new ActionError(failure);
    }
  }

  async read(actor: Actor, name: string, data: JsonObject): Promise<JsonObject> {
    const entry = this.registry.get(name);
    if (entry.mode !== 'read') throw new ActionError('APPROVAL_REQUIRED');
    const ctx = { actor: parseActor(actor), input: this.input(name, data) };
    const run = async (tx: ActionTransaction, now: () => Promise<number>) => {
      const permission = entry.definition.permission;
      const decision = await this.check({ ...ctx, phase: 'read', name, permission }, tx);
      if (decision.expiresAt <= (await now())) throw new ActionError('EXPIRED');
      return jsonObject(await entry.handler.execute(ctx, tx));
    };
    return this.options.store
      ? this.options.store.transaction(ctx.actor.tenantId, true, (s) => run(s.tx, () => s.now()))
      : run(noDatabase, async () => Date.now());
  }

  async propose(
    actor: Actor,
    name: string,
    businessKey: string,
    data: JsonObject,
  ): Promise<ActionStatus> {
    const { handler, definition } = this.write(name);
    const ctx = { actor: parseActor(actor), input: this.input(name, data) };
    const key = identifier(businessKey);
    const digest = fingerprint(ctx.input);
    return this.store().transaction(ctx.actor.tenantId, false, async (session) => {
      const policy = await this.check(
        { ...ctx, name, permission: definition.permission, phase: 'propose' },
        session.tx,
      );
      const now = await session.now();
      if (policy.expiresAt <= now) throw new ActionError('EXPIRED');
      let record = await session.findByKey(name, key);
      if (!record) {
        const preview = await plan(handler, definition.permission, ctx, session.tx);
        const expiresAt = Math.min(now + this.ttl, policy.expiresAt);
        if (expiresAt <= (await session.now())) throw new ActionError('EXPIRED');
        record = await session.insert({
          name,
          businessKey: key,
          digest,
          ...ctx,
          ...preview,
          actionId: randomUUID(),
          policyVersion: policy.version,
          expiresAt,
          state: 'pending',
          approverId: null,
          result: null,
        });
      }
      if (!ownedBy(record, ctx.actor) || record.digest !== digest)
        throw new ActionError('CONFLICT');
      return this.inspect(session, record);
    });
  }

  private async inspect(session: ActionSession, record: ActionRecord) {
    const { name, actionId, actor, input } = record;
    const { permission } = this.write(name).definition;
    const policy = await this.check(
      { actor, input, name, actionId, permission, phase: 'inspect' },
      session.tx,
    );
    const now = await session.now();
    if (policy.expiresAt <= now) throw new ActionError('EXPIRED');
    return snapshot(record, now);
  }

  private async load(session: ActionSession, id: string, lock: boolean, tenantId: string) {
    const record = await session.find(identifier(id), lock);
    if (!record || record.actor.tenantId !== tenantId) throw new ActionError('NOT_FOUND');
    return record;
  }

  async get(actor: Actor, actionId: string): Promise<ActionStatus> {
    const owner = parseActor(actor);
    return this.store().transaction(owner.tenantId, true, async (session) => {
      const record = await this.load(session, actionId, false, owner.tenantId);
      if (!ownedBy(record, owner)) throw new ActionError('NOT_FOUND');
      return this.inspect(session, record);
    });
  }

  /** Authenticate the reviewer independently of any agent-accessible tool. */
  async review(human: Approver, actionId: string): Promise<ActionStatus> {
    const reviewer = parseApprover(human);
    return this.store().transaction(reviewer.tenantId, true, async (session) => {
      const record = await this.load(session, actionId, false, reviewer.tenantId);
      const { name, actor, input } = record;
      if (reviewer.approverId === actor.agentId) throw new ActionError('FORBIDDEN');
      const { permission } = this.write(name).definition;
      const policy = await this.check(
        {
          actor,
          input,
          name,
          permission,
          phase: 'review',
          actionId,
          approverId: reviewer.approverId,
        },
        session.tx,
      );
      const now = await session.now();
      if (policy.expiresAt <= now) throw new ActionError('EXPIRED');
      return snapshot(record, now);
    });
  }

  private async revalidate(
    session: ActionSession,
    record: ActionRecord,
    phase: 'approve' | 'reject' | 'revoke' | 'execute',
    approverId: string,
  ) {
    const { name, actor, input, actionId } = record;
    const { handler, definition } = this.write(name);
    const policy = await this.check(
      {
        actor,
        input,
        name,
        permission: definition.permission,
        phase,
        actionId,
        approverId,
      },
      session.tx,
    );
    const deadline = Math.min(policy.expiresAt, record.expiresAt);
    if (deadline <= (await session.now())) throw new ActionError('EXPIRED');
    if (phase === 'approve' || phase === 'execute') {
      if (
        record.policyVersion !== policy.version ||
        record.digest !== fingerprint(input) ||
        record.digest !== fingerprint(this.input(name, input, 'STALE_PLAN'))
      )
        throw new ActionError('STALE_PLAN');
      const preview = await plan(handler, definition.permission, { actor, input }, session.tx);
      if (
        record.previewDigest !== preview.previewDigest ||
        fingerprint(record.summary) !== fingerprint(preview.summary)
      )
        throw new ActionError('STALE_PLAN');
      if (deadline <= (await session.now())) throw new ActionError('EXPIRED');
    }
    return { handler, deadline };
  }

  async decide(
    human: Approver,
    actionId: string,
    decision: 'approve' | 'reject' | 'revoke',
  ): Promise<ActionStatus> {
    const reviewer = parseApprover(human);
    if (decision !== 'approve' && decision !== 'reject' && decision !== 'revoke')
      throw new ActionError('INVALID_INPUT');
    return this.store().transaction(reviewer.tenantId, false, async (session) => {
      const record = await this.load(session, actionId, true, reviewer.tenantId);
      if (record.actor.agentId === reviewer.approverId) throw new ActionError('FORBIDDEN');
      if (record.state !== 'pending' && !(record.state === 'approved' && decision === 'revoke')) {
        throw new ActionError('INVALID_STATE');
      }
      const { deadline } = await this.revalidate(session, record, decision, reviewer.approverId);
      const updated: ActionRecord = {
        ...record,
        state: decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'revoked',
        approverId: decision === 'approve' ? reviewer.approverId : record.approverId,
        expiresAt: deadline,
      };
      return transition(session, record, updated, reviewer.approverId);
    });
  }

  async execute(actor: Actor, actionId: string): Promise<ActionStatus> {
    const owner = parseActor(actor);
    return this.store().transaction(owner.tenantId, false, async (session) => {
      const record = await this.load(session, actionId, true, owner.tenantId);
      if (!ownedBy(record, owner)) throw new ActionError('NOT_FOUND');
      if (record.state === 'executed') return this.inspect(session, record);
      if (record.state !== 'approved' || !record.approverId)
        throw new ActionError('APPROVAL_REQUIRED');
      const { handler, deadline } = await this.revalidate(
        session,
        record,
        'execute',
        record.approverId,
      );
      // The row remains locked until commit. The business mutation and the receipt
      // roll back together even if writing the receipt or its audit event fails.
      const result = jsonObject(
        await handler.execute(
          {
            actor: { ...owner },
            policyVersion: record.policyVersion,
            actionId,
            input: jsonObject(record.input),
            approverId: record.approverId,
          },
          session.tx,
        ),
      );
      const updated: ActionRecord = { ...record, state: 'executed', expiresAt: deadline, result };
      if (deadline <= (await session.now())) throw new ActionError('EXPIRED');
      return transition(session, record, updated, owner.agentId);
    });
  }
}

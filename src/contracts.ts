export type JsonValue = string | number | boolean | null | JsonObject | JsonValue[];
export interface JsonObject {
  [key: string]: JsonValue;
}

export interface Actor {
  readonly tenantId: string;
  readonly principalId: string;
  readonly agentId: string;
  readonly grantId: string;
}
export interface Approver {
  readonly tenantId: string;
  readonly approverId: string;
}

/** SQL connection bound to this invocation. Do not commit or release it in a handler. */
export interface ActionTransaction {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    values?: unknown[],
  ): Promise<{ rows: Row[] }>;
}
export type MaybePromise<T> = T | Promise<T>;
export interface Invocation {
  readonly actor: Actor;
  readonly input: JsonObject;
}
export interface Execution extends Invocation {
  readonly policyVersion: string;
  readonly actionId: string;
  readonly approverId: string;
}
export interface Preview {
  /** Opaque domain revision. Lock or conditionally update that revision at execution. */
  readonly version: string;
  readonly summary: JsonObject;
}
export interface ActionDefinition {
  readonly name: string;
  readonly permission: string;
  readonly mode: 'read' | 'write';
  /** Validate and normalize. Throw for unknown fields or invalid values. */
  readonly parse: (input: JsonObject) => JsonObject;
}
export interface ReadAction {
  execute(context: Invocation, tx: ActionTransaction): MaybePromise<JsonObject>;
}
export interface WriteAction {
  preview(context: Invocation, tx: ActionTransaction): MaybePromise<Preview>;
  execute(context: Execution, tx: ActionTransaction): MaybePromise<JsonObject>;
}
export type ActionHandler = ReadAction | WriteAction;

export type Phase =
  | 'read'
  | 'propose'
  | 'review'
  | 'approve'
  | 'reject'
  | 'revoke'
  | 'execute'
  | 'inspect';
export interface PolicyCheck extends Invocation {
  readonly name: string;
  readonly permission: string;
  readonly phase: Phase;
  readonly actionId?: string;
  /** Human currently reviewing the action, or the original approver during execution. */
  readonly approverId?: string;
}
export type PolicyDecision =
  | false
  | {
      readonly allowed: true;
      /** Revision of grants and policies relevant to this action, stable across phases. */
      readonly version: string;
      /** Absolute Unix time in milliseconds. */
      readonly expiresAt?: number;
    };
export type ActionPolicy = (
  check: PolicyCheck,
  tx: ActionTransaction,
) => MaybePromise<PolicyDecision>;

export type StoredState = 'pending' | 'approved' | 'rejected' | 'revoked' | 'executed';
export type NextStep = 'review' | 'execute' | 'stop' | 'new_proposal' | 'inspect_result';
export interface ActionStatus {
  /** Workflow guidance only. The caller still needs authorization for the next step. */
  readonly next: NextStep;
  readonly actionId: string;
  readonly name: string;
  readonly state: StoredState | 'expired';
  readonly summary: JsonObject;
  readonly expiresAt: number;
  readonly result: JsonObject | null;
}
export interface ActionRecord extends Omit<ActionStatus, 'state' | 'next'> {
  readonly state: StoredState;
  readonly actor: Actor;
  readonly businessKey: string;
  readonly input: JsonObject;
  readonly digest: string;
  readonly previewDigest: string;
  readonly policyVersion: string;
  readonly approverId: string | null;
}
export interface ActionSession {
  readonly tx: ActionTransaction;
  now(): Promise<number>;
  find(actionId: string, lock: boolean): Promise<ActionRecord | undefined>;
  findByKey(name: string, key: string): Promise<ActionRecord | undefined>;
  /** A concurrent proposal may already own this key. Return the winning row. */
  insert(record: ActionRecord): Promise<ActionRecord>;
  transition(
    before: ActionRecord,
    after: ActionRecord,
    performedBy: string,
    deadlineMs: number,
  ): Promise<void>;
}
export interface ActionStore {
  transaction<T>(
    tenantId: string,
    readOnly: boolean,
    work: (session: ActionSession) => Promise<T>,
  ): Promise<T>;
}
export interface ActionsOptions {
  readonly store?: ActionStore;
  readonly authorize?: ActionPolicy;
  /** Maximum lifetime of a write proposal in milliseconds. Default 5 minutes. */
  readonly ttlMs?: number;
}

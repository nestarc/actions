import type {
  ActionHandler,
  ActionStatus,
  ActionsOptions,
  Actor,
  Approver,
  JsonObject,
} from '../core/contracts';
import { ActionsEngine } from '../core/engine';
import { registrationsFor } from './decorator';

// Subclasses may already have an engine field. A symbol also works through Nest proxies.
const engine = Symbol('ActionsService.engine');

/** Keep the public Nest provider and constructor independent of the internal registration API. */
export class ActionsService {
  private readonly [engine]: ActionsEngine;

  constructor(handlers: readonly ActionHandler[], options: ActionsOptions) {
    this[engine] = new ActionsEngine(registrationsFor(handlers), options);
  }

  /** For trusted server-side discovery. Never grant access from this list. */
  list(): readonly string[] {
    return this[engine].list();
  }

  read(actor: Actor, name: string, data: JsonObject): Promise<JsonObject> {
    return this[engine].read(actor, name, data);
  }

  propose(
    actor: Actor,
    name: string,
    businessKey: string,
    data: JsonObject,
  ): Promise<ActionStatus> {
    return this[engine].propose(actor, name, businessKey, data);
  }

  get(actor: Actor, actionId: string): Promise<ActionStatus> {
    return this[engine].get(actor, actionId);
  }

  /** Authenticate the reviewer independently of any agent-accessible tool. */
  review(human: Approver, actionId: string): Promise<ActionStatus> {
    return this[engine].review(human, actionId);
  }

  decide(
    human: Approver,
    actionId: string,
    decision: 'approve' | 'reject' | 'revoke',
  ): Promise<ActionStatus> {
    return this[engine].decide(human, actionId, decision);
  }

  execute(actor: Actor, actionId: string): Promise<ActionStatus> {
    return this[engine].execute(actor, actionId);
  }
}

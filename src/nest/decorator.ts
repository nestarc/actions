import { Injectable } from '@nestjs/common';
import type { ActionDefinition, ActionHandler } from '../core/contracts';
import type { ActionRegistration } from '../core/registry';
import { ActionError } from '../core/errors';

const definitions = new WeakMap<Function, ActionDefinition>();

/** Decorate a Nest provider and explicitly register its class in ActionsModule. */
export function Action(definition: ActionDefinition): ClassDecorator {
  return (target) => {
    if (definitions.has(target)) throw new ActionError('INVALID_CONFIGURATION');
    definitions.set(target, Object.freeze({ ...definition }));
    Injectable()(target);
  };
}

// Let the registry validate each handler before resolving the next decorator.
export function* registrationsFor(
  handlers: readonly ActionHandler[],
): Iterable<ActionRegistration> {
  for (const handler of handlers) {
    const definition = definitions.get(handler?.constructor);
    if (!definition) throw new ActionError('INVALID_CONFIGURATION');
    yield { definition, handler };
  }
}

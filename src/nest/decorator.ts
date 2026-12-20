import { Injectable } from '@nestjs/common';
import type { ActionDefinition, ActionHandler } from '../contracts';
import type { ActionRegistration } from '../core/registry';
import { ActionError } from '../errors';

const definitions = new WeakMap<Function, ActionDefinition>();

/** Decorate a Nest provider and explicitly register its class in ActionsModule. */
export function Action(definition: ActionDefinition): ClassDecorator {
  return (target) => {
    if (definitions.has(target)) throw new ActionError('INVALID_CONFIGURATION');
    definitions.set(target, Object.freeze({ ...definition }));
    Injectable()(target);
  };
}

export function registrationFor(handler: ActionHandler): ActionRegistration {
  const definition = definitions.get(handler?.constructor);
  if (!definition) throw new ActionError('INVALID_CONFIGURATION');
  return { definition, handler };
}

import { Injectable } from '@nestjs/common';
import type { ActionDefinition, ActionHandler, ReadAction, WriteAction } from './contracts';
import { ActionError } from './errors';
import { identifier } from './validation';

const definitions = new WeakMap<Function, ActionDefinition>();

/** Decorate a Nest provider and explicitly register its class in ActionsModule. */
export function Action(definition: ActionDefinition): ClassDecorator {
  return (target) => {
    if (definitions.has(target)) throw new ActionError('INVALID_CONFIGURATION');
    definitions.set(target, Object.freeze({ ...definition }));
    Injectable()(target);
  };
}

type Entry = { definition: ActionDefinition } & (
  | { mode: 'read'; handler: ReadAction }
  | { mode: 'write'; handler: WriteAction }
);

export class Registry {
  private readonly entries = new Map<string, Entry>();
  constructor(handlers: readonly ActionHandler[]) {
    for (const handler of handlers) {
      const definition = definitions.get(handler.constructor);
      if (
        !definition ||
        typeof definition.parse !== 'function' ||
        typeof handler.execute !== 'function' ||
        this.entries.has(definition.name)
      ) {
        throw new ActionError('INVALID_CONFIGURATION');
      }
      identifier(definition.name);
      identifier(definition.permission);
      if (definition.mode === 'read' && !('preview' in handler)) {
        this.entries.set(definition.name, { mode: 'read', definition, handler });
      } else if (
        definition.mode === 'write' &&
        'preview' in handler &&
        typeof handler.preview === 'function'
      ) {
        this.entries.set(definition.name, { mode: 'write', definition, handler });
      } else {
        throw new ActionError('INVALID_CONFIGURATION');
      }
    }
  }
  list(): readonly string[] {
    return [...this.entries.keys()];
  }
  get(name: string): Entry {
    const entry = this.entries.get(name);
    if (!entry) throw new ActionError('UNKNOWN_ACTION');
    return entry;
  }
}

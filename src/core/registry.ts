import type { ActionDefinition, ReadAction, WriteAction } from './contracts';
import { ActionError } from './errors';
import { identifier } from './validation';

export interface ActionRegistration {
  readonly definition: ActionDefinition;
  readonly handler: (ReadAction & { readonly preview?: never }) | WriteAction;
}

type Entry = { definition: ActionDefinition } & (
  | { mode: 'read'; handler: ReadAction }
  | { mode: 'write'; handler: WriteAction }
);

export class Registry {
  private readonly entries = new Map<string, Entry>();
  constructor(actions: Iterable<ActionRegistration>) {
    for (const action of actions) {
      const source = action?.definition;
      if (!source) throw new ActionError('INVALID_CONFIGURATION');
      const definition = Object.freeze({ ...source });
      const handler = action.handler;
      if (
        typeof definition.parse !== 'function' ||
        typeof handler?.execute !== 'function' ||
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

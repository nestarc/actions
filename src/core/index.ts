import type { ActionsOptions } from './contracts';
import { ActionsEngine } from './engine';
import type { ActionRegistration } from './registry';

export type * from './contracts';
export type { ActionRegistration } from './registry';
export { ActionError, type ActionErrorCode } from './errors';
export { describeActionFailure, type ActionFailure } from './outcome';

/** Internal entry point for hosts that register handlers without a DI container. */
export function createActions(
  options: ActionsOptions & { readonly actions: readonly ActionRegistration[] },
) {
  return new ActionsEngine(options.actions, options);
}

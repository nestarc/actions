import type { ActionHandler, ActionsOptions } from './core/contracts';
import { ActionsEngine } from './core/engine';
import { registrationFor } from './nest/decorator';

export class ActionsService extends ActionsEngine {
  constructor(handlers: readonly ActionHandler[], options: ActionsOptions) {
    super(handlers.map(registrationFor), options);
  }
}

import { Module, type DynamicModule, type ModuleMetadata, type Type } from '@nestjs/common';
import type { ActionHandler, ActionsOptions } from '../core/contracts';
import { ActionsService } from './service';

export interface ActionsModuleOptions extends ActionsOptions {
  readonly actions: readonly Type<ActionHandler>[];
  readonly imports?: NonNullable<ModuleMetadata['imports']>;
  readonly providers?: NonNullable<ModuleMetadata['providers']>;
}

@Module({})
export class ActionsModule {
  static register(options: ActionsModuleOptions): DynamicModule {
    const actions = [...options.actions];
    return {
      module: ActionsModule,
      imports: options.imports ?? [],
      providers: [
        ...(options.providers ?? []),
        ...actions,
        {
          provide: ActionsService,
          inject: actions,
          useFactory: (...handlers: ActionHandler[]) => new ActionsService(handlers, options),
        },
      ],
      exports: [ActionsService],
    };
  }
}

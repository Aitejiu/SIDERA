import {
  createCatalogModule,
  type CatalogModule,
  type CatalogService
} from '@workbench/catalog';
import { createChatModule, type ChatModule, type ChatService } from '@workbench/chat';
import {
  createRuntimeModule,
  type RuntimeAdapter,
  type RuntimeExecutionGateway,
  type RuntimeModule
} from '@workbench/runtime';

export interface WorkbenchModules {
  readonly runtime: RuntimeModule;
  readonly catalog: CatalogModule;
  readonly chat: ChatModule;
}

export interface CreateWorkbenchModulesOptions {
  readonly runtimeAdapters?: readonly RuntimeAdapter[];
  readonly runtimeExecutionGateway?: RuntimeExecutionGateway;
  readonly catalogService?: CatalogService;
  readonly chatService?: ChatService;
}

/**
 * Product composition seam. A headless host may instead import the Catalog and
 * Runtime packages directly; nothing here is required for those modules to work.
 */
export function createWorkbenchModules(
  options: CreateWorkbenchModulesOptions = {}
): WorkbenchModules {
  return {
    runtime: createRuntimeModule({
      adapters: options.runtimeAdapters,
      executionGateway: options.runtimeExecutionGateway
    }),
    catalog: createCatalogModule({ service: options.catalogService }),
    chat: createChatModule({ service: options.chatService })
  };
}

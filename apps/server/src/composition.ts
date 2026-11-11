import {
  createCatalogModule,
  LocalOwnerSecretAuthorizer,
  MacOSKeychainSecretStore,
  type CatalogDatabase,
  type CatalogModule,
  type CatalogService,
  type SecretAuthorizer,
  type SecretStore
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
  readonly catalogDatabase?: CatalogDatabase;
  readonly catalogSecretStore?: SecretStore;
  readonly catalogAuthorizer?: SecretAuthorizer;
  readonly chatService?: ChatService;
}

/**
 * Product composition seam. A headless host may instead import the Catalog and
 * Runtime packages directly; nothing here is required for those modules to work.
 */
export function createWorkbenchModules(
  options: CreateWorkbenchModulesOptions = {}
): WorkbenchModules {
  const runtime = createRuntimeModule({
    adapters: options.runtimeAdapters,
    executionGateway: options.runtimeExecutionGateway
  });

  const catalog = options.catalogService
    ? createCatalogModule({ service: options.catalogService })
    : options.catalogDatabase
      ? createCatalogModule({
          database: options.catalogDatabase,
          secretStore: options.catalogSecretStore ?? new MacOSKeychainSecretStore(),
          authorizer: options.catalogAuthorizer ?? new LocalOwnerSecretAuthorizer(),
          runtimeDescriptions: () => runtime.registry.list()
        })
      : createCatalogModule();

  return {
    runtime,
    catalog,
    chat: createChatModule({ service: options.chatService })
  };
}

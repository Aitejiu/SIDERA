import {
  createCatalogModule,
  LinuxSecretServiceSecretStore,
  LocalOwnerResourceAuthorizer,
  LocalOwnerSecretAuthorizer,
  MacOSKeychainSecretStore,
  type CatalogDatabase,
  type CatalogModule,
  type CatalogService,
  type LocalCredentialSource,
  type ResourceAuthorizer,
  type SecretAuthorizer,
  type SecretStore
} from '@workbench/catalog';
import {
  createChatModule,
  type ChatDatabase,
  type ChatModule,
  type ChatService
} from '@workbench/chat';
import {
  createRuntimeModule,
  LocalOwnerRuntimeAuthorizer,
  type RuntimeAdapter,
  type RuntimeAuthorizer,
  type RuntimeDatabase,
  type RuntimeExecutionGateway,
  type RuntimeModule,
  type RuntimeSecretReader
} from '@workbench/runtime';

export interface WorkbenchModules {
  readonly runtime: RuntimeModule;
  readonly catalog: CatalogModule;
  readonly chat: ChatModule;
}

export interface CreateWorkbenchModulesOptions {
  readonly runtimeAdapters?: readonly RuntimeAdapter[];
  readonly runtimeExecutionGateway?: RuntimeExecutionGateway;
  readonly runtimeDatabase?: RuntimeDatabase;
  readonly runtimeDataRoot?: string;
  readonly runtimeSecretReader?: RuntimeSecretReader;
  readonly runtimeAuthorizer?: RuntimeAuthorizer;
  readonly runtimeProbeVersion?: (executablePath: string) => Promise<string>;
  readonly catalogService?: CatalogService;
  readonly catalogDatabase?: CatalogDatabase;
  readonly catalogSecretStore?: SecretStore;
  /** Explicit local source; omitted keeps legacy macos for injected stores. */
  readonly catalogLocalCredentialSource?: LocalCredentialSource;
  readonly catalogAuthorizer?: SecretAuthorizer;
  readonly catalogResourceRoot?: string;
  readonly catalogResourceAuthorizer?: ResourceAuthorizer;
  readonly chatService?: ChatService;
  readonly chatDatabase?: ChatDatabase;
  readonly chatDefaultWorkspaceDirectory?: string;
  readonly chatPollIntervalMs?: number;
}

/**
 * Product composition seam. A headless host may instead import the Catalog and
 * Runtime packages directly; nothing here is required for those modules to work.
 */
export function createWorkbenchModules(
  options: CreateWorkbenchModulesOptions = {}
): WorkbenchModules {
  let catalogModule: CatalogModule | undefined;
  const secretReader: RuntimeSecretReader =
    options.runtimeSecretReader ??
    ({
      async read(context, credentialId) {
        if (!catalogModule) {
          throw new Error('Catalog secret reader is not composed yet.');
        }
        const result = await catalogModule.secrets.readWithVersion(
          {
            actor: 'local-owner',
            purpose:
              context.purpose === 'mcp'
                ? 'mcp'
                : context.purpose === 'credential-check'
                  ? 'credential-check'
                  : 'execution',
            ...(context.scopeId === undefined ? {} : { scopeId: context.scopeId }),
            ...(context.roleRevision === undefined ? {} : { roleRevision: context.roleRevision }),
            ...(context.resourceRef === undefined ? {} : { resourceRef: context.resourceRef })
          },
          { credentialId }
        );
        return {
          credentialId: result.credentialId,
          version: result.version,
          value: result.value
        };
      }
    } satisfies RuntimeSecretReader);

  const runtime = createRuntimeModule({
    adapters: options.runtimeAdapters,
    executionGateway: options.runtimeExecutionGateway,
    ...(options.runtimeDatabase === undefined
      ? {}
      : { database: options.runtimeDatabase }),
    ...(options.runtimeDataRoot === undefined ? {} : { dataRoot: options.runtimeDataRoot }),
    ...(options.runtimeProbeVersion === undefined
      ? {}
      : { probeVersion: options.runtimeProbeVersion }),
    secretReader,
    authorizer: options.runtimeAuthorizer ?? new LocalOwnerRuntimeAuthorizer()
  });

  const platformLocalSource: LocalCredentialSource =
    process.platform === 'linux' ? 'linux_secret_service' : 'macos_keychain';
  const localCredentialSource =
    options.catalogLocalCredentialSource ??
    (options.catalogSecretStore === undefined ? platformLocalSource : 'macos_keychain');
  const catalogSecretStore =
    options.catalogSecretStore ??
    (localCredentialSource === 'linux_secret_service'
      ? new LinuxSecretServiceSecretStore()
      : new MacOSKeychainSecretStore());

  const catalog = options.catalogService
    ? createCatalogModule({ service: options.catalogService })
    : options.catalogDatabase
      ? createCatalogModule({
          database: options.catalogDatabase,
          secretStore: catalogSecretStore,
          localCredentialSource,
          authorizer: options.catalogAuthorizer ?? new LocalOwnerSecretAuthorizer(),
          resourceAuthorizer:
            options.catalogResourceAuthorizer ?? new LocalOwnerResourceAuthorizer(),
          ...(options.catalogResourceRoot === undefined
            ? {}
            : { resourceRoot: options.catalogResourceRoot }),
          runtimeDescriptions: () => runtime.registry.list()
        })
      : createCatalogModule();
  catalogModule = catalog;

  return {
    runtime,
    catalog,
    chat: createChatModule({
      ...(options.chatService === undefined ? {} : { service: options.chatService }),
      ...(options.chatDatabase === undefined ? {} : { database: options.chatDatabase }),
      ...(options.chatDatabase === undefined
        ? {}
        : { catalog: catalog.service, runtime: runtime.executions }),
      ...(options.chatDefaultWorkspaceDirectory === undefined
        ? {}
        : { defaultWorkspaceDirectory: options.chatDefaultWorkspaceDirectory }),
      ...(options.chatPollIntervalMs === undefined
        ? {}
        : { pollIntervalMs: options.chatPollIntervalMs })
    })
  };
}

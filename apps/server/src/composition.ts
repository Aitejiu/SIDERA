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
} from '@sidera/catalog';
import {
  createChatModule,
  type ChatCallerEnvironmentProvider,
  type ChatDatabase,
  type ChatImageCapability,
  type ChatModule,
  type ChatService,
  type ChatSummary,
  type ChatTitleSummarizer
} from '@sidera/chat';
import {
  createRuntimeModule,
  LocalOwnerRuntimeAuthorizer,
  type HerdrCoreTransport,
  type OarRuntimeAdapter,
  type RuntimeAdapter,
  type RuntimeAuthorizer,
  type RuntimeDatabase,
  type RuntimeDiscoveryService,
  type RuntimeExecutionGateway,
  type RuntimeModule,
  type RuntimeNativeHistoricalUsageOptions,
  type RuntimeResourceReader,
  type RuntimeSecretReader
} from '@sidera/runtime';

import { MemoryConnectionService, isManagedMemorySummary } from './memory/connections.js';
import { MemoryConnectionError } from './memory/errors.js';
import type { MemoryEngine } from './memory/engine.js';
import { createRuntimeChatTitleSummarizer } from './title-summarizer.js';

export interface SideraModules {
  readonly runtime: RuntimeModule;
  readonly catalog: CatalogModule;
  readonly chat: ChatModule;
  readonly memoryConnections?: MemoryConnectionService;
  readonly titleSummarizer?: ChatTitleSummarizer;
}

export interface CreateSideraModulesOptions {
  readonly runtimeAdapters?: readonly RuntimeAdapter[];
  readonly runtimeDiscovery?: RuntimeDiscoveryService;
  readonly runtimeExecutionGateway?: RuntimeExecutionGateway;
  readonly runtimeDatabase?: RuntimeDatabase;
  readonly runtimeDataRoot?: string;
  readonly runtimeSecretReader?: RuntimeSecretReader;
  readonly runtimeResourceReader?: RuntimeResourceReader;
  readonly runtimeAuthorizer?: RuntimeAuthorizer;
  readonly runtimeProbeVersion?: (executablePath: string, kind?: string) => Promise<string>;
  readonly runtimeNativeHistoricalUsage?: RuntimeNativeHistoricalUsageOptions;
  readonly runtimeNativeDataDirectory?: string;
  readonly runtimeNativeProviderDefinitions?: Readonly<Record<string, unknown>>;
  readonly runtimeCodexHomeDirectory?: string;
  readonly runtimeCodexEnvironment?: Readonly<Record<string, string>>;
  readonly runtimeClaudeConfigDirectory?: string;
  readonly runtimeClaudeEnvironment?: Readonly<Record<string, string>>;
  readonly runtimePiAgentDirectory?: string;
  readonly runtimePiEnvironment?: Readonly<Record<string, string>>;
  readonly runtimeEnvironmentOverrides?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly runtimeOarAdapter?: OarRuntimeAdapter;
  readonly runtimeHerdrCoreExecutablePath?: string | null;
  readonly runtimeInteractiveTerminalTransport?: HerdrCoreTransport;
  readonly runtimeInteractiveTerminalLeaseGraceMs?: number;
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
  readonly chatProjectRoots?: readonly string[];
  readonly chatAdditionalProjectRoots?: () => readonly string[];
  readonly showProjectRootsInComposer?: boolean;
  readonly chatAttachmentsDirectory?: string;
  readonly chatImageCapability?: (
    request: import('@sidera/chat').ChatImageCapabilityRequest
  ) => Promise<ChatImageCapability>;
  readonly chatPollIntervalMs?: number;
  readonly chatCallerEnvironmentProvider?: ChatCallerEnvironmentProvider;
  /** Optional override for background Codex-style chat title summarization (`null` disables, `'runtime'` forces the built-in runtime summarizer even with test runtime seams). */
  readonly chatTitleSummarizer?: ChatTitleSummarizer | 'runtime' | null;
  /** Optional observer invoked when chat metadata/title changes (e.g. background auto-summary). */
  readonly chatOnSummaryChanged?: (chat: ChatSummary, reason: string) => void;
  /** Product-owned mutable memory root; omitted leaves managed memory unavailable. */
  readonly memoryConnectionsRoot?: string;
  readonly memoryEngine?: () => MemoryEngine;
}

/**
 * Product composition seam. A headless host may instead import the Catalog and
 * Runtime packages directly; nothing here is required for those modules to work.
 */
export function createSideraModules(
  options: CreateSideraModulesOptions = {}
): SideraModules {
  let catalogModule: CatalogModule | undefined;
  let memoryConnections: MemoryConnectionService | undefined;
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

  const resourceReader: RuntimeResourceReader =
    options.runtimeResourceReader ??
    ({
      async read(context, selection) {
        if (!catalogModule) {
          throw new Error('Catalog resource reader is not composed yet.');
        }
        const skills = [];
        for (const pin of selection.skills) {
          const resourceRef = { resourceId: pin.resourceId!, revision: pin.revision! };
          const body = await catalogModule.service.readResourcePackage(resourceRef, {
            actor: 'local-owner',
            action: 'execute',
            runtimeId: context.runtimeId,
            scopeId: context.scopeId,
            roleId: context.scopeId,
            roleRevision: context.roleRevision,
            resourceRef
          });
          if (!('files' in body)) {
            throw new Error('Catalog returned a non-Skill body for a Skill pin.');
          }
          skills.push({ pin, package: body });
        }
        const mcp = [];
        for (const pin of selection.mcp) {
          const resourceRef = { resourceId: pin.resourceId!, revision: pin.revision! };
          const body = await catalogModule.service.readResourcePackage(resourceRef, {
            actor: 'local-owner',
            action: 'execute',
            runtimeId: context.runtimeId,
            scopeId: context.scopeId,
            roleId: context.scopeId,
            roleRevision: context.roleRevision,
            resourceRef
          });
          if (!('definition' in body)) {
            throw new Error('Catalog returned a non-MCP body for an MCP pin.');
          }
          if (catalogModule === undefined) {
            throw new MemoryConnectionError('memory_host_unavailable', 'Catalog is unavailable for a managed memory pin.');
          }
          const summary = await catalogModule.service.getResource({
            resourceId: pin.resourceId!,
            revision: pin.revision!
          });
          if (isManagedMemorySummary(summary)) {
            if (memoryConnections === undefined) {
              throw new MemoryConnectionError('memory_host_unavailable', 'Managed memory is unavailable on this host.');
            }
            await memoryConnections.assertRuntimeDefinition({ summary, definition: body });
          }
          mcp.push({ pin, definition: body });
        }
        return { skills, mcp };
      }
    } satisfies RuntimeResourceReader);

  const runtime = createRuntimeModule({
    adapters: options.runtimeAdapters,
    ...(options.runtimeDiscovery === undefined ? {} : { discovery: options.runtimeDiscovery }),
    executionGateway: options.runtimeExecutionGateway,
    ...(options.runtimeDatabase === undefined
      ? {}
      : { database: options.runtimeDatabase }),
    ...(options.runtimeDataRoot === undefined ? {} : { dataRoot: options.runtimeDataRoot }),
    ...(options.runtimeProbeVersion === undefined
      ? {}
      : { probeVersion: options.runtimeProbeVersion }),
    ...(options.runtimeNativeHistoricalUsage === undefined
      ? {}
      : { nativeHistoricalUsage: options.runtimeNativeHistoricalUsage }),
    ...(options.runtimeNativeDataDirectory === undefined
      ? {}
      : { nativeDataDirectory: options.runtimeNativeDataDirectory }),
    ...(options.runtimeNativeProviderDefinitions === undefined
      ? {}
      : { nativeProviderDefinitions: options.runtimeNativeProviderDefinitions }),
    ...(options.runtimeCodexHomeDirectory === undefined
      ? {}
      : { codexHomeDirectory: options.runtimeCodexHomeDirectory }),
    ...(options.runtimeCodexEnvironment === undefined
      ? {}
      : { codexEnvironment: options.runtimeCodexEnvironment }),
    ...(options.runtimeClaudeConfigDirectory === undefined
      ? {}
      : { claudeConfigDirectory: options.runtimeClaudeConfigDirectory }),
    ...(options.runtimeClaudeEnvironment === undefined
      ? {}
      : { claudeEnvironment: options.runtimeClaudeEnvironment }),
    ...(options.runtimePiAgentDirectory === undefined
      ? {}
      : { piAgentDirectory: options.runtimePiAgentDirectory }),
    ...(options.runtimePiEnvironment === undefined
      ? {}
      : { piEnvironment: options.runtimePiEnvironment }),
    ...(options.runtimeEnvironmentOverrides === undefined
      ? {}
      : { runtimeEnvironmentOverrides: options.runtimeEnvironmentOverrides }),
    ...(options.runtimeOarAdapter === undefined
      ? {}
      : { oarAdapter: options.runtimeOarAdapter }),
    ...(options.runtimeHerdrCoreExecutablePath === undefined
      ? {}
      : { herdrCoreExecutablePath: options.runtimeHerdrCoreExecutablePath }),
    ...(options.runtimeInteractiveTerminalTransport === undefined
      ? {}
      : { interactiveTerminalTransport: options.runtimeInteractiveTerminalTransport }),
    ...(options.runtimeInteractiveTerminalLeaseGraceMs === undefined
      ? {}
      : { interactiveTerminalLeaseGraceMs: options.runtimeInteractiveTerminalLeaseGraceMs }),
    secretReader,
    resourceReader,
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
  if (options.memoryConnectionsRoot !== undefined) {
    memoryConnections = new MemoryConnectionService({
      catalog,
      root: options.memoryConnectionsRoot,
      ...(options.memoryEngine === undefined ? {} : { resolveEngine: options.memoryEngine })
    });
  }

  const titleSummarizer: ChatTitleSummarizer | undefined =
    options.chatTitleSummarizer === null
      ? undefined
      : options.chatTitleSummarizer === 'runtime'
        ? options.chatDatabase !== undefined
          ? createRuntimeChatTitleSummarizer({
              catalog: catalog.service,
              runtime
            })
          : undefined
        : options.chatTitleSummarizer ??
          (options.chatDatabase !== undefined &&
          options.runtimeExecutionGateway === undefined &&
          options.runtimeOarAdapter === undefined
            ? createRuntimeChatTitleSummarizer({
                catalog: catalog.service,
                runtime
              })
            : undefined);

  return {
    runtime,
    catalog,
    ...(memoryConnections === undefined ? {} : { memoryConnections }),
    ...(titleSummarizer === undefined ? {} : { titleSummarizer }),
    chat: createChatModule({
      ...(options.chatImageCapability === undefined
        ? {
            imageCapability: async (request: import('@sidera/chat').ChatImageCapabilityRequest) => {
              try {
                const installation = await runtime.installations.describe(
                  request.runtimeId
                );
                if (installation.capabilities.execution?.status !== 'supported') {
                  return 'unsupported' as const;
                }
                const imagesCap = installation.capabilities.execution?.constraints?.images;
                if (imagesCap !== true) {
                  return 'unsupported' as const;
                }
                if (installation.kind === 'pi') {
                  const status = await runtime.nativeStatus.inspect({
                    runtimeId: request.runtimeId,
                    providerId: request.providerId
                  });
                  const model = status.models.find(
                    (candidate) =>
                      candidate.providerId === request.providerId &&
                      candidate.modelId === request.modelId
                  );
                  if (model?.input === undefined) return 'unknown' as const;
                  return model.input.includes('image')
                    ? ('supported' as const)
                    : ('unsupported' as const);
                }
                try {
                  const status = await runtime.nativeStatus.inspect({
                    runtimeId: request.runtimeId,
                    providerId: request.providerId
                  });
                  const model = status.models.find(
                    (candidate) =>
                      candidate.providerId === request.providerId &&
                      candidate.modelId === request.modelId
                  );
                  if (model?.input !== undefined) {
                    return model.input.includes('image')
                      ? ('supported' as const)
                      : ('unsupported' as const);
                  }
                } catch {
                  // Fall back to runtime-level capability when model-level input metadata is unavailable.
                }
                return 'supported' as const;
              } catch {
                return 'unknown' as const;
              }
            }
          }
        : { imageCapability: options.chatImageCapability }),
      ...(options.chatService === undefined ? {} : { service: options.chatService }),
      ...(options.chatDatabase === undefined ? {} : { database: options.chatDatabase }),
      ...(options.chatDatabase === undefined
        ? {}
        : { catalog: catalog.service, runtime: runtime.executions }),
      ...(options.chatDefaultWorkspaceDirectory === undefined
        ? {}
        : { defaultWorkspaceDirectory: options.chatDefaultWorkspaceDirectory }),
      ...(options.chatProjectRoots === undefined
        ? {}
        : { projectRoots: options.chatProjectRoots }),
      ...(options.chatAdditionalProjectRoots === undefined
        ? {}
        : { additionalProjectRoots: options.chatAdditionalProjectRoots }),
      ...(options.showProjectRootsInComposer === undefined
        ? {}
        : { showProjectRootsInComposer: options.showProjectRootsInComposer }),
      ...(options.chatAttachmentsDirectory === undefined
        ? {}
        : { attachmentsDirectory: options.chatAttachmentsDirectory }),
      ...(options.chatPollIntervalMs === undefined
        ? {}
        : { pollIntervalMs: options.chatPollIntervalMs }),
      ...(options.chatCallerEnvironmentProvider === undefined
        ? {}
        : { callerEnvironmentProvider: options.chatCallerEnvironmentProvider }),
      ...(titleSummarizer === undefined ? {} : { titleSummarizer }),
      ...(options.chatOnSummaryChanged === undefined
        ? {}
        : { onChatSummaryChanged: options.chatOnSummaryChanged })
    })
  };
}

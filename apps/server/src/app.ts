import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

import fastifyStatic from '@fastify/static';
import Fastify, {
  type FastifyInstance,
  type FastifyServerOptions
} from 'fastify';

import {
  CatalogModuleError,
  catalogMigrations,
  type CatalogDatabase,
  type CatalogService,
  type SecretAuthorizer,
  type SecretStore
} from '@sidera/catalog';
import {
  ChatModuleError,
  chatMigrations,
  type ChatDatabase,
  type ChatTitleSummarizer
} from '@sidera/chat';
import {
  DEFAULT_NATIVE_USAGE_CACHE_WINDOW_DAYS,
  NATIVE_HISTORICAL_USAGE_KINDS,
  runtimeMigrations,
  RuntimeModuleError,
  SIDERA_CONTRACT_VERSION,
  type HerdrCoreTransport,
  type OarRuntimeAdapter,
  type RuntimeAdapter,
  type RuntimeDatabase,
  type RuntimeDiscoveryService,
  type RuntimeExecutionGateway,
  type RuntimeInstallation,
  type RuntimeModule,
  type RuntimeNativeHistoricalUsageOptions
} from '@sidera/runtime';

import { createSideraModules, type SideraModules } from './composition.js';
import {
  NO_CACHE_CONTROL,
  registerHttpCompression,
  resolveStaticCacheControl
} from './http-compression.js';
import {
  RemoteAccessManager,
  SERVER_REMOTE_ACCESS_MIGRATIONS,
  normalizeWildcardToLoopback,
  registerRemoteAccessRoutes,
  registerRequestAccessGuard,
  type KeepAwakeSpawner
} from './remote-access/index.js';
import {
  FederationCoordinator,
  HttpPeerTransportAdapter,
  PeerTransportSelector,
  SERVER_FEDERATION_MIGRATIONS,
  registerFederationRoutes,
  type FederationFrame,
  type PeerEndpointCandidate,
  type PeerTransportPort
} from './federation/index.js';
import { WorkspaceRootRegistry } from './workspace-root-registry.js';
import type { SystemPathPicker } from './system-path-picker.js';
import {
  PeerTransferService,
  registerPeerTransferRoutes,
  type SshRunner
} from './peer-transfer/index.js';
import { catalogErrorStatus, registerCatalogRoutes, sendCatalogError } from './routes/catalog.js';
import { registerAgentBuilderRoutes } from './routes/agent-builder.js';
import { registerRuntimeRoutes, runtimeErrorStatus } from './routes/runtimes.js';
import { createHostRuntimeUpdater, type RuntimeUpdater } from './runtime-updater.js';
import {
  createRuntimeUsageAnalyticsService,
  type RuntimeUsageAnalytics
} from './runtime-usage-analytics/index.js';
import { UnavailableLoginHost, type LoginHostLauncher } from './login-host.js';
import { registerExecutionRoutes } from './routes/executions.js';
import {
  interactiveTerminalErrorStatus,
  registerInteractiveTerminalRoutes,
  type InteractiveTerminalStreamController
} from './routes/interactive-terminals.js';
import {
  registerChatAttachmentUploadParser,
  registerChatRoutes,
  sendChatError
} from './routes/chats.js';
import { registerChatWorkspaceRoutes } from './routes/chat-workspace.js';
import {
  registerWorkspaceTerminalRoutes,
  type WorkspaceTerminalStreamController
} from './routes/workspace-terminals.js';
import {
  WorkspaceInspectorError,
  resolveChatAuthorizedTarget,
  verifyResolvedChatTargetIdentity
} from './workspace-inspector.js';
import {
  WorkspaceTerminalError,
  WorkspaceTerminalManager,
  type PtySpawner,
  type WorkspaceTerminalDirectoryResolver
} from './workspace-terminal/index.js';
import { registerMemoryConnectionRoutes } from './routes/memory-connections.js';
import {
  registerSkillImportRoutes,
  type HostSkillDirectoryInput
} from './routes/skills-import.js';
import { CliAuthManager, CliHttpError } from './cli/auth.js';
import {
  DispatchCoordinator,
  inspectPrimaryMainBranchWorktree,
  SERVER_CLI_MIGRATIONS
} from './cli/dispatch-coordinator.js';
import {
  isLoopbackHttpUrl,
  safeRemoveRuntimeEndpoint,
  writeRuntimeEndpointArtifacts
} from './cli/endpoint.js';
import { UiEventBus } from './cli/ui-events.js';
import { WorktreeManager } from './cli/worktree-manager.js';
import { registerCliRoutes } from './routes/cli.js';
import { registerTaskSpaceRoutes } from './routes/task-space.js';
import { registerUiEventRoutes } from './routes/ui-events.js';
import { registerMcpProbeRoutes } from './routes/mcp-probe.js';
import {
  createServerTaskExecutionBridge,
  SERVER_TASK_SPACE_MIGRATIONS,
  TaskConversationRetriever,
  TaskSpaceCoordinator,
  TaskSpaceError,
  TaskSpaceStore
} from './task-space/index.js';
import { MemoryConnectionError } from './memory/errors.js';
import { acquireServiceLock, type ServiceLock } from './storage/lock.js';
import { openDatabase, type DatabaseHandle } from './storage/database.js';

export const SERVICE_NAME = 'sidera';
export const SERVICE_VERSION = '0.1.0';

export interface CreateSideraAppOptions {
  readonly dataDir: string;
  readonly webDistDir?: string;
  readonly logger?: FastifyServerOptions['logger'];
  readonly modules?: SideraModules;
  readonly runtimeAdapters?: readonly RuntimeAdapter[];
  readonly runtimeDiscovery?: RuntimeDiscoveryService;
  readonly runtimeExecutionGateway?: RuntimeExecutionGateway;
  readonly runtimeProbeVersion?: (executablePath: string, kind?: string) => Promise<string>;
  readonly runtimeNativeHistoricalUsage?: RuntimeNativeHistoricalUsageOptions;
  /** Non-blocking runtime auto-sync on start; defaults to false here (true in launchSidera). */
  readonly autoSyncRuntimesOnStart?: boolean;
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
  readonly runtimeLoginHost?: LoginHostLauncher;
  readonly runtimeUpdater?: RuntimeUpdater;
  readonly catalogService?: CatalogService;
  readonly catalogSecretStore?: SecretStore;
  readonly catalogAuthorizer?: SecretAuthorizer;
  readonly chatPollIntervalMs?: number;
  /** Host-approved roots for chat project text references. */
  readonly projectRoots?: readonly string[];
  /** CLI/desktop host opt-in: authorize os.homedir() as the initial root. */
  readonly defaultHomeProjectRoot?: boolean;
  /** CLI/desktop host opt-in: persist native-picker roots in the data dir. */
  readonly persistUserWorkspaceRoots?: boolean;
  /** Explicit SIDERA_PROJECT_ROOT sandbox; dynamic authorization cannot escape it. */
  readonly strictProjectRoots?: boolean;
  /** Injected native picker for tests/automation; defaults to the OS picker. */
  readonly systemPathPicker?: SystemPathPicker;
  /** Opt-in disclosure of configured roots in the composer; default off. */
  readonly showProjectRootsInComposer?: boolean;
  readonly chatAttachmentsDirectory?: string;
  /** Read-only host skill roots for the one-click import discovery. */
  readonly hostSkillDirectories?: readonly HostSkillDirectoryInput[];
  /** Test seam for DispatchCoordinator coalescing quiet window (defaults to 2000ms). */
  readonly dispatchQuietWindowMs?: number;
  /** Optional override for background Codex-style chat title summarization (`null` disables, `'runtime'` forces built-in runtime summarizer). */
  readonly chatTitleSummarizer?: ChatTitleSummarizer | 'runtime' | null;
  /** Optional PTY spawner seam for isolated workspace terminal tests. */
  readonly workspaceTerminalSpawner?: PtySpawner;
  /** Explicitly enable remote device-pairing access on startup (persists `remote_enabled = 1`). */
  readonly remoteAccessEnabled?: boolean;
  /** Optional `caffeinate` spawner seam for isolated keep-awake controller tests. */
  readonly keepAwakeSpawner?: KeepAwakeSpawner;
  /** Optional Hub URL for auto-connecting federation uplink on listen. */
  readonly hubUrl?: string;
  /** Optional one-time Hub enrollment token for first uplink startup. */
  readonly hubEnrollToken?: string;
  /** Optional test seam overriding advertised local peer endpoints. */
  readonly federationEndpointProvider?: (listenPort: number) => readonly PeerEndpointCandidate[];
  /** Optional test seam permitting loopback IP peer endpoint probes/transfers. */
  readonly federationAllowLoopbackPeers?: boolean;
  /** Optional pluggable PeerTransportPort adapters (e.g. WebRTC DataChannel in V2). */
  readonly federationTransportAdapters?: readonly PeerTransportPort[];
  /** Optional hook receiving forwarded WebRTC/peer signaling frames. */
  readonly federationOnSignal?: (frame: Extract<FederationFrame, { type: 'signal' }>) => void;
  /** Optional test seam for one-click SSH peer pairing. */
  readonly peerTransferSshRunner?: SshRunner;
  /** Optional upload chunk idle watchdog override (defaults to 15_000ms). */
  readonly peerTransferUploadIdleTimeoutMs?: number;
}

export interface HealthModuleState {
  readonly id: string;
  readonly status: 'available' | 'not_implemented';
  readonly detail: string;
}

export interface SideraApp {
  readonly app: FastifyInstance;
  readonly modules: SideraModules;
  readonly database: DatabaseHandle;
  readonly cliAuth: CliAuthManager;
  readonly uiEvents: UiEventBus;
  readonly remoteAccess: RemoteAccessManager;
  readonly federation: FederationCoordinator;
  readonly startedAt: string;
  close(): Promise<void>;
}

function moduleStates(modules: SideraModules): readonly HealthModuleState[] {
  return [
    {
      id: 'runtime',
      status: modules.runtime.availability.execution,
      detail: `${modules.runtime.registry.list().length} runtime(s) registered; execution ${modules.runtime.availability.execution}`
    },
    {
      id: 'catalog',
      status: modules.catalog.availability,
      detail: 'Role and runtime-config persistence'
    },
    {
      id: 'chat',
      status: modules.chat.availability,
      detail: 'Chat, queue and input persistence'
    }
  ];
}

function databaseHealthy(database: DatabaseHandle): boolean {
  try {
    database.db.prepare('SELECT 1 AS ok').get();
    return true;
  } catch {
    return false;
  }
}

async function closeResources(
  app: FastifyInstance | undefined,
  modules: SideraModules | undefined,
  database: DatabaseHandle | undefined,
  lock: ServiceLock,
  loginHost: LoginHostLauncher | undefined = undefined,
  interactiveTerminalStreams: InteractiveTerminalStreamController | undefined = undefined,
  builderWorkspaceRoot: string | undefined = undefined,
  cliCleanup?: {
    readonly dataDir: string;
    readonly uiEvents: UiEventBus;
    readonly cliAuth: CliAuthManager;
    readonly dispatchCoordinator?: DispatchCoordinator;
    readonly titleSummarizer?: ChatTitleSummarizer;
  },
  runtimeUpdater: RuntimeUpdater | undefined = undefined,
  workspaceTerminalCleanup?: {
    readonly streams?: WorkspaceTerminalStreamController;
    readonly manager?: WorkspaceTerminalManager;
  },
  runtimeUsageAnalytics: RuntimeUsageAnalytics | undefined = undefined,
  remoteAccess: RemoteAccessManager | undefined = undefined,
  federation: FederationCoordinator | undefined = undefined
): Promise<void> {
  let primaryError: unknown;

  if (runtimeUpdater) {
    try {
      await runtimeUpdater.close();
    } catch (error) {
      primaryError ??= error;
    }
  }

  if (cliCleanup?.titleSummarizer?.close !== undefined) {
    try {
      await cliCleanup.titleSummarizer.close();
    } catch (error) {
      primaryError ??= error;
    }
  }

  if (cliCleanup !== undefined) {
    try {
      cliCleanup.dispatchCoordinator?.close();
      cliCleanup.uiEvents.close();
      cliCleanup.cliAuth.close();
      safeRemoveRuntimeEndpoint(cliCleanup.dataDir, {
        pid: process.pid,
        localCliToken: cliCleanup.cliAuth.localCliToken
      });
    } catch (error) {
      primaryError ??= error;
    }
  }

  if (loginHost) {
    try {
      await loginHost.close();
    } catch (error) {
      primaryError ??= error;
    }
  }

  if (federation) {
    try {
      federation.close();
    } catch (error) {
      primaryError ??= error;
    }
  }

  if (remoteAccess) {
    try {
      remoteAccess.close();
    } catch (error) {
      primaryError ??= error;
    }
  }

  // Close open interactive-terminal and workspace-terminal SSE observers before draining Fastify ingress.
  if (interactiveTerminalStreams) {
    try {
      interactiveTerminalStreams.closeStreams();
    } catch (error) {
      primaryError ??= error;
    }
  }

  if (workspaceTerminalCleanup?.streams) {
    try {
      workspaceTerminalCleanup.streams.closeStreams();
    } catch (error) {
      primaryError ??= error;
    }
  }

  // Stop chat dispatch and cancel its SSE observers; this lets app.close drain
  // the HTTP handlers that would otherwise wait on an open event stream.
  if (modules) {
    try {
      await modules.chat.close();
    } catch (error) {
      primaryError = error;
    }
  }

  // Stop HTTP ingress and wait for in-flight handlers before native resources.
  if (app) {
    try {
      await app.close();
    } catch (error) {
      primaryError ??= error;
    }
  }

  // Terminate owned workspace terminal PTY sessions cleanly.
  if (workspaceTerminalCleanup?.manager) {
    try {
      await workspaceTerminalCleanup.manager.close();
    } catch (error) {
      primaryError ??= error;
    }
  }

  if (runtimeUsageAnalytics) {
    try {
      await runtimeUsageAnalytics.close();
    } catch (error) {
      primaryError ??= error;
    }
  }

  // Runtime owns children/SSE/process state and must finish before the DB closes.
  if (modules) {
    try {
      await modules.runtime.close();
    } catch (error) {
      primaryError ??= error;
    }
  }

  if (builderWorkspaceRoot !== undefined) {
    try {
      await rm(builderWorkspaceRoot, { recursive: true, force: true });
    } catch (error) {
      primaryError ??= error;
    }
  }

  if (database) {
    try {
      database.close();
    } catch (error) {
      primaryError ??= error;
    }
  }

  try {
    lock.release();
  } catch (error) {
    primaryError ??= error;
  }

  if (primaryError !== undefined) throw primaryError;
}

/**
 * Build the local product server. The caller supplies the data directory; no
 * global CLI configuration is read or written.
 */
function isWebPagePath(pathname: string): boolean {
  const clean =
    pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  if (clean.length > 1 && clean.endsWith('/')) return false;
  return (
    clean === '/chats' ||
    /^\/chats\/[^/]+$/.test(clean) ||
    clean === '/roles' ||
    /^\/roles\/[^/]+$/.test(clean) ||
    clean === '/runtimes' ||
    /^\/runtimes\/[^/]+$/.test(clean) ||
    clean === '/runtime-configs' ||
    /^\/runtime-configs\/[^/]+$/.test(clean) ||
    clean === '/skills' ||
    /^\/skills\/[^/]+$/.test(clean) ||
    clean === '/connections' ||
    clean === '/task-space' ||
    /^\/task-space\/[^/]+$/.test(clean)
  );
}

export interface StartRuntimeAutoSyncOptions {
  readonly isClosing?: () => boolean;
  readonly warmUsageCache?: boolean;
  readonly warmAnalytics?: () => Promise<void>;
}

const sideraStartupSyncStarters = new WeakMap<SideraApp, () => void>();

/**
 * Triggers the deferred startup runtime auto-sync and native usage cache warm-up
 * owned by a `SideraApp` instance (used by `launchSidera` once listening so
 * the task shares the app's `closing` gate and `app.close()` drain lifecycle).
 */
export function startSideraStartupSync(workbench: SideraApp): void {
  sideraStartupSyncStarters.get(workbench)?.();
}

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setImmediate(resolve);
    timer.unref?.();
  });
}

async function warmRuntimeNativeStatuses(
  runtime: RuntimeModule,
  logger: FastifyInstance['log'],
  options?: {
    readonly isClosing?: () => boolean;
    readonly targets?: readonly RuntimeInstallation[];
  }
): Promise<void> {
  if (
    options?.isClosing?.() === true ||
    runtime.availability?.nativeStatus !== 'available' ||
    typeof runtime.nativeStatus?.inspect !== 'function'
  ) {
    return;
  }

  await yieldToEventLoop();
  if (options?.isClosing?.() === true) return;

  let installations: readonly RuntimeInstallation[];
  if (options?.targets !== undefined) {
    installations = options.targets;
  } else {
    if (runtime.availability?.installations !== 'available') return;
    try {
      installations = await runtime.installations.list();
    } catch (error: unknown) {
      if (error instanceof RuntimeModuleError && error.reasonCode === 'runtime_closed') {
        return;
      }
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'nativeStatus warm-up skipped: could not list installations'
      );
      return;
    }
  }

  const supported = installations.filter(
    (item) => item.capabilities?.metadata?.status === 'supported'
  );
  if (supported.length === 0 || options?.isClosing?.() === true) return;

  await Promise.allSettled(
    supported.map(async (item) => {
      if (options?.isClosing?.() === true) return;
      try {
        await runtime.nativeStatus.inspect({ runtimeId: item.runtimeId });
      } catch (error: unknown) {
        if (error instanceof RuntimeModuleError && error.reasonCode === 'runtime_closed') {
          return;
        }
        logger.warn(
          {
            runtimeId: item.runtimeId,
            kind: item.kind,
            error: error instanceof Error ? error.message : String(error)
          },
          'background nativeStatus warm-up failed'
        );
      }
    })
  );
}

export function startRuntimeAutoSync(
  runtime: RuntimeModule,
  logger: FastifyInstance['log'],
  options?: StartRuntimeAutoSyncOptions
): Promise<void> | undefined {
  if (runtime.availability.installations !== 'available') return undefined;
  if (options?.isClosing?.() === true) return undefined;

  return (async () => {
    let syncedInstallations: readonly RuntimeInstallation[] | undefined;
    try {
      const result = await runtime.installations.syncDiscovered();
      syncedInstallations = result.installations;
      if (result.warnings.length > 0) {
        logger.warn(
          { warnings: result.warnings },
          'startup runtime auto-sync finished with warnings'
        );
      }
    } catch (error: unknown) {
      if (error instanceof RuntimeModuleError && error.reasonCode === 'runtime_closed') {
        return;
      }
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'startup runtime auto-sync failed'
      );
    }

    const nativeStatusWarmup = warmRuntimeNativeStatuses(runtime, logger, {
      isClosing: options?.isClosing,
      ...(syncedInstallations === undefined ? {} : { targets: syncedInstallations })
    });

    if (
      options?.warmUsageCache === true &&
      options?.isClosing?.() !== true &&
      runtime.availability.execution === 'available'
    ) {
      let registeredKinds: Set<string> | undefined;
      try {
        const installations =
          syncedInstallations ?? (await runtime.installations.list());
        registeredKinds = new Set(installations.map((item) => item.kind));
      } catch (error: unknown) {
        if (error instanceof RuntimeModuleError && error.reasonCode === 'runtime_closed') {
          registeredKinds = undefined;
        } else {
          logger.warn(
            { error: error instanceof Error ? error.message : String(error) },
            'startup usage cache warm-up skipped: could not list installations'
          );
        }
      }

      if (registeredKinds !== undefined) {
        const kindsToWarm = NATIVE_HISTORICAL_USAGE_KINDS.filter((kind) =>
          registeredKinds.has(kind)
        );
        for (const kind of kindsToWarm) {
          if (options?.isClosing?.() === true) break;
          await yieldToEventLoop();
          if (options?.isClosing?.() === true) break;
          try {
            await runtime.executions.summarizeKindUsage({
              kind,
              days: DEFAULT_NATIVE_USAGE_CACHE_WINDOW_DAYS
            });
          } catch (error: unknown) {
            if (error instanceof RuntimeModuleError && error.reasonCode === 'runtime_closed') {
              break;
            }
            logger.warn(
              { kind, error: error instanceof Error ? error.message : String(error) },
              'startup usage cache warm-up failed for runtime kind'
            );
          }
        }
      }
      if (options?.warmAnalytics !== undefined && options?.isClosing?.() !== true) {
        try {
          await options.warmAnalytics();
        } catch (error: unknown) {
          logger.warn(
            { error: error instanceof Error ? error.message : String(error) },
            'startup runtime analytics cache warm-up failed'
          );
        }
      }
    }

    await nativeStatusWarmup;
  })();
}

export async function createSideraApp(
  options: CreateSideraAppOptions
): Promise<SideraApp> {
  const lock: ServiceLock = acquireServiceLock(options.dataDir);
  let database: DatabaseHandle | undefined;
  let app: FastifyInstance | undefined;
  // Once the lock is held, this app owns the injected or composed modules too.
  let modules: SideraModules | undefined = options.modules;
  const loginHost = options.runtimeLoginHost ?? new UnavailableLoginHost();
  let interactiveTerminalStreams: InteractiveTerminalStreamController | undefined;
  let workspaceTerminalStreams: WorkspaceTerminalStreamController | undefined;
  let workspaceTerminals: WorkspaceTerminalManager | undefined;
  const cliAuth = new CliAuthManager({ dataDir: options.dataDir });
  const uiEvents = new UiEventBus();
  let dispatchCoordinator: DispatchCoordinator | undefined;
  let titleSummarizer: ChatTitleSummarizer | undefined;
  let runtimeUpdater: RuntimeUpdater | undefined = options.runtimeUpdater;
  let runtimeUsageAnalytics: RuntimeUsageAnalytics | undefined;
  let remoteAccess: RemoteAccessManager | undefined;
  let federation: FederationCoordinator | undefined;
  const federatedInternalSecret = randomBytes(32).toString('base64url');

  try {
    const serverMigrations = [
      ...SERVER_CLI_MIGRATIONS,
      ...SERVER_TASK_SPACE_MIGRATIONS,
      ...SERVER_REMOTE_ACCESS_MIGRATIONS,
      ...SERVER_FEDERATION_MIGRATIONS
    ];
    const migrations = options.modules
      ? [
          { module: 'runtime', migrations: options.modules.runtime.migrations },
          { module: 'catalog', migrations: options.modules.catalog.migrations },
          { module: 'chat', migrations: options.modules.chat.migrations },
          { module: 'server', migrations: serverMigrations }
        ]
      : [
          { module: 'runtime', migrations: runtimeMigrations },
          { module: 'catalog', migrations: catalogMigrations },
          { module: 'chat', migrations: chatMigrations },
          { module: 'server', migrations: serverMigrations }
        ];

    database = openDatabase({
      dataDir: options.dataDir,
      migrations
    });
    const openedDatabase = database;
    const forceRemoteEnabled =
      options.remoteAccessEnabled === true ||
      (options.remoteAccessEnabled === undefined && process.env.SIDERA_REMOTE_ACCESS === '1');
    remoteAccess = new RemoteAccessManager({
      db: openedDatabase.db,
      forceRemoteEnabled,
      federatedInternalSecret,
      ...(options.keepAwakeSpawner === undefined
        ? {}
        : { keepAwakeSpawner: options.keepAwakeSpawner })
    });
    const activeRemoteAccess = remoteAccess;

    mkdirSync(path.join(options.dataDir, 'chat-workspace'), {
      recursive: true,
      mode: 0o700
    });
    const chatAttachmentsDirectory =
      options.chatAttachmentsDirectory ?? path.join(options.dataDir, 'chat-attachments');
    mkdirSync(chatAttachmentsDirectory, { recursive: true, mode: 0o700 });
    const workspaceRoots = new WorkspaceRootRegistry({
      dataDir: options.dataDir,
      projectRoots: options.projectRoots ?? [],
      defaultWorkspaceDirectory: path.join(options.dataDir, 'chat-workspace'),
      defaultHomeProjectRoot: options.defaultHomeProjectRoot === true,
      persistUserWorkspaceRoots: options.persistUserWorkspaceRoots === true,
      strictProjectRoots: options.strictProjectRoots === true
    });
    modules =
      options.modules ??
      createSideraModules({
        runtimeAdapters: options.runtimeAdapters,
        ...(options.runtimeDiscovery === undefined
          ? {}
          : { runtimeDiscovery: options.runtimeDiscovery }),
        ...(options.runtimeExecutionGateway === undefined
          ? {}
          : { runtimeExecutionGateway: options.runtimeExecutionGateway }),
        runtimeDatabase: openedDatabase.db as unknown as RuntimeDatabase,
        runtimeDataRoot: path.join(options.dataDir, 'runtime'),
        ...(options.runtimeProbeVersion === undefined
          ? {}
          : { runtimeProbeVersion: options.runtimeProbeVersion }),
        ...(options.runtimeNativeHistoricalUsage === undefined
          ? {}
          : { runtimeNativeHistoricalUsage: options.runtimeNativeHistoricalUsage }),
        ...(options.runtimeNativeDataDirectory === undefined
          ? {}
          : { runtimeNativeDataDirectory: options.runtimeNativeDataDirectory }),
        ...(options.runtimeNativeProviderDefinitions === undefined
          ? {}
          : { runtimeNativeProviderDefinitions: options.runtimeNativeProviderDefinitions }),
        ...(options.runtimeCodexHomeDirectory === undefined
          ? {}
          : { runtimeCodexHomeDirectory: options.runtimeCodexHomeDirectory }),
        ...(options.runtimeCodexEnvironment === undefined
          ? {}
          : { runtimeCodexEnvironment: options.runtimeCodexEnvironment }),
        ...(options.runtimeClaudeConfigDirectory === undefined
          ? {}
          : { runtimeClaudeConfigDirectory: options.runtimeClaudeConfigDirectory }),
        ...(options.runtimeClaudeEnvironment === undefined
          ? {}
          : { runtimeClaudeEnvironment: options.runtimeClaudeEnvironment }),
        ...(options.runtimePiAgentDirectory === undefined
          ? {}
          : { runtimePiAgentDirectory: options.runtimePiAgentDirectory }),
        ...(options.runtimePiEnvironment === undefined
          ? {}
          : { runtimePiEnvironment: options.runtimePiEnvironment }),
        ...(options.runtimeEnvironmentOverrides === undefined
          ? {}
          : { runtimeEnvironmentOverrides: options.runtimeEnvironmentOverrides }),
        ...(options.runtimeOarAdapter === undefined
          ? {}
          : { runtimeOarAdapter: options.runtimeOarAdapter }),
        ...(options.runtimeHerdrCoreExecutablePath === undefined
          ? {}
          : { runtimeHerdrCoreExecutablePath: options.runtimeHerdrCoreExecutablePath }),
        ...(options.runtimeInteractiveTerminalTransport === undefined
          ? {}
          : { runtimeInteractiveTerminalTransport: options.runtimeInteractiveTerminalTransport }),
        ...(options.runtimeInteractiveTerminalLeaseGraceMs === undefined
          ? {}
          : {
              runtimeInteractiveTerminalLeaseGraceMs:
                options.runtimeInteractiveTerminalLeaseGraceMs
            }),
        ...(options.catalogService === undefined
          ? { catalogDatabase: openedDatabase.db as unknown as CatalogDatabase }
          : { catalogService: options.catalogService }),
        ...(options.catalogSecretStore === undefined
          ? {}
          : { catalogSecretStore: options.catalogSecretStore }),
        ...(options.catalogAuthorizer === undefined
          ? {}
          : { catalogAuthorizer: options.catalogAuthorizer }),
        catalogResourceRoot: path.join(options.dataDir, 'catalog-resources'),
        chatDatabase: openedDatabase.db as unknown as ChatDatabase,
        chatDefaultWorkspaceDirectory: path.join(options.dataDir, 'chat-workspace'),
        chatAttachmentsDirectory,
        chatProjectRoots: workspaceRoots.getStaticProjectRoots(),
        chatAdditionalProjectRoots: () => workspaceRoots.listAdditionalProjectRoots(),
        showProjectRootsInComposer: options.showProjectRootsInComposer === true,
        memoryConnectionsRoot: path.join(options.dataDir, 'memory-connections'),
        ...(options.chatPollIntervalMs === undefined
          ? {}
          : { chatPollIntervalMs: options.chatPollIntervalMs }),
        chatCallerEnvironmentProvider: cliAuth.callerEnvironmentProvider,
        ...(options.chatTitleSummarizer === undefined
          ? {}
          : { chatTitleSummarizer: options.chatTitleSummarizer }),
        chatOnSummaryChanged: (chat, reason) => {
          uiEvents.publish({ type: 'chats.changed', chatId: chat.chatId, reason });
        }
      });
    const openedModules = modules;
    titleSummarizer = openedModules.titleSummarizer;
    if (options.modules !== undefined && options.chatTitleSummarizer !== null) {
      if (
        options.chatTitleSummarizer !== undefined &&
        options.chatTitleSummarizer !== 'runtime'
      ) {
        titleSummarizer = options.chatTitleSummarizer;
      }
      openedModules.chat.service.setTitleSummarizer?.(titleSummarizer, {
        onChatSummaryChanged: (chat, reason) => {
          uiEvents.publish({ type: 'chats.changed', chatId: chat.chatId, reason });
        }
      });
    }
    cliAuth.attachModules({
      runtime: openedModules.runtime,
      chat: openedModules.chat,
      catalog: openedModules.catalog
    });
    const worktreeManager = new WorktreeManager({
      dataDir: options.dataDir,
      workspaceRoots,
      chat: openedModules.chat
    });
    dispatchCoordinator = new DispatchCoordinator({
      db: openedDatabase.db,
      chat: openedModules.chat,
      cliAuth,
      uiEvents,
      ...(options.dispatchQuietWindowMs === undefined
        ? {}
        : { quietWindowMs: options.dispatchQuietWindowMs })
    });
    const activeDispatchCoordinator = dispatchCoordinator;
    cliAuth.attachOrchestrationResolver((chatId) =>
      activeDispatchCoordinator.getChatOrchestrationMeta(chatId)
    );
    const taskSpaceRetriever = new TaskConversationRetriever(openedDatabase.db);
    const taskSpaceStore = new TaskSpaceStore(openedDatabase.db, taskSpaceRetriever);
    const taskExecutionBridge = createServerTaskExecutionBridge({
      chat: openedModules.chat,
      catalog: openedModules.catalog,
      dispatchCoordinator: activeDispatchCoordinator,
      workspaceRoots,
      uiEvents,
      worktreeManager
    });
    const taskSpaceCoordinator = new TaskSpaceCoordinator({
      store: taskSpaceStore,
      retriever: taskSpaceRetriever,
      bridge: taskExecutionBridge,
      onMutated: (event) => {
        uiEvents.publish({
          type: 'task_space.updated',
          ...(event.projectKey === undefined ? {} : { projectKey: event.projectKey }),
          ...(event.taskId === undefined ? {} : { taskId: event.taskId }),
          ...(event.revision === undefined ? {} : { revision: event.revision })
        });
      }
    });
    activeDispatchCoordinator.setTaskSpaceHooks({
      resolveProjectConventions: (worktreePath) =>
        taskSpaceCoordinator.renderProjectConventionsBlock(worktreePath),
      onDispatchEvent: (event) =>
        taskSpaceCoordinator.syncFromDispatchEvent({
          kind: event.kind,
          dispatchId: event.dispatch.dispatchId,
          workerChatId: event.dispatch.workerChatId,
          worktreePath: event.dispatch.worktreePath,
          branch: event.dispatch.branch,
          summary: event.dispatch.summary
        }),
      isDispatchPlanSuperseded: async (dispatch) => {
        const projectKey = await taskSpaceCoordinator.resolveProjectKeyForDirectory(
          dispatch.worktreePath
        );
        if (projectKey === null) return false;
        const tasks = taskSpaceStore.listTasksByProject(projectKey, { includeArchived: true });
        const bound = tasks.find((task) => task.activeDispatchId === dispatch.dispatchId);
        return bound !== undefined && bound.archivedAt !== null && bound.status !== 'done';
      }
    });
    const hasGitAncestor = (startDir: string): boolean => {
      let cursor = path.resolve(startDir);
      for (;;) {
        if (existsSync(path.join(cursor, '.git'))) return true;
        const parent = path.dirname(cursor);
        if (parent === cursor) return false;
        cursor = parent;
      }
    };
    cliAuth.attachTurnInstructionsResolver(async (ctx) => {
      // Case 1: Worker with an active DispatchMandate allowPaths restriction.
      if (ctx.dispatchId !== undefined || ctx.orchestrationDepth > 0 || ctx.parentChatId !== undefined) {
        const dispatch =
          ctx.dispatchId !== undefined
            ? activeDispatchCoordinator.getDispatch(ctx.dispatchId)
            : activeDispatchCoordinator.findByWorkerChatId(ctx.chatId);
        if (
          dispatch !== undefined &&
          (dispatch.status === 'running' || dispatch.status === 'waiting_answer') &&
          dispatch.mandate !== null &&
          dispatch.mandate.allowPaths.length > 0
        ) {
          return {
            appendInstructions: [
              '<sidera_mandate_guard>',
              `Active dispatch ${dispatch.dispatchId} restricts editable paths to: ${dispatch.mandate.allowPaths.join(', ')}.`,
              'If any request (including direct user follow-ups in this subtopic) requires modifying files outside these allowed paths, do NOT edit them; call "$SIDERA_CLI" dispatch ask --reason scope_exceeded --question "<reason & paths>" --json instead.',
              '</sidera_mandate_guard>'
            ].join('\n')
          };
        }
      }

      // Case 2: Option A main-branch Manager Coordinator guard.
      if (
        ctx.parentChatId === undefined &&
        ctx.orchestrationDepth === 0 &&
        hasGitAncestor(ctx.workspaceDirectory)
      ) {
        const role = await openedModules.catalog.service
          .getRole({ roleId: ctx.roleId })
          .catch(() => undefined);
        let isManager = role !== undefined && !role.archived && role.studioAuthority === true;
        if (
          !isManager &&
          taskSpaceStore.listSpaces().some((space) => space.managerRoleId === ctx.roleId)
        ) {
          const projectKey = await taskSpaceCoordinator
            .resolveProjectKeyForDirectory(ctx.workspaceDirectory)
            .catch(() => null);
          if (projectKey !== null) {
            const space = taskSpaceStore.getSpace(projectKey);
            if (space?.managerRoleId === ctx.roleId) {
              isManager = true;
            }
          }
        }
        if (isManager) {
          const wtInfo = await inspectPrimaryMainBranchWorktree(ctx.workspaceDirectory);
          if (wtInfo.isMain && (wtInfo.branch === 'main' || wtInfo.branch === 'master')) {
            return {
              sessionEnvironment: { SIDERA_COORDINATOR_MAIN_GUARD: '1' },
              appendInstructions: [
                '<sidera_coordinator_main_guard>',
                `You are operating in Manager Coordinator mode on the primary '${wtInfo.branch}' worktree.`,
                'Allowed: read any repository file, run read-only diagnostics/checks, edit docs/** planning and architecture docs, run all "$SIDERA_CLI" commands, and merge approved branches (git merge).',
                'Forbidden: do NOT directly edit business source files (apps/**, packages/**, ui-redesign/**, src/**) on this primary main/master worktree. Dispatch a subtopic branch worker via "$SIDERA_CLI" dispatch start --worktree new --branch feat/<subtopic> --title "..." --spec "..." --json instead.',
                '</sidera_coordinator_main_guard>'
              ].join('\n')
            };
          }
        }
      }

      return undefined;
    });

    let closing = false;
    let startupSyncPromise: Promise<void> | undefined;
    const backgroundWarmups = new Set<Promise<void>>();
    const scheduleNativeStatusWarmup = (targets: readonly RuntimeInstallation[]): void => {
      if (
        closing ||
        openedModules.runtime.availability?.nativeStatus !== 'available' ||
        targets.length === 0
      ) {
        return;
      }
      let task: Promise<void>;
      task = warmRuntimeNativeStatuses(openedModules.runtime, app!.log, {
        isClosing: () => closing,
        targets
      }).finally(() => {
        backgroundWarmups.delete(task);
      });
      backgroundWarmups.add(task);
    };

    app = Fastify({ logger: options.logger ?? false });
    registerHttpCompression(app);
    registerRequestAccessGuard(app, activeRemoteAccess);
    registerRemoteAccessRoutes(app, activeRemoteAccess);
    registerChatAttachmentUploadParser(app);
    const builderWorkspaceRoot = path.join(path.resolve(options.dataDir), 'agent-builder');
    registerCatalogRoutes(app, openedModules.catalog);
    registerSkillImportRoutes(
      app,
      openedModules.catalog,
      options.hostSkillDirectories ?? [
        { source: 'agents', path: path.join(homedir(), '.agents', 'skills') },
        { source: 'claude', path: path.join(homedir(), '.claude', 'skills') },
        { source: 'codex', path: path.join(homedir(), '.codex', 'skills') },
        { source: 'gemini', path: path.join(homedir(), '.gemini', 'config', 'skills') }
      ]
    );
    registerMcpProbeRoutes(app, openedModules.catalog);
    registerAgentBuilderRoutes(app, openedModules.runtime, openedModules.catalog, {
      dataDir: options.dataDir
    });
    runtimeUsageAnalytics = createRuntimeUsageAnalyticsService({
      dataDir: options.dataDir,
      db: openedDatabase.db,
      runtime: openedModules.runtime,
      catalog: openedModules.catalog,
      ...(options.runtimeNativeHistoricalUsage === undefined
        ? {}
        : { nativeHistoricalUsage: options.runtimeNativeHistoricalUsage }),
      ...(options.runtimeNativeDataDirectory === undefined
        ? {}
        : { nativeDataDirectory: options.runtimeNativeDataDirectory }),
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
      onUpdated: (computedAt) => {
        uiEvents.publish({ type: 'runtimes.usage_updated', computedAt });
      }
    });
    const activeRuntimeUsageAnalytics = runtimeUsageAnalytics;
    runtimeUpdater ??= createHostRuntimeUpdater({
      runtime: openedModules.runtime,
      catalog: openedModules.catalog,
      ...(options.runtimeCodexHomeDirectory === undefined
        ? {}
        : { codexHomeDirectory: options.runtimeCodexHomeDirectory }),
      onJobChanged: (job) => {
        uiEvents.publish({
          type: 'runtimes.updates_changed',
          runtimeId: job.runtimeId,
          status: job.status
        });
      },
      onUpdateSucceeded: (result) => {
        scheduleNativeStatusWarmup([result.installation]);
      }
    });
    registerRuntimeRoutes(
      app,
      openedModules.runtime,
      loginHost,
      openedModules.catalog,
      {
        onRuntimesMutated: scheduleNativeStatusWarmup,
        runtimeUpdater,
        runtimeUsageAnalytics: activeRuntimeUsageAnalytics
      }
    );
    registerExecutionRoutes(app, openedModules.runtime);
    interactiveTerminalStreams = registerInteractiveTerminalRoutes(app, openedModules.runtime);
    registerChatRoutes(app, openedModules.chat, {
      uiEvents,
      resolveRepoWorktreeDirectories: (directory) =>
        worktreeManager.resolveRepoWorktreeDirectories(directory),
      resolveDirectoryGitBranch: (directory) =>
        worktreeManager.resolveDirectoryGitBranch(directory),
      onHumanMessageSubmitted: async ({ chatId, inputId, text }) => {
        const summary = await openedModules.chat.service.read(chatId).catch(() => undefined);
        if (summary !== undefined && summary.parentChatId === undefined) {
          activeDispatchCoordinator.reportHumanPresence(chatId, {
            active: true,
            reason: 'message_sent',
            ttlMs: 15_000
          });
        }
        await activeDispatchCoordinator.recordHumanDirectMessage({ chatId, inputId, text });
      }
    });
    registerChatWorkspaceRoutes(app, openedModules.chat, {
      projectRoots: workspaceRoots.getStaticProjectRoots(),
      defaultWorkspaceDirectory: path.join(options.dataDir, 'chat-workspace'),
      workspaceRoots,
      ...(options.systemPathPicker === undefined
        ? {}
        : { systemPathPicker: options.systemPathPicker })
    });
    const workspaceTerminalDirectoryResolver: WorkspaceTerminalDirectoryResolver = {
      async resolveChatDirectory(chatId: string) {
        try {
          const target = await resolveChatAuthorizedTarget(
            openedModules.chat.service,
            chatId,
            undefined,
            workspaceRoots.getAuthorizedRoots(),
            { requireFile: false }
          );
          verifyResolvedChatTargetIdentity(target);
          if (!target.isDirectory) {
            throw new WorkspaceTerminalError(
              409,
              'chat_directory_unavailable',
              'The chat workspace path is not a directory.'
            );
          }
          return { chatId, directory: target.targetPath };
        } catch (error) {
          if (error instanceof WorkspaceTerminalError) throw error;
          if (error instanceof ChatModuleError) {
            const code = error.reasonCode ?? error.code;
            if (code === 'chat_not_found') {
              throw new WorkspaceTerminalError(404, 'chat_not_found', error.message);
            }
          }
          if (error instanceof WorkspaceInspectorError) {
            if (error.code === 'workspace_no_directory') {
              throw new WorkspaceTerminalError(
                409,
                'chat_directory_missing',
                'This chat does not have an associated workspace directory.'
              );
            }
            if (error.code === 'project_not_authorized') {
              throw new WorkspaceTerminalError(
                403,
                'workspace_root_unauthorized',
                error.message
              );
            }
            throw new WorkspaceTerminalError(error.status, error.code, error.message);
          }
          throw error;
        }
      }
    };
    workspaceTerminals = new WorkspaceTerminalManager({
      directoryResolver: workspaceTerminalDirectoryResolver,
      ...(options.workspaceTerminalSpawner === undefined
        ? {}
        : { spawner: options.workspaceTerminalSpawner })
    });
    workspaceTerminalStreams = registerWorkspaceTerminalRoutes(app, workspaceTerminals);
    registerMemoryConnectionRoutes(app, openedModules.memoryConnections);
    const startedAt = new Date().toISOString();
    const healthModules = moduleStates(openedModules);
    registerUiEventRoutes(app, uiEvents);
    registerCliRoutes(app, {
      auth: cliAuth,
      uiEvents,
      runtime: openedModules.runtime,
      catalog: openedModules.catalog,
      chat: openedModules.chat,
      worktreeManager,
      dispatchCoordinator: activeDispatchCoordinator,
      taskSpaceCoordinator,
      authorizedRootsNow: () => workspaceRoots.getAuthorizedRoots(),
      defaultWorkspaceDirectory: path.join(options.dataDir, 'chat-workspace'),
      startedAt,
      version: SERVICE_VERSION
    });
    registerTaskSpaceRoutes(app, {
      coordinator: taskSpaceCoordinator,
      auth: cliAuth,
      chat: openedModules.chat,
      catalog: openedModules.catalog,
      bridge: taskExecutionBridge
    });
    const memoryConnections = openedModules.memoryConnections;
    const transportSelector = new PeerTransportSelector({
      adapters: options.federationTransportAdapters ?? [new HttpPeerTransportAdapter()],
      allowLoopbackPeers: options.federationAllowLoopbackPeers === true
    });
    federation = new FederationCoordinator({
      db: openedDatabase.db,
      allowLoopbackPeers: options.federationAllowLoopbackPeers === true,
      ...(options.federationOnSignal === undefined ? {} : { onSignal: options.federationOnSignal }),
      localDeps: {
        app,
        dataDir: options.dataDir,
        chat: openedModules.chat,
        catalog: openedModules.catalog,
        runtime: openedModules.runtime,
        uiEvents,
        workspaceRoots,
        taskSpaceCoordinator,
        dispatchCoordinator: activeDispatchCoordinator,
        ...(memoryConnections === undefined ? {} : { memoryConnections }),
        remoteAccess: activeRemoteAccess,
        federatedInternalSecret,
        transportSelector,
        ...(options.federationEndpointProvider === undefined
          ? {}
          : { endpointProvider: options.federationEndpointProvider })
      }
    });
    const activeFederation = federation;
    activeFederation.registerUpgradeListener();
    registerFederationRoutes(app, activeFederation);
    const peerTransferService = new PeerTransferService({
      app,
      dataDir: options.dataDir,
      chat: openedModules.chat,
      workspaceRoots,
      remoteAccess: activeRemoteAccess,
      federation: activeFederation,
      allowLoopbackPeers: options.federationAllowLoopbackPeers === true,
      ...(options.peerTransferSshRunner === undefined
        ? {}
        : { sshRunner: options.peerTransferSshRunner }),
      ...(options.peerTransferUploadIdleTimeoutMs === undefined
        ? {}
        : { uploadIdleTimeoutMs: options.peerTransferUploadIdleTimeoutMs })
    });
    registerPeerTransferRoutes(app, peerTransferService);
    app.addHook('onListen', async () => {
      const addresses = (app?.addresses() ?? []).filter(
        (entry): entry is Exclude<typeof entry, string> => typeof entry !== 'string'
      );
      const preferred =
        addresses.find((a) => a.family === 'IPv4' || a.address === '127.0.0.1') ?? addresses[0];
      if (preferred === undefined) return;
      activeRemoteAccess.setListenEndpoint(preferred.address, preferred.port);
      activeFederation.setListenPort(preferred.port);
      const autoHubUrl = options.hubUrl ?? process.env.SIDERA_HUB_URL;
      const autoEnrollToken = options.hubEnrollToken ?? process.env.SIDERA_HUB_ENROLL_TOKEN;
      activeFederation.startUplinkIfConfigured(
        autoHubUrl !== undefined
          ? {
              hubUrl: autoHubUrl,
              ...(autoEnrollToken === undefined ? {} : { enrollToken: autoEnrollToken })
            }
          : undefined
      );
      const cliAddress = normalizeWildcardToLoopback(preferred.address);
      const host =
        cliAddress.includes(':') && !cliAddress.startsWith('[')
          ? `[${cliAddress}]`
          : cliAddress;
      const baseUrl = `http://${host}:${preferred.port}`;
      if (!isLoopbackHttpUrl(baseUrl)) {
        app?.log.warn(
          { host: preferred.address, port: preferred.port },
          'skipping loopback runtime endpoint artifacts for non-loopback non-wildcard bind address'
        );
        return;
      }
      cliAuth.setBaseUrl(baseUrl);
      writeRuntimeEndpointArtifacts({
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        dataDir: options.dataDir,
        pid: process.pid,
        host: preferred.address,
        port: preferred.port,
        baseUrl,
        localCliToken: cliAuth.localCliToken,
        startedAt,
        workspaceRoot: path.resolve(options.dataDir, 'chat-workspace')
      });
    });

    app.setErrorHandler((error, request, reply) => {
      if (error instanceof CliHttpError) {
        reply.code(error.statusCode);
        return {
          ok: false,
          error: {
            code: error.code,
            message: error.message
          }
        };
      }
      if (error instanceof TaskSpaceError) {
        reply.code(error.statusCode);
        return {
          ok: false,
          error: {
            code: error.code,
            message: error.message
          }
        };
      }
      if (error instanceof CatalogModuleError) {
        return sendCatalogError(reply, error);
      }
      if (error instanceof RuntimeModuleError) {
        reply.code(interactiveTerminalErrorStatus(error) ?? runtimeErrorStatus(error));
        return {
          error: error.reasonCode ?? 'runtime_error',
          message: error.message
        };
      }
      if (error instanceof ChatModuleError) {
        return sendChatError(reply, error);
      }
      if (error instanceof MemoryConnectionError) {
        reply.code(error.status);
        return {
          error: error.code,
          message: error.message
        };
      }
      if (error instanceof WorkspaceTerminalError) {
        reply.code(error.status);
        return {
          error: error.code,
          message: error.message
        };
      }
      const code = (error as { code?: string }).code;
      const statusCode = (error as { statusCode?: number }).statusCode;
      if (code === 'FST_ERR_CTP_INVALID_JSON_BODY' || statusCode === 400) {
        reply.code(400);
        return { error: 'invalid_json', message: 'Request body is not valid JSON.' };
      }
      if (code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE' || statusCode === 415) {
        reply.code(415);
        return { error: 'json_required', message: 'Writes must use application/json.' };
      }
      if (code === 'FST_ERR_CTP_BODY_TOO_LARGE' || statusCode === 413) {
        reply.code(413);
        return { error: 'payload_too_large', message: 'The request body is too large.' };
      }
      request.log.error({ code: code ?? 'internal_error' }, 'request failed');
      reply.code(500);
      return { error: 'internal_error', message: 'The request failed.' };
    });

    app.get('/api/health', async (_request, reply) => {
      const ok = databaseHealthy(openedDatabase);
      if (!ok) reply.code(503);
      return {
        status: ok ? 'ok' : 'degraded',
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        contractVersion: SIDERA_CONTRACT_VERSION,
        startedAt,
        database: {
          ok,
          schemaVersion: openedDatabase.schemaVersion
        },
        modules: healthModules
      };
    });

    const webDistDir = options.webDistDir;
    const webIndexPath =
      webDistDir && existsSync(path.join(webDistDir, 'index.html'))
        ? path.join(webDistDir, 'index.html')
        : undefined;
    if (webIndexPath) {
      const resolvedWebDistDir = path.resolve(webDistDir!);
      await app.register(fastifyStatic, {
        root: resolvedWebDistDir,
        prefix: '/',
        cacheControl: false,
        setHeaders(res, filePath) {
          res.setHeader('Cache-Control', resolveStaticCacheControl(resolvedWebDistDir, filePath));
        }
      });
    } else {
      app.get('/', async () => ({
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        message: 'Web assets are not built. Run "npm run build" or use the Vite dev server.'
      }));
    }

    app.setNotFoundHandler(async (request, reply) => {
      if (request.url.startsWith('/api/')) {
        reply.code(404);
        return { error: 'not_found', message: `No route for ${request.method} ${request.url}` };
      }
      if (request.method === 'GET' && webIndexPath) {
        const pathname = new URL(request.url, 'http://localhost').pathname;
        if (isWebPagePath(pathname)) {
          reply.header('cache-control', NO_CACHE_CONTROL);
          reply.type('text/html; charset=utf-8');
          return readFileSync(webIndexPath);
        }
      }
      reply.code(404);
      return { error: 'not_found' };
    });

    const warmUsageCache = options.runtimeNativeHistoricalUsage?.enabled === true;
    const startBackgroundSyncAndWarmup = (): void => {
      if (closing || startupSyncPromise !== undefined) return;
      startupSyncPromise = startRuntimeAutoSync(openedModules.runtime, app!.log, {
        isClosing: () => closing,
        warmUsageCache,
        warmAnalytics: () => activeRuntimeUsageAnalytics.warmup()
      });
    };
    app.addHook('preClose', async () => {
      closing = true;
      activeFederation.close();
      activeRemoteAccess.close();
    });
    app.addHook('onClose', async () => {
      closing = true;
      if (startupSyncPromise !== undefined) {
        await startupSyncPromise;
      }
      if (backgroundWarmups.size > 0) {
        await Promise.allSettled([...backgroundWarmups]);
      }
    });

    await app.ready();
    activeDispatchCoordinator.start();
    if (options.autoSyncRuntimesOnStart === true) {
      startBackgroundSyncAndWarmup();
    }
    let closePromise: Promise<void> | undefined;
    const handle: SideraApp = {
      app,
      modules: openedModules,
      database: openedDatabase,
      cliAuth,
      uiEvents,
      remoteAccess: activeRemoteAccess,
      federation: activeFederation,
      startedAt,
      close(): Promise<void> {
        closing = true;
        closePromise ??= closeResources(
          app,
          openedModules,
          openedDatabase,
          lock,
          loginHost,
          interactiveTerminalStreams,
          builderWorkspaceRoot,
          {
            dataDir: options.dataDir,
            uiEvents,
            cliAuth,
            dispatchCoordinator: activeDispatchCoordinator,
            ...(titleSummarizer === undefined ? {} : { titleSummarizer })
          },
          runtimeUpdater,
          {
            ...(workspaceTerminalStreams === undefined ? {} : { streams: workspaceTerminalStreams }),
            ...(workspaceTerminals === undefined ? {} : { manager: workspaceTerminals })
          },
          runtimeUsageAnalytics,
          activeRemoteAccess,
          activeFederation
        );
        return closePromise;
      }
    };
    sideraStartupSyncStarters.set(handle, startBackgroundSyncAndWarmup);
    return handle;
  } catch (error) {
    try {
      await closeResources(
        app,
        modules,
        database,
        lock,
        loginHost,
        interactiveTerminalStreams,
        undefined,
        {
          dataDir: options.dataDir,
          uiEvents,
          cliAuth,
          ...(dispatchCoordinator === undefined ? {} : { dispatchCoordinator }),
          ...(titleSummarizer === undefined ? {} : { titleSummarizer })
        },
        runtimeUpdater,
        {
          ...(workspaceTerminalStreams === undefined ? {} : { streams: workspaceTerminalStreams }),
          ...(workspaceTerminals === undefined ? {} : { manager: workspaceTerminals })
        },
        runtimeUsageAnalytics,
        remoteAccess,
        federation
      );
    } catch (cleanupError) {
      if (typeof error === 'object' && error !== null) {
        (error as { cleanupError?: unknown }).cleanupError = cleanupError;
      }
    }
    throw error;
  }
}

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createAskUserPlugin,
  createAttachmentsPlugin,
  createCompactionPlugin,
  createSideraRuntimeAdapter,
  type AgentPlugin,
  type AgentProfile,
  type AgentWorkspace,
  type RuntimePort,
  type SkillEntryRecord
} from '@sidera/agent';
import {
  createL2ActorHost,
  createOrchestrationHub,
  type ActorPort,
  type OrchestrationHub
} from '@sidera/orchestration';
import { createRuntime, type RuntimeEngine } from '@sidera/runtime';
import { createAllowedWorkspaceRoots, type AllowedWorkspaceRootsPort } from './shared/allowed-roots.js';
import type { ChatMetadataStore } from './shared/session-meta-ports.js';
import { createL2ProfileFacade } from './shared/l2-profile-facade.js';
import { createL2SessionFacade } from './shared/l2-session-facade.js';
import { migrateLegacyL4ShadowStores } from './shared/legacy-l4-migrator.js';
import {
  computeFederationAssetHash,
  type FederationCatalogAsset,
  type FederationCatalogPort,
  type FederationCatalogSnapshot,
  type FederationChatSummary,
  type FederationMachineSnapshot,
  type FederationRoleAsset,
  type FederationRuntimeInfo,
  type FederationSkillAsset
} from './shared/federation-ports.js';
import type { SshRunnerPort, TransferChatLookupPort } from './shared/peer-transfer-ports.js';
import {
  createChatRuntimeStatusRegistry,
  type ChatRuntimeStatusRegistry
} from './shared/chat-runtime-status.js';
import { cliShimPath, installCliShim, writeDaemonInfo } from './shared/cli-daemon.js';
import { HttpError } from './shared/http-errors.js';
import { createOarVersionChecker, type OarVersionCheckerPort } from './shared/oar-version-checker.js';
import type { RoleMetadataStore, RuntimeConfigStore } from './shared/profile-meta-ports.js';
import type {
  RoleAiDraft,
  RoleAiDraftGeneratorPort,
  RoleAiDraftRequest,
  RoleRecentChatsPort,
  RoleRecentChatSummary
} from './shared/role-ports.js';
import type { MemoryStore } from './shared/memory-store.js';
import {
  createHttpRemoteSkillFetcher,
  type RemoteSkillFetcherPort,
  type SkillSourceStore,
  type SkillUpdateJobStore
} from './shared/skill-update-ports.js';
import type {
  HostUsageScannerPort,
  SideraRoleCatalogSummary,
  SideraUsageReaderPort,
  SideraUsageRecord
} from './shared/usage-ports.js';
import type { ShareCliPort } from './shared/share-ports.js';
import { createUiEventBus, type UiEventBus } from './shared/ui-events.js';
import type { TerminalChatLookupPort } from './shared/terminal-ports.js';
import type {
  LocalAppLauncherPort,
  LocalAppsProviderPort,
  SystemPathPickerPort
} from './shared/system-ports.js';
import {
  createChatsModule,
  type ChatsModule
} from './modules/chats/index.js';
import {
  createConnectionsModule,
  type ConnectionsModule
} from './modules/connections/index.js';
import {
  createFederationModule,
  type FederationModule
} from './modules/federation/index.js';
import {
  createPeerTransferModule,
  type PeerTransferModule
} from './modules/peer-transfer/index.js';
import {
  createRemoteAccessModule,
  type KeepAwakeRunner,
  type RemoteAccessModule
} from './modules/remote-access/index.js';
import {
  createEphemeralRoleAiDraftGenerator,
  createRolesModule,
  type RolesModule
} from './modules/roles/index.js';
import {
  createResourcesModule,
  type ResourcesModule
} from './modules/resources/index.js';
import {
  createRuntimesModule,
  evaluateRuntimeHealth,
  type RuntimesModule
} from './modules/runtimes/index.js';
import { createSharesModule, type SharesModule } from './modules/shares/index.js';
import { createSkillsModule, type SkillsModule } from './modules/skills/index.js';
import {
  createTaskSpaceModule,
  type TaskSpaceModule
} from './modules/task-space/index.js';
import {
  createWorkspaceDrawerModule,
  type WorkspaceDrawerModule
} from './modules/workspace-drawer/index.js';
import {
  createLocalAppLauncher,
  createLocalAppsProvider
} from './modules/workspace-drawer/system-adapter.js';
import {
  createWorkspaceTerminalModule,
  type PtySpawner as WorkspaceTerminalPtySpawner,
  type WorkspaceTerminalModule
} from './modules/workspace-terminal/index.js';

export interface SideraServerOptions {
  readonly dataDir: string;
  readonly defaultWorkspaceCwd?: string;
  readonly webDistDir?: string;
  readonly runtimeEngine?: RuntimeEngine;
  readonly runtimePort?: RuntimePort;
  readonly actorHost?: ActorPort;
  readonly oarVersionChecker?: OarVersionCheckerPort;
  readonly networkInterfacesProvider?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly wakeupQuietWindowMs?: number;
  readonly presenceTtlMs?: number;
  readonly systemPathPicker?: SystemPathPickerPort;
  readonly localAppLauncher?: LocalAppLauncherPort;
  readonly localAppsProvider?: LocalAppsProviderPort;
  readonly cliToken?: string;
  readonly workspaceTerminalPtySpawner?: WorkspaceTerminalPtySpawner;
  readonly workspaceTerminalRingBufferBytes?: number;
  readonly workspaceTerminalExitKillDelayMs?: number;
  readonly hostHomeDir?: string;
  readonly roleMetadataStore?: RoleMetadataStore;
  readonly roleRecentChatsPort?: RoleRecentChatsPort;
  readonly recentChatsPort?: RoleRecentChatsPort;
  readonly aiDraftGenerator?:
    | RoleAiDraftGeneratorPort
    | ((request: RoleAiDraftRequest) => Promise<RoleAiDraft> | RoleAiDraft);
  readonly remoteSkillFetcher?: RemoteSkillFetcherPort;
  readonly skillSourceStore?: SkillSourceStore;
  readonly skillJobStore?: SkillUpdateJobStore;
  readonly memoryStore?: MemoryStore;
  readonly sideraUsageReader?: SideraUsageReaderPort;
  readonly hostUsageScanner?: HostUsageScannerPort;
  readonly usageCacheTtlMs?: number;
  readonly sshRunner?: SshRunnerPort;
  readonly sshRunnerPort?: SshRunnerPort;
  readonly machineLabel?: string;
  readonly remoteEnabled?: boolean;
  readonly keepAwakeRunner?: KeepAwakeRunner;
  readonly disableKeepAwakeSpawn?: boolean;
}

export interface SideraCompositionModules {
  readonly remoteAccess: RemoteAccessModule;
  readonly runtimes: RuntimesModule;
  readonly roles: RolesModule;
  readonly skills: SkillsModule;
  readonly connections: ConnectionsModule;
  readonly resources: ResourcesModule;
  readonly chats: ChatsModule;
  readonly taskSpace: TaskSpaceModule;
  readonly shares: SharesModule;
  readonly workspaceDrawer: WorkspaceDrawerModule;
  readonly workspaceTerminal: WorkspaceTerminalModule;
  readonly federation: FederationModule;
  readonly peerTransfer: PeerTransferModule;
}

export interface SideraComposition {
  readonly dataDir: string;
  readonly defaultWorkspaceCwd: string;
  readonly runtimeEngine: RuntimeEngine;
  readonly runtimeHostEnv: NodeJS.ProcessEnv;
  readonly runtimePort: RuntimePort;
  readonly workspace: AgentWorkspace;
  readonly hub: OrchestrationHub;
  readonly allowedRoots: AllowedWorkspaceRootsPort;
  readonly chatMetadataStore: ChatMetadataStore;
  readonly roleMetadataStore: RoleMetadataStore;
  readonly runtimeStatus: ChatRuntimeStatusRegistry;
  readonly runtimeConfigStore: RuntimeConfigStore;
  readonly uiEvents: UiEventBus;
  readonly cliToken: string;
  readonly modules: SideraCompositionModules;
  dispose(): Promise<void>;
}

function ensureDataDirs(dataDir: string): {
  readonly agent: string;
  readonly orchestration: string;
  readonly worktrees: string;
  readonly l4: string;
} {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const dirs = {
    agent: path.join(dataDir, 'agent'),
    orchestration: path.join(dataDir, 'orchestration'),
    worktrees: path.join(dataDir, 'worktrees'),
    l4: path.join(dataDir, 'l4')
  };
  for (const dir of Object.values(dirs)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      if (!fs.lstatSync(dir).isSymbolicLink()) {
        fs.chmodSync(dir, 0o700);
      }
    } catch {
      // Best-effort mode enforcement.
    }
  }
  return dirs;
}

export async function createSideraComposition(
  options: SideraServerOptions
): Promise<SideraComposition> {
  if (
    typeof options?.dataDir !== 'string' ||
    options.dataDir.trim().length === 0 ||
    options.dataDir.includes('\0')
  ) {
    throw new Error('dataDir must be a non-empty path without NUL bytes');
  }
  const dataDir = path.resolve(options.dataDir);
  const dirs = ensureDataDirs(dataDir);
  const defaultWorkspaceCwd = path.resolve(options.defaultWorkspaceCwd ?? process.cwd());
  const uiEvents = createUiEventBus();

  const cliToken =
    typeof options.cliToken === 'string' && options.cliToken.trim().length > 0
      ? options.cliToken.trim()
      : randomBytes(24).toString('hex');

  const runtimeHostEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...(options.hostEnv ?? {}),
    SIDERA_DATA_DIR: dataDir,
    SIDERA_API_URL: options.hostEnv?.SIDERA_API_URL ?? 'http://127.0.0.1:4520'
  };
  const runtimeEngine = options.runtimeEngine ?? createRuntime({ hostEnv: runtimeHostEnv });
  const runtimePort = options.runtimePort ?? createSideraRuntimeAdapter(runtimeEngine);

  const allowedRoots = createAllowedWorkspaceRoots();
  allowedRoots.registerRoot(defaultWorkspaceCwd);
  allowedRoots.registerRoot(dirs.worktrees);

  const sideraSessionEnvPlugin: AgentPlugin = {
    id: 'sidera-l4-session-env',
    onBeforeMount(ctx) {
      ctx.setEnv('SIDERA_CHAT_ID', ctx.sessionId);
      ctx.setEnv('SIDERA_CLI', cliShimPath(dataDir));
      ctx.setEnv('SIDERA_DATA_DIR', dataDir);
      if (runtimeHostEnv.SIDERA_API_URL) {
        ctx.setEnv('SIDERA_API_URL', runtimeHostEnv.SIDERA_API_URL);
      }
    }
  };
  const l2ActorHost = createL2ActorHost({
    dataDir: dirs.agent,
    runtime: runtimePort,
    handoff: true,
    plugins: [
      sideraSessionEnvPlugin,
      createCompactionPlugin(),
      createAskUserPlugin(),
      createAttachmentsPlugin()
    ]
  });
  const workspace = l2ActorHost.workspace;
  const runtimeStatus = createChatRuntimeStatusRegistry();
  let chatsModuleRef: ChatsModule | null = null;
  const fallbackActorHost: ActorPort = options.actorHost ?? l2ActorHost;
  const trackedActorHost: ActorPort = {
    async interrupt(sessionKey) {
      if (fallbackActorHost !== l2ActorHost) {
        const results = await Promise.allSettled([
          l2ActorHost.interrupt(sessionKey),
          fallbackActorHost.interrupt(sessionKey)
        ]);
        const l2Result = results[0];
        return l2Result?.status === 'fulfilled'
          ? l2Result.value
          : { accepted: false, reason: 'interrupt_failed' };
      }
      return l2ActorHost.interrupt(sessionKey);
    },
    async disposeSession(sessionKey) {
      if (fallbackActorHost !== l2ActorHost) {
        await Promise.allSettled([
          l2ActorHost.disposeSession(sessionKey),
          fallbackActorHost.disposeSession(sessionKey)
        ]);
        return;
      }
      await l2ActorHost.disposeSession(sessionKey);
    },
    async dispose() {
      if (fallbackActorHost !== l2ActorHost) {
        await Promise.allSettled([l2ActorHost.dispose(), fallbackActorHost.dispose()]);
        return;
      }
      await l2ActorHost.dispose();
    },
    async runTurn(request) {
      const targetChatId =
        typeof request.sessionId === 'string' && request.sessionId.trim().length > 0
          ? request.sessionId.trim()
          : null;
      if (!targetChatId) {
        return fallbackActorHost.runTurn(request);
      }
      if (!chatsModuleRef?.coordination.beginExternalTurn) {
        return l2ActorHost.runTurn(request);
      }
      const handle = await chatsModuleRef.coordination.beginExternalTurn(
        targetChatId,
        request.prompt,
        { skipIfBusy: request.deliveryMode === 'enqueue_if_busy' }
      );
      if (handle === null) {
        return l2ActorHost.runTurn(request);
      }
      try {
        const res = await l2ActorHost.runTurn(request);
        await handle.complete(res);
        return res;
      } catch (err) {
        await handle.fail(err);
        throw err;
      }
    }
  };
  const hub = createOrchestrationHub({
    dataDir: dirs.orchestration,
    worktreesRoot: dirs.worktrees,
    actorHost: trackedActorHost,
    defaultWakeQuietWindowMs: options.wakeupQuietWindowMs ?? 2000
  });

  await migrateLegacyL4ShadowStores({ dataDir, workspace });
  const profileFacade = createL2ProfileFacade(workspace, { defaultRuntimeId: 'claude' });
  const roleMetadataStore = options.roleMetadataStore ?? profileFacade.roleMetadataStore;
  const runtimeConfigStore = profileFacade.runtimeConfigStore;
  const sessionMetaFacade = await createL2SessionFacade(workspace);
  const chatMetadataStore: ChatMetadataStore = sessionMetaFacade;

  const oarVersionChecker =
    options.oarVersionChecker ?? createOarVersionChecker({ cwd: process.cwd() });

  const defaultRecentChatsPort: RoleRecentChatsPort = {
    async listRecentChats(
      profileId: string,
      limit = 5
    ): Promise<readonly RoleRecentChatSummary[]> {
      const sessions = await workspace.sessionStore.listSessions();
      const summaries: RoleRecentChatSummary[] = [];
      for (const state of sessions) {
        const metadata = chatMetadataStore.get(state.sessionId);
        if (metadata?.archived === true) continue;
        const stateProfileId = state.profileId ?? metadata?.baseProfileId ?? 'assistant';
        const baseProfileId =
          metadata?.baseProfileId ??
          (stateProfileId.startsWith('__chat_perm__') ? null : stateProfileId);
        if (baseProfileId !== profileId) continue;
        const unbound = metadata?.unbound === true;
        summaries.push({
          chatId: state.sessionId,
          sessionId: state.sessionId,
          title:
            metadata?.title && metadata.title.trim().length > 0
              ? metadata.title
              : '未命名对话',
          updatedAt: metadata?.updatedAt ?? state.updatedAt ?? state.createdAt,
          runtimeId: state.runtimeId,
          cwd: unbound ? null : (metadata?.workspaceCwd ?? state.cwd ?? null),
          running: runtimeStatus.isRunning(state.sessionId)
        });
      }
      summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return summaries.slice(0, Math.max(0, limit));
    }
  };

  const resolveUsageProviderModel = (
    rawProvider: string,
    rawModel: string,
    runtimeId: string
  ): { readonly providerId: string; readonly modelId: string } => {
    let provider = rawProvider.trim();
    let modelId = rawModel.trim() || 'unknown';
    if (provider.length > 0) {
      if (modelId.toLowerCase().startsWith(`${provider.toLowerCase()}/`)) {
        modelId = modelId.slice(provider.length + 1);
      }
    } else {
      const slash = modelId.indexOf('/');
      if (slash > 0 && slash < modelId.length - 1) {
        provider = modelId.slice(0, slash).trim();
        modelId = modelId.slice(slash + 1).trim();
      } else {
        switch (runtimeId.trim().toLowerCase()) {
          case 'claude':
            provider = 'anthropic';
            break;
          case 'codex':
            provider = 'openai';
            break;
          case 'antigravity':
            provider = 'google';
            break;
          case 'dsh':
            provider = 'deepseek';
            break;
          case 'muse':
            provider = 'meta';
            break;
          default:
            provider = 'unknown';
        }
      }
    }
    return {
      providerId: provider.trim().toLowerCase() || 'unknown',
      modelId: modelId.trim() || 'unknown'
    };
  };

  const defaultSideraUsageReader: SideraUsageReaderPort = {
    async readKnownSessionIds(): Promise<readonly string[]> {
      const sessions = await workspace.sessionStore.listSessions();
      const known = new Set<string>();
      for (const state of sessions) {
        if (typeof state.sessionId === 'string' && state.sessionId.length > 0) {
          known.add(state.sessionId);
        }
        for (const cursor of Object.values(state.nativeCursors ?? {})) {
          if (
            cursor &&
            typeof cursor.nativeSessionId === 'string' &&
            cursor.nativeSessionId.length > 0
          ) {
            known.add(cursor.nativeSessionId);
          }
        }
      }
      return [...known];
    },

    async readKnownSessionIdsByKind(): Promise<Readonly<Record<string, readonly string[]>>> {
      const sessions = await workspace.sessionStore.listSessions();
      const byKind = new Map<string, Set<string>>();
      for (const state of sessions) {
        for (const cursor of Object.values(state.nativeCursors ?? {})) {
          if (!cursor) continue;
          const kind =
            typeof cursor.runtimeId === 'string' && cursor.runtimeId.trim().length > 0
              ? cursor.runtimeId.trim().toLowerCase()
              : '';
          const nativeSessionId =
            typeof cursor.nativeSessionId === 'string' ? cursor.nativeSessionId.trim() : '';
          if (kind.length === 0 || nativeSessionId.length === 0) continue;
          let set = byKind.get(kind);
          if (set === undefined) {
            set = new Set<string>();
            byKind.set(kind, set);
          }
          set.add(nativeSessionId);
        }
      }
      const out: Record<string, readonly string[]> = {};
      for (const [kind, set] of byKind.entries()) {
        out[kind] = [...set];
      }
      return out;
    },

    async listRoleSummaries(): Promise<readonly SideraRoleCatalogSummary[]> {
      return workspace.profiles.listProfiles().map((profile) => ({
        roleId: profile.id,
        name: profile.name,
        ...(profile.preferredRuntimeId !== undefined
          ? {
              runtimeKind: profile.preferredRuntimeId,
              runtimeId: profile.preferredRuntimeId
            }
          : {}),
        ...(profile.preferredProviderId !== undefined
          ? { providerId: profile.preferredProviderId }
          : {}),
        ...(profile.preferredModel !== undefined ? { modelId: profile.preferredModel } : {}),
        activeExecutions: 0
      }));
    },

    async readUsage(): Promise<readonly SideraUsageRecord[]> {
      const sessions = await workspace.sessionStore.listSessions();
      const records: SideraUsageRecord[] = [];
      for (const state of sessions) {
        let entries: readonly import('@sidera/agent').LedgerEntry[];
        try {
          entries = await workspace.sessionStore.readLedgerEntries(state.sessionId, {
            kinds: ['turn_completed']
          });
        } catch {
          continue;
        }
        const metadata = chatMetadataStore.get(state.sessionId);
        const rawProfileId = state.profileId ?? metadata?.baseProfileId;
        const profileId =
          metadata?.baseProfileId ??
          (rawProfileId && !rawProfileId.startsWith('__chat_perm__') ? rawProfileId : undefined);
        const profile = profileId ? workspace.profiles.getProfile(profileId) : null;
        const cumulativeByRuntime = new Map<
          string,
          {
            readonly input: number;
            readonly output: number;
            readonly cacheRead: number;
            readonly cacheWrite: number;
            readonly reasoning: number;
            readonly costUsd?: number;
          }
        >();
        for (const entry of entries) {
          if (entry.kind !== 'turn_completed') continue;
          const usage = entry.usage;
          let totals:
            | {
                readonly inputTokens: number;
                readonly outputTokens: number;
                readonly cacheReadTokens: number;
                readonly cacheWriteTokens: number;
                readonly reasoningTokens: number;
                readonly costUsd?: number;
              }
            | null = null;
          if (usage?.total) {
            totals = {
              inputTokens: usage.total.inputTokens,
              outputTokens: usage.total.outputTokens,
              cacheReadTokens: usage.total.cacheReadTokens ?? 0,
              cacheWriteTokens: usage.total.cacheWriteTokens ?? 0,
              reasoningTokens: usage.total.reasoningTokens ?? 0,
              ...(usage.total.costUsd !== undefined ? { costUsd: usage.total.costUsd } : {})
            };
          } else if (usage?.byAgent && usage.byAgent.length > 0) {
            let costSum = 0;
            let hasCost = false;
            const reduced = usage.byAgent.reduce(
              (acc, item) => {
                if (item.tokens.costUsd !== undefined) {
                  costSum += item.tokens.costUsd;
                  hasCost = true;
                }
                return {
                  inputTokens: acc.inputTokens + item.tokens.inputTokens,
                  outputTokens: acc.outputTokens + item.tokens.outputTokens,
                  cacheReadTokens: acc.cacheReadTokens + (item.tokens.cacheReadTokens ?? 0),
                  cacheWriteTokens: acc.cacheWriteTokens + (item.tokens.cacheWriteTokens ?? 0),
                  reasoningTokens: acc.reasoningTokens + (item.tokens.reasoningTokens ?? 0)
                };
              },
              {
                inputTokens: 0,
                outputTokens: 0,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                reasoningTokens: 0
              }
            );
            totals = { ...reduced, ...(hasCost ? { costUsd: costSum } : {}) };
          }
          if (!totals) continue;
          const runtimeId = entry.runtimeId ?? state.runtimeId;
          const cumInput = totals.inputTokens;
          const cumOutput = totals.outputTokens;
          const cumCacheRead = totals.cacheReadTokens;
          const cumCacheWrite = totals.cacheWriteTokens;
          const cumReasoning = totals.reasoningTokens;
          const previous = cumulativeByRuntime.get(runtimeId);
          const deltaInput =
            previous && cumInput >= previous.input ? cumInput - previous.input : cumInput;
          const deltaOutput =
            previous && cumOutput >= previous.output ? cumOutput - previous.output : cumOutput;
          const deltaCacheRead =
            previous && cumCacheRead >= previous.cacheRead
              ? cumCacheRead - previous.cacheRead
              : cumCacheRead;
          const deltaCacheWrite =
            previous && cumCacheWrite >= previous.cacheWrite
              ? cumCacheWrite - previous.cacheWrite
              : cumCacheWrite;
          const deltaReasoning =
            previous && cumReasoning >= previous.reasoning
              ? cumReasoning - previous.reasoning
              : cumReasoning;
          let deltaCost: number | undefined;
          if (totals.costUsd !== undefined) {
            deltaCost =
              previous &&
              previous.costUsd !== undefined &&
              totals.costUsd >= previous.costUsd
                ? totals.costUsd - previous.costUsd
                : totals.costUsd;
          }
          cumulativeByRuntime.set(runtimeId, {
            input: cumInput,
            output: cumOutput,
            cacheRead: cumCacheRead,
            cacheWrite: cumCacheWrite,
            reasoning: cumReasoning,
            ...(totals.costUsd !== undefined ? { costUsd: totals.costUsd } : {})
          });
          const rawProvider =
            typeof entry.providerId === 'string' && entry.providerId.trim().length > 0
              ? entry.providerId
              : typeof state.providerId === 'string'
                ? state.providerId
                : '';
          const rawModel = entry.model ?? state.model ?? 'unknown';
          const resolved = resolveUsageProviderModel(rawProvider, rawModel, runtimeId);
          records.push({
            sessionId: state.sessionId,
            ...(state.nativeCursors?.[runtimeId]?.nativeSessionId
              ? { nativeSessionId: state.nativeCursors[runtimeId]!.nativeSessionId }
              : {}),
            requestId: entry.turnId,
            runtimeId,
            providerId: resolved.providerId,
            model: resolved.modelId,
            ...(profileId ? { profileId } : {}),
            ...(profile?.name ? { roleName: profile.name } : {}),
            timestamp: entry.timestamp,
            inputTokens: deltaInput,
            outputTokens: deltaOutput,
            reasoningTokens: deltaReasoning,
            cacheReadTokens: deltaCacheRead,
            cacheWriteTokens: deltaCacheWrite,
            ...(deltaCost === undefined ? {} : { costUsd: deltaCost }),
            outcome: entry.outcome ?? 'completed'
          });
        }
      }
      return records;
    }
  };

  const resolveRuntimeCapabilities = async (runtimeId: string) => {
    if (!runtimePort.getDescriptor(runtimeId)) return { exists: false };
    try {
      const probe = await runtimePort.probe(runtimeId);
      return probe.capabilities
        ? { exists: true, capabilities: probe.capabilities }
        : { exists: true };
    } catch {
      return { exists: true };
    }
  };

  let sharesModuleRef: SharesModule | null = null;
  const sharePort: ShareCliPort = {
    async previewShare(input) {
      if (!sharesModuleRef) {
        throw new HttpError(503, 'share_unavailable', 'Shares module is not initialized');
      }
      return sharesModuleRef.previewShare(input);
    },
    async createShare(input) {
      if (!sharesModuleRef) {
        throw new HttpError(503, 'share_unavailable', 'Shares module is not initialized');
      }
      return sharesModuleRef.createShare(input);
    }
  };

  let federationModuleRef: FederationModule | null = null;
  const remoteAccessModule = createRemoteAccessModule({
    dataDir,
    ...(options.networkInterfacesProvider !== undefined
      ? { networkInterfacesProvider: options.networkInterfacesProvider }
      : {}),
    ...(options.keepAwakeRunner !== undefined
      ? { keepAwakeRunner: options.keepAwakeRunner }
      : {}),
    ...(options.disableKeepAwakeSpawn !== undefined
      ? { disableKeepAwakeSpawn: options.disableKeepAwakeSpawn }
      : {}),
    getMachineId: () => federationModuleRef?.getSelfMachineId() ?? '',
    getListenPort: () => {
      try {
        const parsed = new URL(runtimeHostEnv.SIDERA_API_URL ?? 'http://127.0.0.1:4520');
        if (parsed.port.length > 0) return Number(parsed.port);
        return parsed.protocol === 'https:' ? 443 : 80;
      } catch {
        return 4520;
      }
    },
    getListenHost: () => {
      const listenHost = runtimeHostEnv.SIDERA_LISTEN_HOST?.trim();
      if (listenHost) return listenHost;
      try {
        return new URL(runtimeHostEnv.SIDERA_API_URL ?? 'http://127.0.0.1:4520').hostname;
      } catch {
        return '127.0.0.1';
      }
    }
  });
  if (options.remoteEnabled !== undefined) {
    remoteAccessModule.setRemoteEnabled(options.remoteEnabled === true);
  }
  const runtimesModule = createRuntimesModule({
    runtimeEngine,
    dataDir,
    runtimeHostEnv,
    oarVersionChecker,
    ...(options.hostHomeDir !== undefined ? { hostHomeDir: options.hostHomeDir } : {}),
    ...(options.sideraUsageReader !== undefined
      ? { sideraUsageReader: options.sideraUsageReader }
      : { sideraUsageReader: defaultSideraUsageReader }),
    ...(options.hostUsageScanner !== undefined
      ? { hostUsageScanner: options.hostUsageScanner }
      : {}),
    ...(options.usageCacheTtlMs !== undefined
      ? { usageCacheTtlMs: options.usageCacheTtlMs }
      : {}),
    isRuntimeBusy: async (runtimeId: string) => {
      for (const chatId of runtimeStatus.listRunning()) {
        const st = await workspace.sessionStore.loadSessionState(chatId);
        if (st?.runtimeId === runtimeId) return true;
      }
      return false;
    },
    uiEvents
  });
  const recentChatsPort =
    options.roleRecentChatsPort ?? options.recentChatsPort ?? defaultRecentChatsPort;
  const aiDraftGenerator =
    options.aiDraftGenerator ??
    createEphemeralRoleAiDraftGenerator({
      runtimePort,
      profileRoot: path.join(dataDir, 'l4', 'role-drafts'),
      cwd: defaultWorkspaceCwd,
      defaultRuntimeId: 'claude'
    });
  const rolesModule = createRolesModule({
    profiles: workspace.profiles,
    resolveRuntimeCapabilities,
    roleMetadataStore,
    metadataFacade: profileFacade,
    recentChatsPort,
    aiDraftGenerator,
    runtimeConfigStore,
    uiEvents,
    defaultRuntimeId: 'claude'
  });
  const remoteSkillFetcher =
    options.remoteSkillFetcher ?? createHttpRemoteSkillFetcher();
  const skillsModule = createSkillsModule({
    skills: workspace.skills,
    profiles: workspace.profiles,
    dataDir,
    ...(options.hostHomeDir !== undefined ? { hostHomeDir: options.hostHomeDir } : {}),
    remoteSkillFetcher,
    ...(options.skillSourceStore !== undefined
      ? { sourceStore: options.skillSourceStore }
      : {}),
    ...(options.skillJobStore !== undefined ? { jobStore: options.skillJobStore } : {}),
    uiEvents
  });
  const connectionsModule = createConnectionsModule({
    mcps: workspace.mcps,
    secretStore: workspace.secretStore,
    profiles: workspace.profiles,
    dataDir,
    ...(options.memoryStore !== undefined ? { memoryStore: options.memoryStore } : {}),
    ...(options.hostHomeDir !== undefined ? { hostHomeDir: options.hostHomeDir } : {}),
    uiEvents
  });
  const resourcesModule = createResourcesModule({
    skills: workspace.skills,
    mcps: workspace.mcps,
    dataDir,
    uiEvents
  });
  const localAppsProvider = options.localAppsProvider ?? createLocalAppsProvider();
  const localAppLauncher = options.localAppLauncher ?? createLocalAppLauncher();
  const openLocalAppPort = {
    async open(input: {
      readonly appId: string;
      readonly directory: string;
      readonly relativePath?: string;
      readonly line?: number;
    }): Promise<void> {
      const app = localAppsProvider.list().find((entry) => entry.id === input.appId);
      if (!app) {
        throw new HttpError(404, 'local_app_not_found', `Unknown local application: ${input.appId}`);
      }
      if (!app.installed) {
        throw new HttpError(409, 'local_app_not_installed', `Local application is not installed: ${app.id}`);
      }
      await localAppLauncher.launch({
        app,
        directory: input.directory,
        file: input.relativePath ?? null,
        line: input.line ?? null
      });
    }
  };
  const chatsModule = createChatsModule({
    workspace,
    dataDir,
    defaultWorkspaceCwd,
    allowedRoots,
    chatMetadataStore,
    runtimeStatus,
    roleMetadataStore,
    runtimeConfigStore,
    uiEvents,
    openLocalAppPort
  });
  chatsModuleRef = chatsModule;
  const taskSpaceModule = createTaskSpaceModule({
    hub,
    profiles: workspace.profiles,
    dataDir,
    worktreesRoot: dirs.worktrees,
    allowedRoots,
    workspace,
    chatMetadataStore,
    roleMetadataStore,
    chatPort: chatsModule.coordination,
    runtimeStatus,
    ...(options.wakeupQuietWindowMs !== undefined
      ? { wakeupQuietWindowMs: options.wakeupQuietWindowMs }
      : {}),
    ...(options.presenceTtlMs !== undefined ? { presenceTtlMs: options.presenceTtlMs } : {}),
    sharePort,
    runtimeConfigStore,
    uiEvents
  });
  const sharesModule = createSharesModule({
    dataDir,
    chatMetadataStore,
    chatPort: chatsModule.coordination,
    demandBriefPort: {
      appendShareToDemand: (input) => taskSpaceModule.appendShareToDemand(input)
    },
    taskSharePort: {
      createTaskFromShare: (input) => taskSpaceModule.createTaskFromShare(input)
    }
  });
  sharesModuleRef = sharesModule;
  const workspaceDrawerModule = createWorkspaceDrawerModule({
    allowedRoots,
    ...(options.systemPathPicker !== undefined
      ? { systemPathPicker: options.systemPathPicker }
      : {}),
    localAppLauncher,
    localAppsProvider
  });
  const terminalChatLookup: TerminalChatLookupPort = {
    async lookupChat(chatId: string) {
      const state = await workspace.sessionStore.loadSessionState(chatId);
      if (!state) return { exists: false, unbound: false, cwd: null };
      const metadata = chatMetadataStore.get(chatId);
      const unbound = metadata?.unbound === true;
      const cwd = unbound ? null : (metadata?.workspaceCwd ?? state.cwd);
      return { exists: true, unbound, cwd };
    }
  };
  const workspaceTerminalModule = createWorkspaceTerminalModule({
    chatLookup: terminalChatLookup,
    allowedRoots,
    env: runtimeHostEnv,
    ...(options.workspaceTerminalPtySpawner !== undefined
      ? { ptySpawner: options.workspaceTerminalPtySpawner }
      : {}),
    ...(options.workspaceTerminalRingBufferBytes !== undefined
      ? { ringBufferBytes: options.workspaceTerminalRingBufferBytes }
      : {}),
    ...(options.workspaceTerminalExitKillDelayMs !== undefined
      ? { exitKillDelayMs: options.workspaceTerminalExitKillDelayMs }
      : {})
  });

  const buildRoleCatalogAsset = (profile: AgentProfile): FederationCatalogAsset => {
    const role: FederationRoleAsset = {
      id: profile.id,
      name: profile.name,
      description: profile.description,
      skillSlugs: Array.isArray(profile.skillSlugs) ? [...profile.skillSlugs] : [],
      mcpServerNames: Array.isArray(profile.mcpServerNames) ? [...profile.mcpServerNames] : [],
      ...(profile.avatar !== undefined ? { avatar: profile.avatar } : {}),
      ...(profile.systemPrompt !== undefined ? { systemPrompt: profile.systemPrompt } : {}),
      ...(profile.appendSystemPrompt !== undefined
        ? { appendSystemPrompt: profile.appendSystemPrompt }
        : {}),
      ...(profile.permissions !== undefined
        ? { permissions: { ...profile.permissions } as unknown as Readonly<Record<string, unknown>> }
        : {}),
      ...(profile.preferredRuntimeId !== undefined
        ? { preferredRuntimeId: profile.preferredRuntimeId }
        : {}),
      ...(profile.preferredModel !== undefined ? { preferredModel: profile.preferredModel } : {}),
      ...(profile.compaction !== undefined
        ? { compaction: { ...profile.compaction } as unknown as Readonly<Record<string, unknown>> }
        : {}),
      ...(profile.nativeAutoMemory !== undefined
        ? { nativeAutoMemory: profile.nativeAutoMemory }
        : {}),
      ...(profile.pluginIds !== undefined ? { pluginIds: [...profile.pluginIds] } : {})
    };
    const hash = computeFederationAssetHash('role', role);
    const archived = roleMetadataStore.get(profile.id).archived === true;
    return { kind: 'role', id: role.id, hash, archived, role };
  };

  const buildSkillCatalogAsset = (skill: SkillEntryRecord): FederationCatalogAsset => {
    let content = '';
    try {
      const files = workspace.skills.readSkillFiles(skill.slug);
      const raw = files['SKILL.md'];
      if (raw) content = Buffer.from(raw).toString('utf8');
    } catch {
      content = '';
    }
    const customDescription = skill.metadata?.description;
    const description =
      typeof customDescription === 'string' && customDescription.length > 0
        ? customDescription
        : skill.description;
    const skillAsset: FederationSkillAsset = {
      slug: skill.slug,
      ...(skill.name ? { name: skill.name } : {}),
      ...(description ? { description } : {}),
      content
    };
    const hash = computeFederationAssetHash('skill', skillAsset);
    const archived = skill.archived === true;
    return { kind: 'skill', id: skill.slug, hash, archived, skill: skillAsset };
  };

  const buildFederationLocalSnapshot = async (): Promise<FederationMachineSnapshot> => {
    const sessions = await workspace.sessionStore.listSessions();
    const chats: FederationChatSummary[] = [];
    for (const state of sessions) {
      const metadata = chatMetadataStore.get(state.sessionId);
      const hasLineage = Boolean(metadata?.parentChatId || metadata?.demandId);
      if (state.sessionId.startsWith('l2-') && !hasLineage) continue;
      const unbound = metadata?.unbound === true;
      const running = runtimeStatus.isRunning(state.sessionId);
      const profileId =
        metadata?.baseProfileId ??
        (state.profileId && !state.profileId.startsWith('__chat_perm__')
          ? state.profileId
          : undefined);
      chats.push({
        id: state.sessionId,
        sessionId: state.sessionId,
        title: metadata?.title?.trim() ? metadata.title : '未命名对话',
        pinned: metadata?.pinned === true,
        archived: metadata?.archived === true,
        createdAt: metadata?.createdAt ?? state.createdAt,
        updatedAt: metadata?.updatedAt ?? state.updatedAt,
        runtimeId: state.runtimeId,
        cwd: unbound ? null : (metadata?.workspaceCwd ?? state.cwd ?? null),
        workspaceCwd: unbound ? null : (metadata?.workspaceCwd ?? state.cwd ?? null),
        ...(profileId ? { profileId } : {}),
        baseProfileId: metadata?.baseProfileId ?? null,
        permissionMode: metadata?.permissionMode ?? null,
        model: state.model ?? null,
        effort: state.effort ?? null,
        turnCount: state.turnCount ?? 0,
        running,
        status: running ? 'running' : 'idle',
        parentChatId: metadata?.parentChatId ?? null,
        spaceId: metadata?.spaceId ?? null,
        demandId: metadata?.demandId ?? null,
        subtopicId: metadata?.subtopicId ?? null,
        subtopic: metadata?.subtopic ?? null,
        branch: metadata?.branch ?? null,
        worktreePath: metadata?.worktreePath ?? null,
        repoRoot: metadata?.repoRoot ?? null,
        isWorktree: metadata?.isWorktree === true,
        roleKind: metadata?.roleKind ?? null,
        unbound
      });
    }
    chats.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    const descriptors = workspace.runtime.listDescriptors();
    let customBinaryPaths: Record<string, string> = {};
    try {
      const rawSettings = JSON.parse(
        fs.readFileSync(path.join(dirs.l4, 'runtime-settings.json'), 'utf8')
      ) as { readonly binaryPaths?: Record<string, unknown> };
      if (rawSettings && rawSettings.binaryPaths && typeof rawSettings.binaryPaths === 'object') {
        for (const [runtimeId, value] of Object.entries(rawSettings.binaryPaths)) {
          if (typeof value === 'string' && value.trim().length > 0) {
            customBinaryPaths[runtimeId] = value;
          }
        }
      }
    } catch {
      customBinaryPaths = {};
    }
    const runtimeEntries = await Promise.all(
      descriptors.map(async (descriptor): Promise<FederationRuntimeInfo | null> => {
        const customBinaryPath = customBinaryPaths[descriptor.id] ?? null;
        let probe: Awaited<ReturnType<typeof workspace.runtime.probe>> | null = null;
        try {
          probe = await workspace.runtime.probe(descriptor.id);
        } catch {
          probe = null;
        }
        if (probe?.installed !== true && customBinaryPath === null) {
          return null;
        }
        const health = evaluateRuntimeHealth({
          descriptor: descriptor as unknown as import('@sidera/runtime').RuntimeDescriptor,
          probe: probe as unknown as import('@sidera/runtime').RuntimeProbeResult | null,
          binaryPath: customBinaryPath
        });
        return {
          id: descriptor.id,
          label: descriptor.brand?.name ?? descriptor.id,
          installed: probe?.installed === true,
          ...(probe?.version ? { version: probe.version } : {}),
          healthy: health.healthy,
          issueReason: health.issueReason
        };
      })
    );
    const runtimes: FederationRuntimeInfo[] = runtimeEntries.filter(
      (entry): entry is FederationRuntimeInfo => entry !== null
    );
    const catalog: FederationCatalogSnapshot = {
      roles: workspace.profiles.listProfiles().map(buildRoleCatalogAsset),
      skills: workspace.skills.listSkills().map(buildSkillCatalogAsset)
    };
    return { chats, runtimes, catalog };
  };

  const federationCatalogPort: FederationCatalogPort = {
    buildLocalSnapshot: buildFederationLocalSnapshot,
    async getAsset(kind, id) {
      if (kind === 'role') {
        const profile = workspace.profiles.getProfile(id);
        return profile ? buildRoleCatalogAsset(profile) : null;
      }
      const skill = workspace.skills.getSkill(id);
      return skill ? buildSkillCatalogAsset(skill) : null;
    },
    async importAsset(asset, mode) {
      if (asset.kind === 'role' && asset.role) {
        const existing = workspace.profiles.getProfile(asset.role.id);
        const role = asset.role;
        const profile: AgentProfile = {
          id: role.id,
          name: role.name,
          description: role.description,
          skillSlugs: [...role.skillSlugs],
          mcpServerNames: [...role.mcpServerNames],
          ...(role.avatar !== undefined ? { avatar: role.avatar } : {}),
          ...(role.systemPrompt !== undefined ? { systemPrompt: role.systemPrompt } : {}),
          ...(role.appendSystemPrompt !== undefined
            ? { appendSystemPrompt: role.appendSystemPrompt }
            : {}),
          ...(role.permissions !== undefined
            ? { permissions: { ...role.permissions } as AgentProfile['permissions'] }
            : {}),
          ...(role.preferredRuntimeId !== undefined
            ? { preferredRuntimeId: role.preferredRuntimeId }
            : {}),
          ...(role.preferredModel !== undefined ? { preferredModel: role.preferredModel } : {}),
          ...(role.compaction !== undefined
            ? { compaction: { ...role.compaction } as AgentProfile['compaction'] }
            : {}),
          ...(role.nativeAutoMemory === 'inherit' || role.nativeAutoMemory === 'off'
            ? { nativeAutoMemory: role.nativeAutoMemory }
            : {}),
          ...(role.pluginIds !== undefined ? { pluginIds: [...role.pluginIds] } : {})
        };
        workspace.profiles.upsertProfile(profile);
        return existing ? 'updated' : 'created';
      }
      if (asset.kind === 'skill' && asset.skill) {
        const slug = asset.skill.slug || asset.id;
        const existing = workspace.skills.getSkill(slug);
        const files: Record<string, string> = {
          'SKILL.md': asset.skill.content,
          ...(asset.skill.extraFiles ?? {})
        };
        workspace.skills.upsertSkill({ slug, files });
        return existing ? 'updated' : 'created';
      }
      throw new HttpError(400, 'invalid_catalog_asset', 'Catalog asset is invalid');
    }
  };

  const transferChatLookup: TransferChatLookupPort = {
    async lookupChat(chatId: string) {
      const state = await workspace.sessionStore.loadSessionState(chatId);
      if (!state) return { exists: false, unbound: false, cwd: null };
      const metadata = chatMetadataStore.get(chatId);
      const unbound = metadata?.unbound === true;
      const cwd = unbound ? null : (metadata?.workspaceCwd ?? state.cwd);
      return { exists: true, unbound, cwd };
    },
    getDefaultWorkspaceCwd: () => defaultWorkspaceCwd
  };
  const federationModule = createFederationModule({
    dataDir,
    catalogPort: federationCatalogPort,
    getBaseUrl: () => runtimeHostEnv.SIDERA_API_URL ?? 'http://127.0.0.1:4520',
    getListenHost: () => runtimeHostEnv.SIDERA_LISTEN_HOST ?? '',
    ...(options.networkInterfacesProvider !== undefined
      ? { networkInterfacesProvider: options.networkInterfacesProvider }
      : {}),
    ...(options.machineLabel !== undefined ? { machineLabel: options.machineLabel } : {}),
    chatLookup: transferChatLookup,
    allowedRoots
  });
  federationModuleRef = federationModule;
  const peerTransferModule = createPeerTransferModule({
    dataDir,
    federation: federationModule,
    chatLookup: transferChatLookup,
    allowedRoots,
    ...(options.sshRunner !== undefined || options.sshRunnerPort !== undefined
      ? { sshRunner: options.sshRunner ?? options.sshRunnerPort }
      : {})
  });

  installCliShim(dataDir);
  runtimeHostEnv.SIDERA_CLI = cliShimPath(dataDir);
  writeDaemonInfo(dataDir, {
    baseUrl: runtimeHostEnv.SIDERA_API_URL ?? 'http://127.0.0.1:4520',
    cliToken
  });

  const modules: SideraCompositionModules = {
    remoteAccess: remoteAccessModule,
    runtimes: runtimesModule,
    roles: rolesModule,
    skills: skillsModule,
    connections: connectionsModule,
    resources: resourcesModule,
    chats: chatsModule,
    taskSpace: taskSpaceModule,
    shares: sharesModule,
    workspaceDrawer: workspaceDrawerModule,
    workspaceTerminal: workspaceTerminalModule,
    federation: federationModule,
    peerTransfer: peerTransferModule
  };

  let disposePromise: Promise<void> | null = null;

  const composition: SideraComposition = {
    dataDir,
    defaultWorkspaceCwd,
    runtimeEngine,
    runtimeHostEnv,
    runtimePort,
    workspace,
    hub,
    allowedRoots,
    chatMetadataStore,
    roleMetadataStore,
    runtimeStatus,
    runtimeConfigStore,
    uiEvents,
    cliToken,
    modules,

    dispose(): Promise<void> {
      if (disposePromise !== null) return disposePromise;
      disposePromise = (async () => {
        try {
          modules.peerTransfer.dispose();
        } catch {
          // Best-effort transfer job cleanup.
        }
        try {
          modules.federation.dispose();
        } catch {
          // Best-effort federation tunnel cleanup.
        }
        try {
          modules.runtimes.dispose();
        } catch {
          // Best-effort pending update-job timer cleanup.
        }
        try {
          modules.skills.dispose();
        } catch {
          // Best-effort pending skill update timer cleanup.
        }
        try {
          await modules.workspaceTerminal.dispose();
        } catch {
          // Best-effort terminal process-group cleanup.
        }
        try {
          modules.taskSpace.dispose();
        } catch {
          // Best-effort module dispose.
        }
        try {
          modules.chats.dispose();
        } catch {
          // Best-effort module dispose.
        }
        try {
          modules.shares.dispose();
        } catch {
          // Best-effort module dispose.
        }
        try {
          modules.remoteAccess.dispose();
        } catch {
          // Best-effort module dispose.
        }
        try {
          await sessionMetaFacade.flush();
        } catch {
          // Best-effort session metadata write-through flush.
        }
        try {
          uiEvents.dispose();
        } catch {
          // Best-effort UI event stream cleanup.
        }
        try {
          await hub.dispose();
        } catch {
          // Best-effort hub dispose.
        }
        try {
          await workspace.dispose();
        } catch {
          // Best-effort workspace dispose.
        }
      })();
      return disposePromise;
    }
  };

  return composition;
}

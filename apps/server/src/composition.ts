import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createAskUserPlugin,
  createAttachmentsPlugin,
  createCompactionPlugin,
  createSideraRuntimeAdapter,
  type AgentWorkspace,
  type RuntimePort
} from '@sidera/agent';
import {
  createL2ActorHost,
  createOrchestrationHub,
  type ActorPort,
  type OrchestrationHub
} from '@sidera/orchestration';
import { createRuntime, type RuntimeEngine } from '@sidera/runtime';
import { createAllowedWorkspaceRoots, type AllowedWorkspaceRootsPort } from './shared/allowed-roots.js';
import { createAskUserBroker, type AskUserBroker } from './shared/ask-user-broker.js';
import { createChatMetadataStore, type ChatMetadataStore } from './shared/chat-metadata-store.js';
import {
  createChatRuntimeStatusRegistry,
  type ChatRuntimeStatusRegistry
} from './shared/chat-runtime-status.js';
import { installCliShim, writeDaemonInfo } from './shared/cli-daemon.js';
import { HttpError } from './shared/http-errors.js';
import { createOarVersionChecker, type OarVersionCheckerPort } from './shared/oar-version-checker.js';
import { createRoleMetadataStore, type RoleMetadataStore } from './shared/role-metadata-store.js';
import type { ShareCliPort } from './shared/share-ports.js';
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
  createRemoteAccessModule,
  type RemoteAccessModule
} from './modules/remote-access/index.js';
import { createRolesModule, type RolesModule } from './modules/roles/index.js';
import { createRuntimesModule, type RuntimesModule } from './modules/runtimes/index.js';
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
}

export interface SideraCompositionModules {
  readonly remoteAccess: RemoteAccessModule;
  readonly runtimes: RuntimesModule;
  readonly roles: RolesModule;
  readonly skills: SkillsModule;
  readonly connections: ConnectionsModule;
  readonly chats: ChatsModule;
  readonly taskSpace: TaskSpaceModule;
  readonly shares: SharesModule;
  readonly workspaceDrawer: WorkspaceDrawerModule;
  readonly workspaceTerminal: WorkspaceTerminalModule;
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
  readonly askUserBroker: AskUserBroker;
  readonly chatMetadataStore: ChatMetadataStore;
  readonly roleMetadataStore: RoleMetadataStore;
  readonly runtimeStatus: ChatRuntimeStatusRegistry;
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
      fs.chmodSync(dir, 0o700);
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

  const askUserBroker = createAskUserBroker();
  const l2ActorHost = createL2ActorHost({
    dataDir: dirs.agent,
    runtime: runtimePort,
    handoff: true,
    plugins: [
      createCompactionPlugin(),
      createAskUserPlugin({
        handler: (request) => askUserBroker.waitForAnswer(request)
      }),
      createAttachmentsPlugin()
    ]
  });
  const workspace = l2ActorHost.workspace;
  const actorHost = options.actorHost ?? l2ActorHost;
  const hub = createOrchestrationHub({
    dataDir: dirs.orchestration,
    worktreesRoot: dirs.worktrees,
    actorHost
  });

  const oarVersionChecker =
    options.oarVersionChecker ?? createOarVersionChecker({ cwd: process.cwd() });
  const chatMetadataStore = createChatMetadataStore(dataDir);
  const roleMetadataStore = createRoleMetadataStore(dataDir);
  const runtimeStatus = createChatRuntimeStatusRegistry();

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

  const remoteAccessModule = createRemoteAccessModule({
    dataDir,
    ...(options.networkInterfacesProvider !== undefined
      ? { networkInterfacesProvider: options.networkInterfacesProvider }
      : {})
  });
  const runtimesModule = createRuntimesModule({
    runtimeEngine,
    dataDir,
    runtimeHostEnv,
    oarVersionChecker
  });
  const rolesModule = createRolesModule({
    profiles: workspace.profiles,
    resolveRuntimeCapabilities
  });
  const skillsModule = createSkillsModule({
    skills: workspace.skills
  });
  const connectionsModule = createConnectionsModule({
    mcps: workspace.mcps,
    secretStore: workspace.secretStore
  });
  const chatsModule = createChatsModule({
    workspace,
    dataDir,
    defaultWorkspaceCwd,
    allowedRoots,
    askUserBroker,
    chatMetadataStore,
    runtimeStatus
  });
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
    sharePort
  });
  const sharesModule = createSharesModule({
    dataDir,
    chatMetadataStore,
    chatPort: chatsModule.coordination,
    demandBriefPort: {
      appendShareToDemand: (input) => taskSpaceModule.appendShareToDemand(input)
    }
  });
  sharesModuleRef = sharesModule;
  const workspaceDrawerModule = createWorkspaceDrawerModule({
    allowedRoots,
    ...(options.systemPathPicker !== undefined
      ? { systemPathPicker: options.systemPathPicker }
      : {}),
    ...(options.localAppLauncher !== undefined
      ? { localAppLauncher: options.localAppLauncher }
      : {}),
    ...(options.localAppsProvider !== undefined
      ? { localAppsProvider: options.localAppsProvider }
      : {})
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

  installCliShim(dataDir);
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
    chats: chatsModule,
    taskSpace: taskSpaceModule,
    shares: sharesModule,
    workspaceDrawer: workspaceDrawerModule,
    workspaceTerminal: workspaceTerminalModule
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
    askUserBroker,
    chatMetadataStore,
    roleMetadataStore,
    runtimeStatus,
    cliToken,
    modules,

    dispose(): Promise<void> {
      if (disposePromise !== null) return disposePromise;
      disposePromise = (async () => {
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
          askUserBroker.dispose();
        } catch {
          // Best-effort broker dispose.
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

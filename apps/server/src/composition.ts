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
import { createOarVersionChecker, type OarVersionCheckerPort } from './shared/oar-version-checker.js';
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
import { createSkillsModule, type SkillsModule } from './modules/skills/index.js';
import {
  createTaskSpaceModule,
  type TaskSpaceModule
} from './modules/task-space/index.js';
import {
  createWorkspaceDrawerModule,
  type WorkspaceDrawerModule
} from './modules/workspace-drawer/index.js';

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
}

export interface SideraCompositionModules {
  readonly remoteAccess: RemoteAccessModule;
  readonly runtimes: RuntimesModule;
  readonly roles: RolesModule;
  readonly skills: SkillsModule;
  readonly connections: ConnectionsModule;
  readonly chats: ChatsModule;
  readonly taskSpace: TaskSpaceModule;
  readonly workspaceDrawer: WorkspaceDrawerModule;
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

  const runtimeHostEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...(options.hostEnv ?? {})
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

  const modules: SideraCompositionModules = {
    remoteAccess: createRemoteAccessModule({
      dataDir,
      ...(options.networkInterfacesProvider !== undefined
        ? { networkInterfacesProvider: options.networkInterfacesProvider }
        : {})
    }),
    runtimes: createRuntimesModule({
      runtimeEngine,
      dataDir,
      runtimeHostEnv,
      oarVersionChecker
    }),
    roles: createRolesModule({
      profiles: workspace.profiles,
      resolveRuntimeCapabilities
    }),
    skills: createSkillsModule({
      skills: workspace.skills
    }),
    connections: createConnectionsModule({
      mcps: workspace.mcps,
      secretStore: workspace.secretStore
    }),
    chats: createChatsModule({
      workspace,
      dataDir,
      defaultWorkspaceCwd,
      allowedRoots,
      askUserBroker
    }),
    taskSpace: createTaskSpaceModule({
      hub,
      profiles: workspace.profiles,
      dataDir,
      worktreesRoot: dirs.worktrees,
      allowedRoots
    }),
    workspaceDrawer: createWorkspaceDrawerModule({
      allowedRoots
    })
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
    modules,

    dispose(): Promise<void> {
      if (disposePromise !== null) return disposePromise;
      disposePromise = (async () => {
        try {
          modules.chats.dispose();
        } catch {
          // Best-effort module dispose.
        }
        try {
          modules.taskSpace.dispose();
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

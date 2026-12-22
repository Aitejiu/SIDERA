import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createEnvAndFileSecretStore } from '../adapters/secret-store.js';
import { createFsSessionStore } from '../adapters/fs-session-store.js';
import { createSideraRuntimeAdapter } from '../adapters/sidera-runtime.js';
import { createMcpRegistry } from '../assets/mcp-registry.js';
import { createProfileRegistry } from '../assets/profile-registry.js';
import { createSkillRegistry } from '../assets/skill-registry.js';
import { createHandoffPlugin } from '../handoff/index.js';
import {
  AgentNotFoundError,
  AgentValidationError,
  type AgentOpenSessionOptions,
  type AgentPlugin,
  type AgentSession,
  type AgentWorkspace,
  type AgentWorkspaceOptions,
  type RuntimeId,
  type SessionState
} from '../contracts/index.js';
import { createAgentSession } from './agent-session.js';

function assertCwd(cwd: string | undefined): string {
  if (!cwd || cwd.trim().length === 0 || cwd.includes('\0')) {
    throw new AgentValidationError('Session cwd must be a non-empty path without NUL bytes');
  }
  return path.resolve(cwd);
}

export function createAgentWorkspace(options: AgentWorkspaceOptions): AgentWorkspace {
  if (!options.dataDir || options.dataDir.includes('\0')) {
    throw new AgentValidationError('Workspace dataDir must be a non-empty path without NUL bytes');
  }
  const dataDir = path.resolve(options.dataDir);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const runtime = options.runtime ?? createSideraRuntimeAdapter();
  const sessionStore = options.sessionStore ?? createFsSessionStore(dataDir);
  const secretStore = options.secretStore ?? createEnvAndFileSecretStore({ dataDir });
  const skills = createSkillRegistry(dataDir);
  const mcps = createMcpRegistry(dataDir);
  const profiles = createProfileRegistry(dataDir);
  const plugins = options.plugins ?? [];
  const handoffEnabled = options.handoff !== false;
  const registeredPlugins: readonly AgentPlugin[] = handoffEnabled
    ? [...plugins, createHandoffPlugin()]
    : [...plugins];

  const activeSessions = new Map<string, AgentSession>();
  let disposed = false;

  const assertAlive = (): void => {
    if (disposed) {
      throw new AgentValidationError('Workspace has been disposed');
    }
  };

  const buildSession = (state: SessionState): AgentSession => {
    const session = createAgentSession({
      sessionId: state.sessionId,
      initialState: state,
      dataDir,
      runtime,
      sessionStore,
      secretStore,
      skills,
      mcps,
      profiles,
      plugins: registeredPlugins,
      onDispose: (sessionId) => {
        activeSessions.delete(sessionId);
      }
    });
    activeSessions.set(state.sessionId, session);
    return session;
  };

  const createNewSession = async (sessionOptions: AgentOpenSessionOptions): Promise<AgentSession> => {
    const sessionId = sessionOptions.sessionId ?? `sess-${randomUUID()}`;
    const existingState = await sessionStore.loadSessionState(sessionId);
    if (existingState) {
      throw new AgentValidationError(`Session already exists: ${sessionId}`);
    }
    const cwd = assertCwd(sessionOptions.cwd);
    let profile = null;
    if (sessionOptions.profileId !== undefined) {
      profile = profiles.getProfile(sessionOptions.profileId);
      if (!profile) throw new AgentNotFoundError('profile', sessionOptions.profileId);
    } else {
      profile = profiles.getProfile('assistant');
    }
    const runtimeId: RuntimeId =
      sessionOptions.runtimeId ?? profile?.preferredRuntimeId ?? 'claude';
    const now = new Date().toISOString();
    const initialStateMetadata = {
      ...(profile?.metadata ?? {}),
      ...(sessionOptions.metadata ?? {})
    };
    const state: SessionState = {
      sessionId,
      runtimeId,
      cwd,
      ...(sessionOptions.profileId !== undefined ? { profileId: sessionOptions.profileId } : {}),
      providerId: sessionOptions.providerId ?? profile?.preferredProviderId ?? null,
      model: sessionOptions.model ?? profile?.preferredModel ?? null,
      effort: sessionOptions.effort ?? profile?.preferredEffort ?? null,
      title: sessionOptions.title ?? sessionOptions.name ?? '',
      archived: false,
      pinnedAt: null,
      permissionMode: sessionOptions.permissionMode ?? null,
      queuePaused: false,
      revision: 1,
      ...(Object.keys(initialStateMetadata).length > 0
        ? { metadata: initialStateMetadata }
        : {}),
      turnCount: 0,
      nativeCursors: {},
      queuedInputs: [],
      createdAt: now,
      updatedAt: now
    };
    await sessionStore.saveSessionState(sessionId, state);
    return buildSession(state);
  };

  const workspace: AgentWorkspace = {
    dataDir,
    runtime,
    sessionStore,
    secretStore,
    skills,
    mcps,
    profiles,

    async createSession(sessionOptions: AgentOpenSessionOptions): Promise<AgentSession> {
      assertAlive();
      return createNewSession(sessionOptions);
    },

    async openSession(sessionOptions: AgentOpenSessionOptions): Promise<AgentSession> {
      assertAlive();
      if (sessionOptions.sessionId !== undefined) {
        const active = activeSessions.get(sessionOptions.sessionId);
        if (active) return active;
        const existing = await sessionStore.loadSessionState(sessionOptions.sessionId);
        if (existing) {
          return buildSession(existing);
        }
      }
      return createNewSession(sessionOptions);
    },

    hasPlugin(pluginOrId: AgentPlugin | string): boolean {
      if (typeof pluginOrId === 'string') {
        return registeredPlugins.some((plugin) => plugin.id === pluginOrId);
      }
      return registeredPlugins.includes(pluginOrId);
    },

    async listSessions(): Promise<readonly SessionState[]> {
      assertAlive();
      return sessionStore.listSessions();
    },

    async deleteSession(sessionId: string): Promise<void> {
      assertAlive();
      const active = activeSessions.get(sessionId);
      if (active) {
        await active.dispose();
        activeSessions.delete(sessionId);
      }
      await sessionStore.deleteSession(sessionId);
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      const sessions = [...activeSessions.values()];
      activeSessions.clear();
      for (const session of sessions) {
        try {
          await session.dispose();
        } catch {
          // Continue disposing remaining sessions.
        }
      }
    }
  };

  return workspace;
}

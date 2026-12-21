import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createAgentWorkspace,
  type AgentPlugin,
  type AgentSession,
  type AgentWorkspace,
  type RuntimeId,
  type RuntimeMcpServerConfig,
  type RuntimePort
} from '@sidera/agent';
import {
  OrchestrationValidationError,
  type ActorControlOutcome,
  type ActorMcpServerConfig,
  type ActorPort,
  type ActorStreamEvent,
  type ActorTurnRequest,
  type ActorTurnResult,
  type PermissionPolicy
} from '../contracts/index.js';
import { narrowPermissions } from '../primitives/seats/index.js';

export interface L2ActorHostOptions {
  readonly workspace?: AgentWorkspace;
  readonly dataDir?: string;
  readonly runtime?: RuntimePort;
  readonly plugins?: readonly AgentPlugin[];
  readonly handoff?: boolean;
}

export interface L2ActorHost extends ActorPort {
  readonly workspace: AgentWorkspace;
  getWorkspace(): AgentWorkspace;
  getSession(sessionKey: string): AgentSession | undefined;
}

interface MountOverride {
  readonly mcpServers?: readonly ActorMcpServerConfig[];
  readonly appendSystemPrompt?: string;
  readonly effectivePermissions?: PermissionPolicy;
}

function sessionIdForKey(sessionKey: string, resolvedCwd: string): string {
  const digest = createHash('sha256')
    .update(sessionKey)
    .update('\0')
    .update(resolvedCwd)
    .digest('hex')
    .slice(0, 24);
  return `l2-${digest}`;
}

function overrideHasContent(override: MountOverride | undefined): boolean {
  if (!override) return false;
  return (
    (override.mcpServers !== undefined && override.mcpServers.length > 0) ||
    (override.appendSystemPrompt !== undefined &&
      override.appendSystemPrompt.trim().length > 0) ||
    override.effectivePermissions !== undefined
  );
}

function overrideSignature(override: MountOverride | undefined): string {
  if (!override) return '';
  return JSON.stringify({
    mcpServers: override.mcpServers ?? [],
    appendSystemPrompt: override.appendSystemPrompt ?? '',
    effectivePermissions: override.effectivePermissions ?? null
  });
}

export function createL2ActorHost(options: L2ActorHostOptions = {}): L2ActorHost {
  const overrides = new Map<string, MountOverride>();
  const pluginFiredSessions = new Set<string>();
  const mountPlugin: AgentPlugin = {
    id: 'sidera-l3-actor-mount',
    onBeforeMount(ctx) {
      pluginFiredSessions.add(ctx.sessionId);
      const override = overrides.get(ctx.sessionId);
      if (!override) return;
      if (override.appendSystemPrompt && override.appendSystemPrompt.trim().length > 0) {
        ctx.appendSystemPrompt(override.appendSystemPrompt);
      }
      for (const server of override.mcpServers ?? []) {
        ctx.addMcpServer(server as RuntimeMcpServerConfig);
      }
      const permissions = override.effectivePermissions;
      if (permissions) {
        const basePolicy: PermissionPolicy = {
          ...(ctx.permissions.mode !== undefined ? { mode: ctx.permissions.mode } : {}),
          disallowedTools: [...ctx.permissions.disallowedTools],
          ...(ctx.profile.permissions?.writablePaths !== undefined ||
          ctx.permissions.writablePaths.length > 0
            ? { writablePaths: [...ctx.permissions.writablePaths] }
            : {})
        };
        const narrowed = narrowPermissions(basePolicy, permissions);
        if (narrowed.mode !== undefined) {
          ctx.permissions.mode = narrowed.mode;
        }
        ctx.permissions.disallowedTools.splice(
          0,
          ctx.permissions.disallowedTools.length,
          ...(narrowed.disallowedTools ?? [])
        );
        ctx.permissions.writablePaths.splice(
          0,
          ctx.permissions.writablePaths.length,
          ...(narrowed.writablePaths ?? [])
        );
      }
    }
  };

  const ownsWorkspace = options.workspace === undefined;
  let workspace: AgentWorkspace;
  if (options.workspace) {
    workspace = options.workspace;
  } else {
    const dataDir =
      options.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'sidera-l2-actor-host-'));
    workspace = createAgentWorkspace({
      dataDir,
      ...(options.runtime ? { runtime: options.runtime } : {}),
      plugins: [mountPlugin, ...(options.plugins ?? [])],
      handoff: options.handoff ?? false
    });
  }

  const sessions = new Map<string, AgentSession>();
  const mountedSessions = new Set<string>();
  const appliedOverrideSignatures = new Map<string, string>();

  const assertMountPluginAvailable = (profileId: string | undefined): void => {
    if (!ownsWorkspace) {
      throw new OrchestrationValidationError(
        'L3 mount overrides require an L2 workspace created by createL2ActorHost; external workspace does not register sidera-l3-actor-mount'
      );
    }
    const activeProfileId = profileId ?? 'assistant';
    const profile = workspace.profiles.getProfile(activeProfileId);
    if (
      profile?.pluginIds &&
      profile.pluginIds.length > 0 &&
      !profile.pluginIds.includes('sidera-l3-actor-mount')
    ) {
      throw new OrchestrationValidationError(
        `Profile "${activeProfileId}" pluginIds excludes sidera-l3-actor-mount; cannot apply L3 mount overrides`
      );
    }
  };

  const emitStream = (request: ActorTurnRequest, event: ActorStreamEvent): void => {
    if (!request.onEvent) return;
    try {
      request.onEvent(event);
    } catch {
      // Stream observers must not break actor execution.
    }
  };

  return {
    workspace,

    getWorkspace(): AgentWorkspace {
      return workspace;
    },

    getSession(sessionKey: string): AgentSession | undefined {
      return sessions.get(sessionKey);
    },

    async runTurn(request: ActorTurnRequest): Promise<ActorTurnResult> {
      if (typeof request.sessionKey !== 'string' || request.sessionKey.trim().length === 0) {
        throw new OrchestrationValidationError('sessionKey must be a non-empty string');
      }
      if (typeof request.runtimeId !== 'string' || request.runtimeId.trim().length === 0) {
        throw new OrchestrationValidationError('runtimeId must be a non-empty string');
      }
      if (typeof request.cwd !== 'string' || request.cwd.trim().length === 0) {
        throw new OrchestrationValidationError('cwd must be a non-empty string');
      }
      if (request.signal?.aborted) {
        return { assistantText: '', outcome: 'aborted', sessionKey: request.sessionKey };
      }
      const resolvedCwd = path.resolve(request.cwd);
      const targetRuntimeId = request.runtimeId as RuntimeId;
      let session = sessions.get(request.sessionKey);
      if (session && path.resolve(session.state.cwd) !== resolvedCwd) {
        const previous = session;
        sessions.delete(request.sessionKey);
        mountedSessions.delete(previous.id);
        appliedOverrideSignatures.delete(previous.id);
        pluginFiredSessions.delete(previous.id);
        await previous.dispose();
        session = undefined;
      }
      const override: MountOverride = {
        ...(request.mcpServers !== undefined ? { mcpServers: request.mcpServers } : {}),
        ...(request.appendSystemPrompt !== undefined
          ? { appendSystemPrompt: request.appendSystemPrompt }
          : {}),
        ...(request.effectivePermissions !== undefined
          ? { effectivePermissions: request.effectivePermissions }
          : {})
      };
      const signature = overrideSignature(override);
      let needsFreshMount = false;

      try {
        if (!session) {
          session = await workspace.openSession({
            sessionId: sessionIdForKey(request.sessionKey, resolvedCwd),
            cwd: resolvedCwd,
            runtimeId: targetRuntimeId,
            ...(request.profileId !== undefined ? { profileId: request.profileId } : {}),
            ...(request.model !== undefined ? { model: request.model } : {}),
            ...(request.effort !== undefined ? { effort: request.effort } : {})
          });
          sessions.set(request.sessionKey, session);
          needsFreshMount = true;
        } else {
          if (request.profileId !== undefined && session.profileId !== request.profileId) {
            await session.setProfile(request.profileId);
            needsFreshMount = true;
          }
          if (session.runtimeId !== targetRuntimeId) {
            await session.switchRuntime(targetRuntimeId, {
              ...(request.model !== undefined ? { model: request.model } : {}),
              ...(request.effort !== undefined ? { effort: request.effort } : {})
            });
            needsFreshMount = true;
          } else if (
            (request.model !== undefined && request.model !== (session.state.model ?? undefined)) ||
            (request.effort !== undefined && request.effort !== (session.state.effort ?? undefined))
          ) {
            await session.switchRuntime(targetRuntimeId, {
              ...(request.model !== undefined ? { model: request.model } : {}),
              ...(request.effort !== undefined ? { effort: request.effort } : {})
            });
          }
        }

        const sessionId = session.id;
        if (overrideHasContent(override)) {
          assertMountPluginAvailable(session.profileId ?? request.profileId);
        }
        const previousSignature = appliedOverrideSignatures.get(sessionId);
        if (
          mountedSessions.has(sessionId) &&
          previousSignature !== undefined &&
          previousSignature !== signature
        ) {
          await session.setProfile(session.profileId ?? 'assistant');
          needsFreshMount = true;
        }
        if (!mountedSessions.has(sessionId)) {
          needsFreshMount = true;
        }
        if (needsFreshMount) {
          pluginFiredSessions.delete(sessionId);
        }
        overrides.set(sessionId, override);

        const unsubscribe = request.onEvent
          ? session.events((event) => {
              const timestamp = new Date().toISOString();
              if (event.kind === 'text_delta') {
                emitStream(request, { kind: 'text_delta', text: event.text, timestamp });
              } else if (event.kind === 'tool_call') {
                emitStream(request, {
                  kind: 'tool_call',
                  callId: event.callId,
                  toolName: event.toolName,
                  status: event.status,
                  timestamp
                });
              } else if (event.kind === 'turn_ended') {
                emitStream(request, {
                  kind: 'turn_ended',
                  status: event.outcome,
                  ...(event.errorMessage !== undefined
                    ? { errorMessage: event.errorMessage }
                    : {}),
                  timestamp
                });
              } else if (event.kind === 'status') {
                emitStream(request, {
                  kind: 'status',
                  status: event.status,
                  timestamp
                });
              }
            })
          : () => {};

        const onSignalAbort = (): void => {
          if (session) {
            void session.interrupt().catch(() => {});
          }
        };
        request.signal?.addEventListener('abort', onSignalAbort, { once: true });
        try {
          const turn = await session.send(request.prompt, {
            ...(request.inputId !== undefined ? { inputId: request.inputId } : {})
          });
          if (overrideHasContent(override) && !pluginFiredSessions.has(sessionId)) {
            throw new OrchestrationValidationError(
              `sidera-l3-actor-mount plugin did not fire for L2 session ${sessionId}; refusing to run with unmounted L3 overrides`
            );
          }
          mountedSessions.add(sessionId);
          appliedOverrideSignatures.set(sessionId, signature);
          return {
            assistantText: turn.assistantText,
            outcome: turn.outcome,
            ...(turn.errorMessage !== undefined ? { errorMessage: turn.errorMessage } : {}),
            sessionKey: request.sessionKey,
            sessionId,
            turnId: turn.turnId
          };
        } finally {
          request.signal?.removeEventListener('abort', onSignalAbort);
          unsubscribe();
          overrides.delete(sessionId);
        }
      } catch (err) {
        if (err instanceof OrchestrationValidationError) throw err;
        const message = err instanceof Error ? err.message : String(err);
        return {
          assistantText: '',
          outcome: request.signal?.aborted ? 'aborted' : 'failed',
          errorMessage: message,
          sessionKey: request.sessionKey,
          ...(session ? { sessionId: session.id } : {})
        };
      }
    },

    async interrupt(sessionKey: string): Promise<ActorControlOutcome> {
      const session = sessions.get(sessionKey);
      if (!session) return { accepted: false, reason: 'no_active_session' };
      const outcome = await session.interrupt();
      return {
        accepted: outcome.accepted,
        ...(outcome.reason !== undefined ? { reason: outcome.reason } : {})
      };
    },

    async disposeSession(sessionKey: string): Promise<void> {
      const session = sessions.get(sessionKey);
      if (!session) return;
      sessions.delete(sessionKey);
      mountedSessions.delete(session.id);
      appliedOverrideSignatures.delete(session.id);
      pluginFiredSessions.delete(session.id);
      await session.dispose();
    },

    async dispose(): Promise<void> {
      const activeSessions = [...sessions.values()];
      sessions.clear();
      mountedSessions.clear();
      appliedOverrideSignatures.clear();
      pluginFiredSessions.clear();
      for (const session of activeSessions) {
        try {
          await session.dispose();
        } catch {
          // Continue disposing remaining sessions.
        }
      }
      if (ownsWorkspace) {
        await workspace.dispose();
      }
    }
  };
}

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

function sessionIdForKey(sessionKey: string): string {
  const digest = createHash('sha256').update(sessionKey).digest('hex').slice(0, 24);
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
  const mountPlugin: AgentPlugin = {
    id: 'sidera-l3-actor-mount',
    onBeforeMount(ctx) {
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
        if (permissions.mode !== undefined) {
          ctx.permissions.mode = permissions.mode;
        }
        for (const tool of permissions.disallowedTools ?? []) {
          if (!ctx.permissions.disallowedTools.includes(tool)) {
            ctx.permissions.disallowedTools.push(tool);
          }
        }
        if (permissions.writablePaths !== undefined) {
          ctx.permissions.writablePaths.splice(
            0,
            ctx.permissions.writablePaths.length,
            ...permissions.writablePaths
          );
        }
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
      const targetRuntimeId = request.runtimeId as RuntimeId;
      let session = sessions.get(request.sessionKey);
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

      try {
        if (!session) {
          session = await workspace.openSession({
            sessionId: sessionIdForKey(request.sessionKey),
            cwd: request.cwd,
            runtimeId: targetRuntimeId,
            ...(request.profileId !== undefined ? { profileId: request.profileId } : {}),
            ...(request.model !== undefined ? { model: request.model } : {}),
            ...(request.effort !== undefined ? { effort: request.effort } : {})
          });
          sessions.set(request.sessionKey, session);
        } else {
          if (request.profileId !== undefined && session.profileId !== request.profileId) {
            await session.setProfile(request.profileId);
          }
          if (session.runtimeId !== targetRuntimeId) {
            await session.switchRuntime(targetRuntimeId, {
              ...(request.model !== undefined ? { model: request.model } : {}),
              ...(request.effort !== undefined ? { effort: request.effort } : {})
            });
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
        const previousSignature = appliedOverrideSignatures.get(sessionId);
        if (
          mountedSessions.has(sessionId) &&
          overrideHasContent(override) &&
          previousSignature !== signature
        ) {
          await session.setProfile(session.profileId ?? 'assistant');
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
      await session.dispose();
    },

    async dispose(): Promise<void> {
      const activeSessions = [...sessions.values()];
      sessions.clear();
      mountedSessions.clear();
      appliedOverrideSignatures.clear();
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

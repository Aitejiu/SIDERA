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

export interface L3MountOverride {
  readonly mcpServers?: readonly ActorMcpServerConfig[];
  readonly appendSystemPrompt?: string;
  readonly effectivePermissions?: PermissionPolicy;
  readonly env?: Readonly<Record<string, string | null>>;
}

export interface L3MountOverrideController {
  setOverride(sessionId: string, override: L3MountOverride): void;
  deleteOverride(sessionId: string): void;
  setQueuedOverride(sessionId: string, override: L3MountOverride): void;
  deleteQueuedOverride(sessionId: string): void;
  getMountedSignature(sessionId: string): string | undefined;
  clearSession(sessionId: string): void;
}

export const L3_MOUNT_PLUGIN_SYMBOL: unique symbol = Symbol.for('sidera.l3.actorMountPlugin');

export interface L3ActorMountPlugin extends AgentPlugin {
  readonly id: 'sidera-l3-actor-mount';
  /** Internal capability brand so createL2ActorHost can bind to an externally registered plugin instance. */
  readonly [L3_MOUNT_PLUGIN_SYMBOL]: L3MountOverrideController;
}

export function createL3ActorMountPlugin(): L3ActorMountPlugin {
  const overrides = new Map<string, L3MountOverride>();
  const queuedOverrides = new Map<string, L3MountOverride>();
  const mountedSignatures = new Map<string, string>();
  const controller: L3MountOverrideController = {
    setOverride(sessionId: string, override: L3MountOverride): void {
      overrides.set(sessionId, override);
    },
    deleteOverride(sessionId: string): void {
      overrides.delete(sessionId);
    },
    setQueuedOverride(sessionId: string, override: L3MountOverride): void {
      queuedOverrides.set(sessionId, override);
    },
    deleteQueuedOverride(sessionId: string): void {
      queuedOverrides.delete(sessionId);
    },
    getMountedSignature(sessionId: string): string | undefined {
      return mountedSignatures.get(sessionId);
    },
    clearSession(sessionId: string): void {
      overrides.delete(sessionId);
      queuedOverrides.delete(sessionId);
      mountedSignatures.delete(sessionId);
    }
  };

  return {
    id: 'sidera-l3-actor-mount',
    [L3_MOUNT_PLUGIN_SYMBOL]: controller,
    onBeforeMount(ctx) {
      const syncOverride = overrides.get(ctx.sessionId);
      const queuedOverride = queuedOverrides.get(ctx.sessionId);
      queuedOverrides.delete(ctx.sessionId);
      const override = syncOverride ?? queuedOverride;
      mountedSignatures.set(
        ctx.sessionId,
        overrideHasContent(override) ? overrideSignature(override) : ''
      );
      if (!override) return;
      if (override.appendSystemPrompt && override.appendSystemPrompt.trim().length > 0) {
        ctx.appendSystemPrompt(override.appendSystemPrompt);
      }
      for (const server of override.mcpServers ?? []) {
        ctx.addMcpServer(server as RuntimeMcpServerConfig);
      }
      for (const [key, value] of Object.entries(override.env ?? {})) {
        ctx.setEnv(key, value);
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
    },
    onDispose(ctx) {
      mountedSignatures.delete(ctx.sessionId);
      queuedOverrides.delete(ctx.sessionId);
    }
  };
}

export interface L2ActorHostOptions {
  readonly workspace?: AgentWorkspace;
  readonly mountPlugin?: L3ActorMountPlugin;
  readonly dataDir?: string;
  readonly runtime?: RuntimePort;
  readonly plugins?: readonly AgentPlugin[];
  readonly handoff?: boolean;
}

export interface L2ActorHost extends ActorPort {
  readonly workspace: AgentWorkspace;
  readonly mountPlugin: L3ActorMountPlugin;
  getWorkspace(): AgentWorkspace;
  getSession(sessionKey: string): AgentSession | undefined;
  bindSession(sessionKey: string, sessionId: string | null): void;
  getBoundSessionId(sessionKey: string): string | undefined;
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

function overrideHasContent(override: L3MountOverride | undefined): boolean {
  if (!override) return false;
  return (
    (override.mcpServers !== undefined && override.mcpServers.length > 0) ||
    (override.appendSystemPrompt !== undefined &&
      override.appendSystemPrompt.trim().length > 0) ||
    override.effectivePermissions !== undefined ||
    (override.env !== undefined && Object.keys(override.env).length > 0)
  );
}

function overrideSignature(override: L3MountOverride | undefined): string {
  if (!override) return '';
  return JSON.stringify({
    mcpServers: override.mcpServers ?? [],
    appendSystemPrompt: override.appendSystemPrompt ?? '',
    effectivePermissions: override.effectivePermissions ?? null,
    env: override.env ?? {}
  });
}

function isBusyError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = (err as { readonly code?: unknown }).code;
  const name = (err as { readonly name?: unknown }).name;
  return code === 'turn_active' || code === 'session_busy' || name === 'AgentBusyError';
}

export function createL2ActorHost(options: L2ActorHostOptions = {}): L2ActorHost {
  const mountPlugin = options.mountPlugin ?? createL3ActorMountPlugin();
  const controller = mountPlugin[L3_MOUNT_PLUGIN_SYMBOL];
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
  const boundSessionIds = new Map<string, string>();
  const ownedSessions = new Set<string>();

  const assertOverrideMountSupported = (profileId: string | undefined): void => {
    if (!ownsWorkspace) {
      if (!options.mountPlugin) {
        throw new OrchestrationValidationError(
          'L3 mount overrides require L3ActorMountPlugin registered on the external L2 workspace; pass the registered mountPlugin option to createL2ActorHost'
        );
      }
      if (typeof workspace.hasPlugin === 'function' && !workspace.hasPlugin(mountPlugin)) {
        throw new OrchestrationValidationError(
          'The provided L3ActorMountPlugin instance is not registered on the external L2 workspace; refusing to open session or run with unmounted L3 overrides'
        );
      }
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

  const enqueueQueuedTurn = async (
    request: ActorTurnRequest,
    session: AgentSession
  ): Promise<ActorTurnResult> => {
    const queued = await session.enqueue(
      request.prompt,
      request.inputId !== undefined ? { inputId: request.inputId } : undefined
    );
    return {
      assistantText: '',
      outcome: 'queued',
      sessionKey: request.sessionKey,
      sessionId: session.id,
      queuedInputId: queued.queueId
    };
  };

  return {
    workspace,
    mountPlugin,

    getWorkspace(): AgentWorkspace {
      return workspace;
    },

    getSession(sessionKey: string): AgentSession | undefined {
      return sessions.get(sessionKey);
    },

    bindSession(sessionKey: string, sessionId: string | null): void {
      if (typeof sessionKey !== 'string' || sessionKey.trim().length === 0) {
        throw new OrchestrationValidationError('sessionKey must be a non-empty string');
      }
      const prevSession = sessions.get(sessionKey);
      const trimmed = typeof sessionId === 'string' ? sessionId.trim() : '';
      const isUnbind = sessionId === null || trimmed.length === 0;
      if (prevSession && (isUnbind || prevSession.id !== trimmed)) {
        controller.deleteOverride(prevSession.id);
        controller.deleteQueuedOverride(prevSession.id);
      }
      if (isUnbind) {
        boundSessionIds.delete(sessionKey);
        return;
      }
      boundSessionIds.set(sessionKey, trimmed);
    },

    getBoundSessionId(sessionKey: string): string | undefined {
      return boundSessionIds.get(sessionKey);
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
      const explicitSessionId = request.sessionId?.trim() || boundSessionIds.get(request.sessionKey);
      let session = sessions.get(request.sessionKey);

      const override: L3MountOverride = {
        ...(request.mcpServers !== undefined ? { mcpServers: request.mcpServers } : {}),
        ...(request.appendSystemPrompt !== undefined
          ? { appendSystemPrompt: request.appendSystemPrompt }
          : {}),
        ...(request.effectivePermissions !== undefined
          ? { effectivePermissions: request.effectivePermissions }
          : {}),
        ...(request.env !== undefined ? { env: request.env } : {})
      };
      const hasOverride = overrideHasContent(override);
      const signature = hasOverride ? overrideSignature(override) : '';
      if (hasOverride) {
        assertOverrideMountSupported(session?.profileId ?? request.profileId);
      }

      if (session && explicitSessionId !== undefined && session.id !== explicitSessionId) {
        const previous = session;
        sessions.delete(request.sessionKey);
        controller.deleteOverride(previous.id);
        controller.deleteQueuedOverride(previous.id);
        if (ownedSessions.has(previous.id)) {
          ownedSessions.delete(previous.id);
          controller.clearSession(previous.id);
          await previous.dispose();
        }
        session = undefined;
      }

      if (
        session &&
        explicitSessionId === undefined &&
        path.resolve(session.state.cwd) !== resolvedCwd
      ) {
        const previous = session;
        sessions.delete(request.sessionKey);
        controller.deleteOverride(previous.id);
        controller.deleteQueuedOverride(previous.id);
        if (ownedSessions.has(previous.id)) {
          ownedSessions.delete(previous.id);
          controller.clearSession(previous.id);
          await previous.dispose();
        }
        session = undefined;
      }

      try {
        if (!session) {
          const openSessionId =
            explicitSessionId ?? sessionIdForKey(request.sessionKey, resolvedCwd);
          session = await workspace.openSession({
            sessionId: openSessionId,
            cwd: resolvedCwd,
            runtimeId: targetRuntimeId,
            ...(request.profileId !== undefined ? { profileId: request.profileId } : {}),
            ...(request.providerId !== undefined ? { providerId: request.providerId } : {}),
            ...(request.model !== undefined ? { model: request.model } : {}),
            ...(request.effort !== undefined ? { effort: request.effort } : {})
          });
          sessions.set(request.sessionKey, session);
          if (explicitSessionId === undefined) {
            ownedSessions.add(session.id);
          }
        }

        if (hasOverride && session.profileId !== request.profileId) {
          assertOverrideMountSupported(session.profileId ?? request.profileId);
        }

        if (request.deliveryMode === 'enqueue_if_busy' && session.isBusy) {
          if (hasOverride) {
            assertOverrideMountSupported(session.profileId ?? request.profileId);
            if (controller.getMountedSignature(session.id) === undefined) {
              controller.setQueuedOverride(session.id, override);
            }
          }
          return await enqueueQueuedTurn(request, session);
        }

        if (
          explicitSessionId !== undefined &&
          path.resolve(session.state.cwd) !== resolvedCwd
        ) {
          await session.setCwd(resolvedCwd);
        }

        if (request.profileId !== undefined && session.profileId !== request.profileId) {
          await session.setProfile(request.profileId);
        }

        if (
          request.providerId !== undefined &&
          (session.state.providerId ?? undefined) !== request.providerId
        ) {
          await session.updateSettings({ providerId: request.providerId });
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

        const sessionId = session.id;
        if (hasOverride) {
          assertOverrideMountSupported(session.profileId ?? request.profileId);
        }
        const currentSignature = controller.getMountedSignature(sessionId);
        if (currentSignature !== undefined && currentSignature !== signature) {
          await session.setProfile(session.profileId ?? 'assistant');
        }
        controller.setOverride(sessionId, override);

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
          let turn: Awaited<ReturnType<AgentSession['send']>>;
          try {
            turn = await session.send(request.prompt, {
              ...(request.inputId !== undefined ? { inputId: request.inputId } : {})
            });
          } catch (err) {
            if (request.deliveryMode === 'enqueue_if_busy' && isBusyError(err)) {
              if (hasOverride) {
                assertOverrideMountSupported(session.profileId ?? request.profileId);
                if (controller.getMountedSignature(session.id) === undefined) {
                  controller.setQueuedOverride(session.id, override);
                }
              }
              return await enqueueQueuedTurn(request, session);
            }
            throw err;
          }
          if (hasOverride && controller.getMountedSignature(sessionId) !== signature) {
            throw new OrchestrationValidationError(
              `sidera-l3-actor-mount plugin did not mount the expected override signature for L2 session ${sessionId}; refusing to run with unmounted L3 overrides`
            );
          }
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
          controller.deleteOverride(sessionId);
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
      controller.deleteOverride(session.id);
      controller.deleteQueuedOverride(session.id);
      if (ownedSessions.has(session.id)) {
        ownedSessions.delete(session.id);
        controller.clearSession(session.id);
        await session.dispose();
      }
    },

    async dispose(): Promise<void> {
      const activeSessions = [...sessions.values()];
      sessions.clear();
      for (const session of activeSessions) {
        controller.deleteOverride(session.id);
        controller.deleteQueuedOverride(session.id);
        if (ownedSessions.has(session.id)) {
          ownedSessions.delete(session.id);
          controller.clearSession(session.id);
          try {
            await session.dispose();
          } catch {
            // Continue disposing remaining sessions.
          }
        }
      }
      ownedSessions.clear();
      if (ownsWorkspace) {
        await workspace.dispose();
      }
    }
  };
}

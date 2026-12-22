import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  AgentError,
  AgentNotFoundError,
  AgentRevisionConflictError,
  AgentValidationError,
  type AgentAttachment,
  type AgentCompactionResult,
  type AgentPlugin,
  type AgentProfile,
  type AgentProfileRegistry,
  type AgentSendInput,
  type AgentSendOptions,
  type AgentSession,
  type AgentSessionEvent,
  type AgentSideQuestionOptions,
  type AgentSideQuestionResult,
  type AgentUserQuestionItem,
  type BeforeMountPluginContext,
  type HandoffAppliedDetails,
  type LedgerCompactionCheckpointEntry,
  type LedgerEntry,
  type LedgerFileChange,
  type LedgerFilter,
  type LedgerSearchHit,
  type LedgerToolSummary,
  type LedgerTurnCompletedEntry,
  type McpRegistry,
  type PendingUserQuestion,
  type PromptEnvelope,
  type QueuedAgentInput,
  type QueuedAgentInputPatch,
  type RuntimeCompactionCheckpoint,
  type RuntimeCompactionMountConfig,
  type RuntimeInstructionMountInput,
  type RuntimeMcpServerConfig,
  type RuntimeOpenSessionOptions,
  type RuntimePermissionMode,
  type RuntimePermissionMountInput,
  type RuntimePort,
  type RuntimePromptImage,
  type RuntimePromptOptions,
  type RuntimeSessionControlOutcome,
  type RuntimeSessionEvent,
  type RuntimeSessionPort,
  type RuntimeSkillMountEntry,
  type RuntimeStaticCapabilities,
  type RuntimeTokenTotals,
  type SecretStorePort,
  type SessionMetadataPatch,
  type SessionMutationOptions,
  type SessionSettingsPatch,
  type SessionState,
  type SessionStorePort,
  type SkillRegistry,
  type TurnExecutionResult,
  type UserQuestionAnswers
} from '../contracts/index.js';
import {
  createToolPreview,
  shouldOffloadToolOutput
} from '../ledger/index.js';
import { InputQueue } from './input-queue.js';

type AgentEventPayload = AgentSessionEvent extends infer E
  ? E extends { readonly seq: number }
    ? Omit<E, 'seq'>
    : never
  : never;

const MAX_RETAINED_EVENTS = 2000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function toRuntimeInputId(id: string | undefined): string {
  return id !== undefined && UUID_RE.test(id) ? id : randomUUID();
}

function normalizeUserQuestionItems(raw: unknown): AgentUserQuestionItem[] {
  if (!Array.isArray(raw)) return [];
  const items: AgentUserQuestionItem[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.question !== 'string' || record.question.trim().length === 0) continue;
    let options: string[] | undefined;
    if (Array.isArray(record.options)) {
      const collected: string[] = [];
      for (const option of record.options) {
        if (typeof option === 'string' && option.length > 0) {
          collected.push(option);
        } else if (typeof option === 'object' && option !== null && !Array.isArray(option)) {
          const label = (option as Record<string, unknown>).label;
          if (typeof label === 'string' && label.length > 0) {
            collected.push(label);
          }
        }
      }
      if (collected.length > 0) options = collected;
    }
    items.push({
      ...(typeof record.id === 'string' && record.id.length > 0 ? { id: record.id } : {}),
      question: record.question,
      ...(options !== undefined ? { options } : {}),
      ...(typeof record.multiSelect === 'boolean' ? { multiSelect: record.multiSelect } : {})
    });
  }
  return items;
}

interface ToolCallAccumulator {
  readonly callId: string;
  toolName: string;
  input?: unknown;
  status: 'started' | 'completed' | 'failed';
  outputText?: string;
  fileChanges?: readonly LedgerFileChange[];
}

interface ActiveTurnState {
  readonly turnNumber: number;
  readonly turnId: string;
  readonly cleanUserText: string;
  readonly outgoingText: string;
  readonly images: readonly RuntimePromptImage[];
  readonly attachments?: readonly AgentAttachment[];
  assistantText: string;
  reasoningText: string;
  readonly toolCalls: Map<string, ToolCallAccumulator>;
  readonly toolOrder: string[];
  readonly fileChanges: LedgerFileChange[];
  readonly fileChangeKeys: Set<string>;
  usage?: TurnExecutionResult['usage'];
  contextUsage?: TurnExecutionResult['contextUsage'];
  readonly checkpoints: RuntimeCompactionCheckpoint[];
  outcome?: 'completed' | 'aborted' | 'failed';
  errorMessage?: string;
  failureClass?: string;
  forkAnchor?: string;
  resolveEnd: () => void;
}

export interface AgentSessionDeps {
  readonly sessionId: string;
  readonly initialState: SessionState;
  readonly dataDir: string;
  readonly runtime: RuntimePort;
  readonly sessionStore: SessionStorePort;
  readonly secretStore: SecretStorePort;
  readonly skills: SkillRegistry;
  readonly mcps: McpRegistry;
  readonly profiles: AgentProfileRegistry;
  readonly plugins: readonly AgentPlugin[];
  readonly onDispose?: (sessionId: string) => void;
}

export function createAgentSession(deps: AgentSessionDeps): AgentSession {
  return new AgentSessionImpl(deps);
}

class AgentSessionImpl implements AgentSession {
  readonly id: string;
  private readonly dataDir: string;
  private readonly runtime: RuntimePort;
  private readonly sessionStore: SessionStorePort;
  private readonly secretStore: SecretStorePort;
  private readonly skills: SkillRegistry;
  private readonly mcps: McpRegistry;
  private readonly profiles: AgentProfileRegistry;
  private readonly workspacePlugins: readonly AgentPlugin[];
  private readonly onDispose?: (sessionId: string) => void;

  private stateValue: SessionState;
  private readonly queue: InputQueue;
  private runtimeSession: RuntimeSessionPort | null = null;
  private unsubscribeRuntime: (() => void) | null = null;
  private activePlugins: AgentPlugin[] = [];
  private activeRuntimeCapabilities: RuntimeStaticCapabilities | undefined;
  private readonly runtimeCapabilitiesCache = new Map<
    string,
    RuntimeStaticCapabilities | undefined
  >();
  private activeTurn: ActiveTurnState | null = null;
  private currentTurnActive = false;
  private busy = false;
  private queuePaused = false;
  private queueTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private nextLedgerSeqValue: number | null = null;
  private lastRuntimeCheckpoint: RuntimeCompactionCheckpoint | null = null;
  private eventSeq = 0;
  private readonly retainedEvents: AgentSessionEvent[] = [];
  private readonly subscribers = new Set<(event: AgentSessionEvent) => void>();
  private readonly pendingQuestions = new Map<
    string,
    {
      readonly snapshot: PendingUserQuestion;
      readonly resolveMcp?: (answers: UserQuestionAnswers) => void;
      readonly rejectMcp?: (err: Error) => void;
      readonly cleanup?: () => void;
    }
  >();
  private readonly unsupportedUserQuestionsRuntimes = new Set<string>();

  constructor(deps: AgentSessionDeps) {
    this.id = deps.sessionId;
    this.stateValue = deps.initialState;
    this.queuePaused = deps.initialState.queuePaused === true;
    this.dataDir = deps.dataDir;
    this.runtime = deps.runtime;
    this.sessionStore = deps.sessionStore;
    this.secretStore = deps.secretStore;
    this.skills = deps.skills;
    this.mcps = deps.mcps;
    this.profiles = deps.profiles;
    this.workspacePlugins = deps.plugins;
    this.onDispose = deps.onDispose;
    this.queue = new InputQueue(deps.initialState.queuedInputs);
  }

  get runtimeId(): string {
    return this.stateValue.runtimeId;
  }

  get profileId(): string | undefined {
    return this.stateValue.profileId;
  }

  get isBusy(): boolean {
    return this.busy || this.currentTurnActive;
  }

  get state(): SessionState {
    return this.snapshotState();
  }

  private assertAlive(): void {
    if (this.disposed) {
      throw new AgentError('session_disposed', `Session "${this.id}" has been disposed`);
    }
  }

  private snapshotState(): SessionState {
    return {
      ...this.stateValue,
      ...(this.stateValue.metadata !== undefined
        ? { metadata: { ...this.stateValue.metadata } }
        : {}),
      nativeCursors: { ...this.stateValue.nativeCursors },
      queuedInputs: [...this.stateValue.queuedInputs]
    };
  }

  private emitAgentEvent(payload: AgentEventPayload): AgentSessionEvent {
    const event = { ...payload, seq: this.eventSeq } as AgentSessionEvent;
    this.eventSeq += 1;
    this.retainedEvents.push(event);
    if (this.retainedEvents.length > MAX_RETAINED_EVENTS) {
      this.retainedEvents.splice(0, this.retainedEvents.length - MAX_RETAINED_EVENTS);
    }
    for (const subscriber of [...this.subscribers]) {
      subscriber(event);
    }
    return event;
  }

  private async nextLedgerSeq(): Promise<number> {
    let seq = this.nextLedgerSeqValue;
    if (seq === null) {
      const entries = await this.sessionStore.readLedgerEntries(this.id);
      seq = entries.reduce((max, entry) => Math.max(max, entry.seq), 0) + 1;
    }
    this.nextLedgerSeqValue = seq + 1;
    return seq;
  }

  private async persistState(nextState: SessionState): Promise<void> {
    this.stateValue = nextState;
    await this.sessionStore.saveSessionState(this.id, nextState);
  }

  private async persistQueueState(): Promise<void> {
    const queuedInputs = this.queue.list();
    await this.persistState({
      ...this.stateValue,
      queuedInputs,
      queuePaused: this.queuePaused,
      updatedAt: new Date().toISOString()
    });
    this.emitAgentEvent({
      kind: 'queue_updated',
      queuedInputs,
      queuePaused: this.queuePaused
    });
  }

  private checkSessionRevision(expectedRevision?: number): number {
    const currentRev = this.stateValue.revision ?? 1;
    if (expectedRevision !== undefined && expectedRevision !== currentRev) {
      throw new AgentRevisionConflictError('session', this.id, expectedRevision, currentRev);
    }
    return currentRev;
  }

  private emitSessionUpdated(): void {
    this.emitAgentEvent({ kind: 'session_updated', state: this.snapshotState() });
  }

  private removePendingQuestion(requestId: string) {
    const entry = this.pendingQuestions.get(requestId);
    if (!entry) return undefined;
    this.pendingQuestions.delete(requestId);
    entry.cleanup?.();
    return entry;
  }

  private clearAllPendingQuestions(reason: string): void {
    for (const requestId of [...this.pendingQuestions.keys()]) {
      const entry = this.removePendingQuestion(requestId);
      if (!entry?.rejectMcp) continue;
      try {
        entry.rejectMcp(new AgentError('question_cancelled', reason));
      } catch {
        // Preserve cleanup progress even if an MCP waiter handler throws synchronously.
      }
    }
  }

  private resolveProfile(): AgentProfile {
    const profileId = this.stateValue.profileId ?? 'assistant';
    const profile = this.profiles.getProfile(profileId);
    if (!profile) throw new AgentNotFoundError('profile', profileId);
    return profile;
  }

  private selectPlugins(profile: AgentProfile): AgentPlugin[] {
    if (profile.pluginIds && profile.pluginIds.length > 0) {
      const wanted = new Set(profile.pluginIds);
      return this.workspacePlugins.filter(
        (plugin) => wanted.has(plugin.id) || plugin.id === 'sidera-handoff'
      );
    }
    return [...this.workspacePlugins];
  }

  private async resolveRuntimeCapabilities(
    runtimeId: string
  ): Promise<RuntimeStaticCapabilities | undefined> {
    if (this.runtimeCapabilitiesCache.has(runtimeId)) {
      return this.runtimeCapabilitiesCache.get(runtimeId);
    }
    let capabilities: RuntimeStaticCapabilities | undefined;
    try {
      const probe = await this.runtime.probe(runtimeId);
      capabilities = probe.capabilities;
    } catch {
      capabilities = undefined;
    }
    this.runtimeCapabilitiesCache.set(runtimeId, capabilities);
    return capabilities;
  }

  private async disposeActivePlugins(): Promise<void> {
    const plugins = this.activePlugins;
    this.activePlugins = [];
    for (const plugin of plugins) {
      if (!plugin.onDispose) continue;
      try {
        await plugin.onDispose({ sessionId: this.id });
      } catch {
        // Continue disposing remaining plugins and runtime resources.
      }
    }
  }

  private async ensureRuntimeSession(): Promise<RuntimeSessionPort> {
    if (this.runtimeSession) return this.runtimeSession;
    const profile = this.resolveProfile();
    const runtimeId = this.stateValue.runtimeId;
    const cwd = this.stateValue.cwd;
    const activePlugins = this.selectPlugins(profile);
    const runtimeCapabilities = await this.resolveRuntimeCapabilities(runtimeId);
    this.activeRuntimeCapabilities = runtimeCapabilities;
    this.activePlugins = [];
    const pluginEnv: Record<string, string | null> = {};
    const appendSystemPrompts: string[] = [];
    const pluginMcpServers: RuntimeMcpServerConfig[] = [];
    const pluginSkills: RuntimeSkillMountEntry[] = [];
    const effectiveMode = this.stateValue.permissionMode ?? profile.permissions?.mode;
    const permissions: {
      mode?: RuntimePermissionMode;
      readonly disallowedTools: string[];
      readonly writablePaths: string[];
    } = {
      ...(effectiveMode ? { mode: effectiveMode } : {}),
      disallowedTools: [...(profile.permissions?.disallowedTools ?? [])],
      writablePaths: [...(profile.permissions?.writablePaths ?? [])]
    };
    let nativeAutoMemory: 'inherit' | 'off' | undefined = profile.nativeAutoMemory;
    let compaction: RuntimeCompactionMountConfig | undefined = profile.compaction
      ? { ...profile.compaction }
      : undefined;

    const pluginContext: BeforeMountPluginContext = {
      sessionId: this.id,
      runtimeId,
      cwd,
      profile,
      state: this.snapshotState(),
      secretStore: this.secretStore,
      sessionStore: this.sessionStore,
      ...(runtimeCapabilities !== undefined ? { runtimeCapabilities } : {}),
      env: pluginEnv,
      appendSystemPrompts,
      mcpServers: pluginMcpServers,
      skills: pluginSkills,
      permissions,
      ...(nativeAutoMemory !== undefined ? { nativeAutoMemory } : {}),
      ...(compaction !== undefined ? { compaction } : {}),
      appendSystemPrompt(text: string) {
        if (text.length > 0) appendSystemPrompts.push(text);
      },
      addMcpServer(server: RuntimeMcpServerConfig) {
        pluginMcpServers.push(server);
      },
      addSkill(entry: RuntimeSkillMountEntry) {
        pluginSkills.push(entry);
      },
      setEnv(key: string, value: string | null) {
        const trimmed = typeof key === 'string' ? key.trim() : '';
        if (trimmed.length === 0 || trimmed.includes('=') || trimmed.includes('\0')) {
          throw new AgentValidationError(`Invalid environment variable key: "${String(key)}"`);
        }
        if (value !== null && (typeof value !== 'string' || value.includes('\0'))) {
          throw new AgentValidationError(`Invalid environment variable value for "${trimmed}"`);
        }
        pluginEnv[trimmed] = value;
      },
      setNativeAutoMemory(value: 'off') {
        nativeAutoMemory = value;
        pluginContext.nativeAutoMemory = value;
      },
      setCompaction(value: RuntimeCompactionMountConfig) {
        compaction = { ...value };
        pluginContext.compaction = compaction;
      },
      waitForUserQuestion: ({
        requestId,
        questions,
        signal
      }: {
        readonly requestId: string;
        readonly questions: readonly AgentUserQuestionItem[];
        readonly signal?: AbortSignal;
      }): Promise<UserQuestionAnswers> => {
        this.assertAlive();
        if (signal?.aborted) {
          return Promise.reject(
            new AgentError('question_cancelled', `User question "${requestId}" was cancelled`)
          );
        }
        const snapshot: PendingUserQuestion = {
          requestId,
          sessionId: this.id,
          questions: [...questions],
          source: 'mcp',
          createdAt: new Date().toISOString()
        };
        return new Promise<UserQuestionAnswers>((resolve, reject) => {
          const onAbort = (): void => {
            const current = this.pendingQuestions.get(requestId);
            if (!current) return;
            this.pendingQuestions.delete(requestId);
            current.cleanup?.();
            current.rejectMcp?.(
              new AgentError(
                'question_cancelled',
                `User question "${requestId}" was cancelled`
              )
            );
          };
          const entry = {
            snapshot,
            resolveMcp: resolve,
            rejectMcp: reject,
            cleanup: () => {
              if (signal) signal.removeEventListener('abort', onAbort);
            }
          };
          this.pendingQuestions.set(requestId, entry);
          if (signal) signal.addEventListener('abort', onAbort, { once: true });
          this.emitAgentEvent({
            kind: 'user_question',
            requestId,
            questions: snapshot.questions,
            agentPath: []
          });
        });
      }
    };

    try {
      for (const plugin of activePlugins) {
        if (plugin.onBeforeMount) {
          await plugin.onBeforeMount(pluginContext);
        }
        this.activePlugins.push(plugin);
      }
    } catch (err) {
      await this.disposeActivePlugins();
      throw err;
    }

    let runtimeSession: RuntimeSessionPort;
    try {
      const combinedAppends = [
        ...(profile.appendSystemPrompt !== undefined ? [profile.appendSystemPrompt] : []),
        ...appendSystemPrompts
      ].filter((part) => part.length > 0);
      const appendSystemPrompt =
        combinedAppends.length > 0 ? combinedAppends.join('\n\n') : undefined;

      const skillEntriesBySlug = new Map<string, RuntimeSkillMountEntry>();
      if (profile.skillSlugs.length > 0) {
        for (const entry of this.skills.resolveMountEntries(profile.skillSlugs)) {
          skillEntriesBySlug.set(entry.slug, entry);
        }
      }
      for (const entry of pluginSkills) {
        skillEntriesBySlug.set(entry.slug, entry);
      }
      const skillEntries = [...skillEntriesBySlug.values()];

      const mcpServersByName = new Map<string, RuntimeMcpServerConfig>();
      if (profile.mcpServerNames.length > 0) {
        const resolvedServers = await this.mcps.resolveForMount(
          profile.mcpServerNames,
          this.secretStore
        );
        for (const server of resolvedServers) mcpServersByName.set(server.name, server);
      }
      for (const server of pluginMcpServers) mcpServersByName.set(server.name, server);
      const mcpServers = [...mcpServersByName.values()];

      const instructions: {
        -readonly [K in keyof RuntimeInstructionMountInput]: RuntimeInstructionMountInput[K];
      } = {};
      if (profile.systemPrompt !== undefined) instructions.systemPrompt = profile.systemPrompt;
      if (appendSystemPrompt !== undefined) instructions.appendSystemPrompt = appendSystemPrompt;
      if (nativeAutoMemory !== undefined) instructions.nativeAutoMemory = nativeAutoMemory;
      if (compaction !== undefined) instructions.compaction = compaction;

      const permissionInput: {
        -readonly [K in keyof RuntimePermissionMountInput]: RuntimePermissionMountInput[K];
      } = {};
      if (permissions.mode !== undefined) permissionInput.mode = permissions.mode;
      if (permissions.disallowedTools.length > 0) {
        permissionInput.disallowedTools = [...permissions.disallowedTools];
      }
      if (permissions.writablePaths.length > 0) {
        permissionInput.writablePaths = [...permissions.writablePaths];
      }

      const cursor = this.stateValue.nativeCursors[runtimeId];
      const supportsCrossCwdResume =
        this.runtime.getDescriptor(runtimeId)?.supportsCrossCwdResume === true;
      const canResume =
        cursor !== undefined &&
        cursor.syncedThroughTurn > 0 &&
        cursor.syncedThroughTurn <= this.stateValue.turnCount &&
        (path.resolve(cursor.cwd) === path.resolve(cwd) || supportsCrossCwdResume);

      const profileRoot = path.join(this.dataDir, 'sessions', this.id, 'runtime-profiles');
      const supportsNativeUserQuestions = !this.unsupportedUserQuestionsRuntimes.has(runtimeId);
      const providerId = this.stateValue.providerId;
      const mountOptions: RuntimeOpenSessionOptions = {
        runtimeId,
        cwd,
        profileRoot,
        ...(typeof providerId === 'string' && providerId.trim().length > 0
          ? { providerId }
          : {}),
        ...(this.stateValue.model ? { model: this.stateValue.model } : {}),
        ...(this.stateValue.effort ? { effort: this.stateValue.effort } : {}),
        ...(canResume && cursor ? { resume: cursor.nativeSessionId } : {}),
        ...(Object.keys(pluginEnv).length > 0 ? { env: { ...pluginEnv } } : {}),
        ...(Object.keys(instructions).length > 0 ? { instructions } : {}),
        ...(skillEntries.length > 0 ? { skills: { entries: skillEntries } } : {}),
        ...(mcpServers.length > 0 ? { mcp: { servers: mcpServers } } : {}),
        ...(Object.keys(permissionInput).length > 0 ? { permissions: permissionInput } : {}),
        ...(supportsNativeUserQuestions ? { userQuestions: 'host' as const } : {})
      };

      const isUnsupportedUserQuestionsError = (err: unknown): boolean =>
        err instanceof Error &&
        (err.name === 'RuntimeUnsupportedOptionError' ||
          (err as { option?: unknown }).option === 'userQuestions');

      const openWithUserQuestionFallback = async (
        options: RuntimeOpenSessionOptions
      ): Promise<RuntimeSessionPort> => {
        try {
          return await this.runtime.openSession(options);
        } catch (err) {
          if (isUnsupportedUserQuestionsError(err)) {
            this.unsupportedUserQuestionsRuntimes.add(options.runtimeId);
            if (options.userQuestions !== undefined) {
              const { userQuestions: _userQuestions, ...withoutUserQuestions } = options;
              return this.runtime.openSession(withoutUserQuestions);
            }
          }
          throw err;
        }
      };

      try {
        runtimeSession = await openWithUserQuestionFallback(mountOptions);
      } catch (err) {
        if (mountOptions.resume === undefined) throw err;
        const { [runtimeId]: _staleCursor, ...remainingCursors } = this.stateValue.nativeCursors;
        await this.persistState({
          ...this.stateValue,
          nativeCursors: remainingCursors,
          updatedAt: new Date().toISOString()
        });
        const { resume: _staleResume, ...retryOptions } = mountOptions;
        runtimeSession = await openWithUserQuestionFallback(retryOptions);
      }
    } catch (err) {
      await this.disposeActivePlugins();
      this.activeRuntimeCapabilities = undefined;
      throw err;
    }
    this.runtimeSession = runtimeSession;
    this.unsubscribeRuntime = runtimeSession.events((event) => {
      this.handleRuntimeEvent(event);
    });
    return runtimeSession;
  }

  private handleRuntimeEvent(event: RuntimeSessionEvent): void {
    if (event.kind === 'user_question') {
      this.pendingQuestions.set(event.requestId, {
        snapshot: {
          requestId: event.requestId,
          sessionId: this.id,
          questions: normalizeUserQuestionItems(event.questions),
          source: 'native',
          createdAt: new Date().toISOString()
        }
      });
    }
    const activeTurn = this.activeTurn;
    if (activeTurn) {
      switch (event.kind) {
        case 'text_delta':
          if (event.agentPath.length === 0) {
            activeTurn.assistantText += event.text;
          }
          break;
        case 'reasoning_delta':
          if (event.agentPath.length === 0) {
            activeTurn.reasoningText += event.text;
          }
          break;
        case 'tool_call': {
          let accumulator = activeTurn.toolCalls.get(event.callId);
          if (!accumulator) {
            accumulator = {
              callId: event.callId,
              toolName: event.toolName,
              status: event.status
            };
            activeTurn.toolCalls.set(event.callId, accumulator);
            activeTurn.toolOrder.push(event.callId);
          }
          accumulator.toolName = event.toolName;
          if (event.input !== undefined) accumulator.input = event.input;
          accumulator.status = event.status;
          if (event.outputText !== undefined) accumulator.outputText = event.outputText;
          if (event.fileChanges && event.fileChanges.length > 0) {
            accumulator.fileChanges = event.fileChanges;
            for (const change of event.fileChanges) {
              const key = `${change.kind}\0${change.path}`;
              if (!activeTurn.fileChangeKeys.has(key)) {
                activeTurn.fileChangeKeys.add(key);
                activeTurn.fileChanges.push({ path: change.path, kind: change.kind });
              }
            }
          }
          break;
        }
        case 'usage':
          activeTurn.usage = event.usage;
          if (event.contextUsage !== undefined) {
            activeTurn.contextUsage = event.contextUsage;
          }
          break;
        case 'compaction':
          if (event.phase === 'ended' && event.checkpoint) {
            this.lastRuntimeCheckpoint = event.checkpoint;
            activeTurn.checkpoints.push(event.checkpoint);
          }
          break;
        case 'turn_ended':
          activeTurn.outcome = event.outcome;
          if (event.errorMessage !== undefined) activeTurn.errorMessage = event.errorMessage;
          if (event.failureClass !== undefined) activeTurn.failureClass = event.failureClass;
          if (event.forkAnchor !== undefined) activeTurn.forkAnchor = event.forkAnchor;
          activeTurn.resolveEnd();
          break;
        default:
          break;
      }
    } else if (event.kind === 'compaction' && event.phase === 'ended' && event.checkpoint) {
      this.lastRuntimeCheckpoint = event.checkpoint;
    }

    const copy = { ...event } as Record<string, unknown>;
    delete copy.seq;
    this.emitAgentEvent(copy as unknown as AgentEventPayload);
  }

  private async runTurnLocked(
    text: string,
    options: AgentSendOptions | undefined,
    attachments: readonly AgentAttachment[] | undefined
  ): Promise<TurnExecutionResult> {
    const runtimeSession = await this.ensureRuntimeSession();
    const profile = this.resolveProfile();
    const runtimeId = this.stateValue.runtimeId;
    const turnNumber = this.stateValue.turnCount + 1;
    const turnId = options?.inputId ?? randomUUID();
    const ledgerBefore = await this.sessionStore.readLedgerEntries(this.id);
    let outgoingText = text;
    let images: readonly RuntimePromptImage[] = [...(options?.images ?? [])];

    for (const plugin of this.activePlugins) {
      if (!plugin.onBeforePrompt) continue;
      const envelope = await plugin.onBeforePrompt({
        sessionId: this.id,
        runtimeId,
        cwd: this.stateValue.cwd,
        turnNumber,
        cleanUserText: text,
        outgoingText,
        images,
        ...(attachments && attachments.length > 0 ? { attachments: [...attachments] } : {}),
        runtimeSession,
        ...(this.activeRuntimeCapabilities !== undefined
          ? { runtimeCapabilities: this.activeRuntimeCapabilities }
          : {}),
        state: this.snapshotState(),
        profile,
        ledger: ledgerBefore,
        emitHandoffApplied: (details: HandoffAppliedDetails) => {
          this.emitAgentEvent({
            kind: 'handoff_applied',
            ...details
          } as AgentEventPayload);
        }
      });
      if (envelope) {
        const resolvedEnvelope: PromptEnvelope = envelope;
        outgoingText = resolvedEnvelope.text;
        if (resolvedEnvelope.images !== undefined) {
          images = [...resolvedEnvelope.images];
        }
      }
    }

    const activeTurn: ActiveTurnState = {
      turnNumber,
      turnId,
      cleanUserText: text,
      outgoingText,
      images,
      ...(attachments && attachments.length > 0 ? { attachments: [...attachments] } : {}),
      assistantText: '',
      reasoningText: '',
      toolCalls: new Map(),
      toolOrder: [],
      fileChanges: [],
      fileChangeKeys: new Set(),
      checkpoints: [],
      resolveEnd: () => {}
    };
    const turnEndPromise = new Promise<void>((resolve) => {
      activeTurn.resolveEnd = resolve;
    });
    this.activeTurn = activeTurn;
    this.currentTurnActive = true;

    try {
      const promptOptions: RuntimePromptOptions = {
        inputId: toRuntimeInputId(turnId),
        ...(images.length > 0 ? { images } : {})
      };
      const outcome = await runtimeSession.prompt(outgoingText, promptOptions);
      if (!outcome.accepted) {
        throw new AgentError(
          'prompt_rejected',
          outcome.reason ?? outcome.code ?? 'Runtime rejected prompt'
        );
      }
      await turnEndPromise;
    } catch (err) {
      this.activeTurn = null;
      this.currentTurnActive = false;
      throw err;
    } finally {
      this.clearAllPendingQuestions('Turn ended while a user question was pending');
    }

    const capturedTurn = activeTurn;
    this.currentTurnActive = false;
    const toolSummaries: LedgerToolSummary[] = [];
    for (const callId of capturedTurn.toolOrder) {
      const call = capturedTurn.toolCalls.get(callId);
      if (!call) continue;
      let preview = '';
      let blobId: string | undefined;
      if (shouldOffloadToolOutput(call.outputText)) {
        const sanitizedCallId = call.callId
          .replace(/[^A-Za-z0-9._-]+/g, '_')
          .replace(/\.{2,}/g, '_')
          .slice(0, 120);
        blobId = `turn-${turnNumber}-${sanitizedCallId}`;
        await this.sessionStore.writeBlob(this.id, blobId, call.outputText ?? '');
        preview = createToolPreview(call.outputText);
      } else {
        preview = createToolPreview(call.outputText);
      }
      toolSummaries.push({
        callId: call.callId,
        toolName: call.toolName,
        status: call.status,
        preview,
        ...(blobId !== undefined ? { blobId } : {}),
        ...(call.input !== undefined ? { input: call.input } : {}),
        ...(call.fileChanges && call.fileChanges.length > 0
          ? { fileChanges: [...call.fileChanges] }
          : {})
      });
    }

    const model = runtimeSession.model().value ?? this.stateValue.model ?? null;
    const usage =
      capturedTurn.usage ??
      (runtimeSession.usage().value.total !== null ? runtimeSession.usage().value : undefined);
    const contextUsage =
      capturedTurn.contextUsage !== undefined
        ? capturedTurn.contextUsage
        : runtimeSession.contextUsage().value;
    const outcome = capturedTurn.outcome ?? 'completed';
    const timestamp = new Date().toISOString();

    const turnSeq = await this.nextLedgerSeq();
    const ledgerEntry: LedgerTurnCompletedEntry = {
      kind: 'turn_completed',
      seq: turnSeq,
      turnNumber,
      turnId,
      runtimeId,
      ...(this.stateValue.providerId !== undefined
        ? { providerId: this.stateValue.providerId }
        : {}),
      model,
      userText: capturedTurn.cleanUserText,
      ...(capturedTurn.attachments ? { attachments: capturedTurn.attachments } : {}),
      assistantText: capturedTurn.assistantText,
      ...(capturedTurn.reasoningText.length > 0
        ? { reasoningText: capturedTurn.reasoningText }
        : {}),
      toolSummaries,
      ...(capturedTurn.fileChanges.length > 0
        ? { fileChanges: [...capturedTurn.fileChanges] }
        : {}),
      ...(usage !== undefined ? { usage } : {}),
      outcome,
      ...(capturedTurn.errorMessage !== undefined
        ? { errorMessage: capturedTurn.errorMessage }
        : {}),
      timestamp
    };
    await this.sessionStore.appendLedgerEntry(this.id, ledgerEntry);
    this.emitAgentEvent({ kind: 'ledger_appended', entry: ledgerEntry });

    for (const checkpoint of capturedTurn.checkpoints) {
      const checkpointSeq = await this.nextLedgerSeq();
      const checkpointEntry: LedgerCompactionCheckpointEntry = {
        kind: 'compaction_checkpoint',
        seq: checkpointSeq,
        coveredThroughTurn: turnNumber,
        runtimeId,
        visibility: checkpoint.visibility,
        summaryText: checkpoint.summaryText,
        ...(checkpoint.preTokens !== undefined ? { preTokens: checkpoint.preTokens } : {}),
        ...(checkpoint.postTokens !== undefined ? { postTokens: checkpoint.postTokens } : {}),
        timestamp
      };
      await this.sessionStore.appendLedgerEntry(this.id, checkpointEntry);
      this.emitAgentEvent({ kind: 'ledger_appended', entry: checkpointEntry });
    }

    const updatedState: SessionState = {
      ...this.stateValue,
      turnCount: turnNumber,
      model,
      effort: this.stateValue.effort ?? null,
      updatedAt: timestamp,
      nativeCursors: {
        ...this.stateValue.nativeCursors,
        [runtimeId]: {
          runtimeId,
          nativeSessionId: runtimeSession.id,
          cwd: this.stateValue.cwd,
          syncedThroughTurn: turnNumber,
          lastActiveAt: timestamp
        }
      }
    };
    await this.persistState(updatedState);
    this.activeTurn = null;

    const result: TurnExecutionResult = {
      turnNumber,
      turnId,
      runtimeId,
      ...(this.stateValue.providerId !== undefined
        ? { providerId: this.stateValue.providerId }
        : {}),
      model,
      userText: capturedTurn.cleanUserText,
      assistantText: capturedTurn.assistantText,
      ...(capturedTurn.reasoningText.length > 0
        ? { reasoningText: capturedTurn.reasoningText }
        : {}),
      toolSummaries,
      ...(capturedTurn.fileChanges.length > 0
        ? { fileChanges: [...capturedTurn.fileChanges] }
        : {}),
      ...(usage !== undefined ? { usage } : {}),
      contextUsage,
      outcome,
      ...(capturedTurn.errorMessage !== undefined
        ? { errorMessage: capturedTurn.errorMessage }
        : {}),
      ...(capturedTurn.failureClass !== undefined
        ? { failureClass: capturedTurn.failureClass }
        : {}),
      ...(capturedTurn.forkAnchor !== undefined ? { forkAnchor: capturedTurn.forkAnchor } : {}),
      ledgerEntry
    };

    for (const plugin of this.activePlugins) {
      if (!plugin.onAfterTurn) continue;
      const ledger = await this.sessionStore.readLedgerEntries(this.id);
      await plugin.onAfterTurn({
        sessionId: this.id,
        runtimeId: this.stateValue.runtimeId,
        cwd: this.stateValue.cwd,
        turn: result,
        state: this.snapshotState(),
        profile,
        runtimeSession,
        sessionStore: this.sessionStore,
        secretStore: this.secretStore,
        ledger,
        compact: (compactOptions) => this.compact(compactOptions)
      });
    }

    return result;
  }

  private async drainQueueLocked(): Promise<void> {
    while (!this.queuePaused && this.queue.size() > 0) {
      const next = this.queue.shift();
      if (!next) break;
      await this.persistQueueState();
      const result = await this.runTurnLocked(next.text, { images: next.images }, next.attachments);
      if (result.outcome !== 'completed') break;
    }
  }

  private scheduleQueueDrain(): void {
    if (this.queueTimer !== null || this.busy || this.disposed) return;
    this.queueTimer = setTimeout(() => {
      this.queueTimer = null;
      if (this.disposed || this.busy || this.queuePaused || this.queue.size() === 0) return;
      this.busy = true;
      void this.drainQueueLocked()
        .catch(() => {
          // Queue drain failures leave remaining items queued for inspection/retry.
        })
        .finally(() => {
          this.busy = false;
        });
    }, 0);
  }

  private parseInput(
    input: AgentSendInput,
    options?: AgentSendOptions
  ): { text: string; attachments?: readonly AgentAttachment[] } {
    if (typeof input === 'string') {
      return {
        text: input,
        ...(options?.attachments ? { attachments: options.attachments } : {})
      };
    }
    if (typeof input !== 'object' || input === null || typeof input.text !== 'string') {
      throw new AgentValidationError('Session input must be a string or { text, attachments? }');
    }
    const attachments = input.attachments ?? options?.attachments;
    return {
      text: input.text,
      ...(attachments ? { attachments } : {})
    };
  }

  async send(input: AgentSendInput, options?: AgentSendOptions): Promise<TurnExecutionResult> {
    this.assertAlive();
    if (this.busy) {
      throw new AgentError('turn_active', 'A turn is already active; use enqueue() or steer()');
    }
    const parsed = this.parseInput(input, options);
    this.busy = true;
    try {
      if (this.queuePaused) {
        this.queuePaused = false;
        const currentRev = this.stateValue.revision ?? 1;
        await this.persistState({
          ...this.stateValue,
          queuePaused: false,
          revision: currentRev + 1,
          updatedAt: new Date().toISOString()
        });
        this.emitAgentEvent({
          kind: 'queue_updated',
          queuedInputs: this.queue.list(),
          queuePaused: false
        });
      }
      const result = await this.runTurnLocked(parsed.text, options, parsed.attachments);
      if (result.outcome === 'completed' && !this.queuePaused) {
        await this.drainQueueLocked();
      }
      return result;
    } finally {
      this.busy = false;
    }
  }

  async enqueue(input: AgentSendInput, options?: AgentSendOptions): Promise<QueuedAgentInput> {
    this.assertAlive();
    const parsed = this.parseInput(input, options);
    const item = this.queue.enqueue({
      text: parsed.text,
      ...(parsed.attachments ? { attachments: parsed.attachments } : {}),
      ...(options?.images ? { images: options.images } : {})
    });
    await this.persistQueueState();
    if (!this.queuePaused && !this.busy) this.scheduleQueueDrain();
    return item;
  }

  async withdraw(queueId: string): Promise<{ readonly withdrawn: boolean }> {
    this.assertAlive();
    const withdrawn = this.queue.withdraw(queueId);
    if (withdrawn) {
      await this.persistQueueState();
    }
    return { withdrawn };
  }

  async steer(text: string, options?: AgentSendOptions): Promise<RuntimeSessionControlOutcome> {
    this.assertAlive();
    if (!this.currentTurnActive || !this.runtimeSession) {
      return { accepted: false, code: 'no_active_turn', reason: 'No active turn to steer' };
    }
    if (typeof this.runtimeSession.steer !== 'function') {
      return { accepted: false, code: 'unsupported', reason: 'Runtime does not support steer' };
    }
    return this.runtimeSession.steer(text, {
      inputId: toRuntimeInputId(options?.inputId),
      ...(options?.images !== undefined ? { images: options.images } : {})
    });
  }

  async interrupt(): Promise<RuntimeSessionControlOutcome> {
    this.assertAlive();
    if (!this.currentTurnActive || !this.runtimeSession) {
      return { accepted: false, code: 'no_active_turn', reason: 'No active turn to interrupt' };
    }
    const outcome = await this.runtimeSession.interrupt();
    if (outcome.accepted) {
      this.queuePaused = true;
      const currentRev = this.stateValue.revision ?? 1;
      await this.persistState({
        ...this.stateValue,
        queuePaused: true,
        revision: currentRev + 1,
        updatedAt: new Date().toISOString()
      });
      this.emitAgentEvent({
        kind: 'queue_updated',
        queuedInputs: this.queue.list(),
        queuePaused: true
      });
    }
    return outcome;
  }

  async switchRuntime(
    newRuntimeId: string,
    options?: { readonly model?: string; readonly effort?: string }
  ): Promise<void> {
    this.assertAlive();
    if (this.busy || this.currentTurnActive) {
      throw new AgentError('turn_active', 'Cannot switch runtime while a turn is active');
    }
    const descriptor = this.runtime.getDescriptor(newRuntimeId);
    if (!descriptor) throw new AgentNotFoundError('runtime', newRuntimeId);
    const fromRuntimeId = this.stateValue.runtimeId;
    const timestamp = new Date().toISOString();
    if (fromRuntimeId === newRuntimeId) {
      this.clearAllPendingQuestions('Runtime switched while a user question was pending');
      await this.persistState({
        ...this.stateValue,
        model: options?.model ?? this.stateValue.model ?? null,
        effort: options?.effort ?? this.stateValue.effort ?? null,
        updatedAt: timestamp
      });
      return;
    }
    try {
      if (this.runtimeSession) {
        this.unsubscribeRuntime?.();
        this.unsubscribeRuntime = null;
        const oldSession = this.runtimeSession;
        this.runtimeSession = null;
        await oldSession.dispose();
      }
    } finally {
      this.clearAllPendingQuestions('Runtime switched while a user question was pending');
      await this.disposeActivePlugins();
      this.activeRuntimeCapabilities = undefined;
    }
    const seq = await this.nextLedgerSeq();
    const entry: LedgerEntry = {
      kind: 'runtime_switched',
      seq,
      fromRuntimeId,
      toRuntimeId: newRuntimeId,
      atTurnNumber: this.stateValue.turnCount,
      timestamp
    };
    await this.sessionStore.appendLedgerEntry(this.id, entry);
    this.emitAgentEvent({ kind: 'ledger_appended', entry });
    await this.persistState({
      ...this.stateValue,
      runtimeId: newRuntimeId,
      model: options?.model ?? null,
      effort: options?.effort ?? null,
      updatedAt: timestamp
    });
    this.emitAgentEvent({
      kind: 'runtime_switched',
      fromRuntimeId,
      toRuntimeId: newRuntimeId,
      atTurnNumber: this.stateValue.turnCount
    });
  }

  async setProfile(profileId: string): Promise<void> {
    this.assertAlive();
    if (this.busy || this.currentTurnActive) {
      throw new AgentError('turn_active', 'Cannot change profile while a turn is active');
    }
    const profile = this.profiles.getProfile(profileId);
    if (!profile) throw new AgentNotFoundError('profile', profileId);
    try {
      if (this.runtimeSession) {
        this.unsubscribeRuntime?.();
        this.unsubscribeRuntime = null;
        const oldSession = this.runtimeSession;
        this.runtimeSession = null;
        await oldSession.dispose();
      }
    } finally {
      this.clearAllPendingQuestions('Profile changed while a user question was pending');
      await this.disposeActivePlugins();
      this.activeRuntimeCapabilities = undefined;
    }
    await this.persistState({
      ...this.stateValue,
      profileId,
      updatedAt: new Date().toISOString()
    });
  }

  private async disposeRuntimeSessionForReconfigure(): Promise<void> {
    try {
      if (this.runtimeSession) {
        this.unsubscribeRuntime?.();
        this.unsubscribeRuntime = null;
        const oldSession = this.runtimeSession;
        this.runtimeSession = null;
        await oldSession.dispose();
      }
    } finally {
      this.clearAllPendingQuestions('Runtime session was reconfigured');
      await this.disposeActivePlugins();
      this.activeRuntimeCapabilities = undefined;
    }
  }

  async updateMetadata(
    patch: SessionMetadataPatch,
    options?: SessionMutationOptions
  ): Promise<SessionState> {
    this.assertAlive();
    const currentRev = this.checkSessionRevision(options?.expectedRevision);
    const now = new Date().toISOString();
    let metadata = this.stateValue.metadata;
    if (patch.metadata !== undefined) {
      metadata =
        options?.mergeMetadata === false
          ? { ...patch.metadata }
          : { ...(this.stateValue.metadata ?? {}), ...patch.metadata };
    } else if (metadata !== undefined) {
      metadata = { ...metadata };
    }
    const nextState: SessionState = {
      ...this.stateValue,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.archived !== undefined ? { archived: patch.archived } : {}),
      ...(patch.pinnedAt !== undefined ? { pinnedAt: patch.pinnedAt } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
      revision: currentRev + 1,
      updatedAt: now
    };
    await this.persistState(nextState);
    this.emitSessionUpdated();
    return this.snapshotState();
  }

  async updateSettings(
    patch: SessionSettingsPatch,
    options?: { readonly expectedRevision?: number }
  ): Promise<SessionState> {
    this.assertAlive();
    if (this.busy || this.currentTurnActive) {
      throw new AgentError('turn_active', 'Cannot update session settings while a turn is active');
    }
    const currentRev = this.checkSessionRevision(options?.expectedRevision);
    const previousModel = this.stateValue.model ?? null;
    let nextModel = patch.model !== undefined ? patch.model : previousModel;
    const previousProvider = this.stateValue.providerId ?? null;
    const nextProvider = patch.providerId !== undefined ? patch.providerId : previousProvider;
    if (
      patch.providerId !== undefined &&
      patch.model === undefined &&
      typeof this.stateValue.providerId === 'string' &&
      this.stateValue.providerId.trim().length > 0 &&
      typeof this.stateValue.model === 'string' &&
      this.stateValue.model.startsWith(`${this.stateValue.providerId}/`)
    ) {
      const bareModel = this.stateValue.model.slice(`${this.stateValue.providerId}/`.length);
      const nextProviderTrimmed =
        typeof patch.providerId === 'string' ? patch.providerId.trim() : '';
      nextModel =
        nextProviderTrimmed.length > 0
          ? `${nextProviderTrimmed}/${bareModel}`
          : bareModel;
    }
    const previousEffort = this.stateValue.effort ?? null;
    const nextEffort = patch.effort !== undefined ? patch.effort : previousEffort;
    const previousPermissionMode = this.stateValue.permissionMode ?? null;
    const nextPermissionMode =
      patch.permissionMode !== undefined ? patch.permissionMode : previousPermissionMode;
    const runtimeChanged =
      previousModel !== nextModel ||
      previousProvider !== nextProvider ||
      previousEffort !== nextEffort ||
      previousPermissionMode !== nextPermissionMode;
    this.busy = true;
    try {
      if (runtimeChanged && this.runtimeSession) {
        await this.disposeRuntimeSessionForReconfigure();
      }
      await this.persistState({
        ...this.stateValue,
        model: nextModel,
        providerId: nextProvider,
        effort: nextEffort,
        permissionMode: nextPermissionMode,
        revision: currentRev + 1,
        updatedAt: new Date().toISOString()
      });
      this.emitSessionUpdated();
      return this.snapshotState();
    } finally {
      this.busy = false;
      if (!this.disposed && !this.queuePaused && this.queue.size() > 0) {
        this.scheduleQueueDrain();
      }
    }
  }

  async setCwd(
    newCwd: string,
    options?: { readonly expectedRevision?: number }
  ): Promise<SessionState> {
    this.assertAlive();
    if (this.busy || this.currentTurnActive) {
      throw new AgentError('turn_active', 'Cannot change session cwd while a turn is active');
    }
    if (typeof newCwd !== 'string' || newCwd.trim().length === 0 || newCwd.includes('\0')) {
      throw new AgentValidationError('Session cwd must be a non-empty path without NUL bytes');
    }
    const resolvedCwd = path.resolve(newCwd);
    const currentRev = this.checkSessionRevision(options?.expectedRevision);
    this.busy = true;
    try {
      if (this.runtimeSession && path.resolve(this.stateValue.cwd) !== resolvedCwd) {
        await this.disposeRuntimeSessionForReconfigure();
      }
      await this.persistState({
        ...this.stateValue,
        cwd: resolvedCwd,
        revision: currentRev + 1,
        updatedAt: new Date().toISOString()
      });
      this.emitSessionUpdated();
      return this.snapshotState();
    } finally {
      this.busy = false;
      if (!this.disposed && !this.queuePaused && this.queue.size() > 0) {
        this.scheduleQueueDrain();
      }
    }
  }

  async setQueuePaused(paused: boolean): Promise<SessionState> {
    this.assertAlive();
    const currentRev = this.checkSessionRevision();
    this.queuePaused = paused;
    await this.persistState({
      ...this.stateValue,
      queuePaused: paused,
      revision: currentRev + 1,
      updatedAt: new Date().toISOString()
    });
    this.emitAgentEvent({
      kind: 'queue_updated',
      queuedInputs: this.queue.list(),
      queuePaused: paused
    });
    if (!paused && !this.busy && this.queue.size() > 0) {
      this.scheduleQueueDrain();
    }
    return this.snapshotState();
  }

  async updateQueuedInput(
    queueId: string,
    patch: QueuedAgentInputPatch
  ): Promise<QueuedAgentInput | null> {
    this.assertAlive();
    const updated = this.queue.update(queueId, patch);
    if (!updated) return null;
    const currentRev = this.checkSessionRevision();
    const queuedInputs = this.queue.list();
    await this.persistState({
      ...this.stateValue,
      queuedInputs,
      revision: currentRev + 1,
      updatedAt: new Date().toISOString()
    });
    this.emitAgentEvent({
      kind: 'queue_updated',
      queuedInputs,
      queuePaused: this.queuePaused
    });
    return updated;
  }

  listPendingQuestions(): readonly PendingUserQuestion[] {
    this.assertAlive();
    return [...this.pendingQuestions.values()].map((entry) => ({
      ...entry.snapshot,
      questions: entry.snapshot.questions.map((question) => ({
        ...question,
        ...(question.options !== undefined ? { options: [...question.options] } : {})
      }))
    }));
  }

  async replyUserQuestion(
    requestId: string,
    answers: UserQuestionAnswers
  ): Promise<boolean> {
    this.assertAlive();
    const entry = this.pendingQuestions.get(requestId);
    if (!entry) return false;
    if (entry.snapshot.source === 'mcp') {
      this.removePendingQuestion(requestId);
      entry.resolveMcp?.({ ...answers });
      this.emitAgentEvent({ kind: 'user_question_resolved', requestId });
      return true;
    }
    const answerFn = this.runtimeSession?.answerQuestion;
    if (typeof answerFn !== 'function') return false;
    await answerFn.call(this.runtimeSession, requestId, answers);
    this.removePendingQuestion(requestId);
    this.emitAgentEvent({ kind: 'user_question_resolved', requestId });
    return true;
  }

  async compact(options?: {
    readonly customPrompt?: string;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }): Promise<AgentCompactionResult> {
    this.assertAlive();
    const runtimeSession = await this.ensureRuntimeSession();
    if (typeof runtimeSession.compact !== 'function') {
      return { accepted: false, reason: 'Runtime does not support compaction' };
    }
    this.lastRuntimeCheckpoint = null;
    const outcome = await runtimeSession.compact({
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options?.signal !== undefined ? { signal: options.signal } : {})
    });
    if (!outcome.accepted) {
      return { accepted: false, ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}) };
    }
    const checkpoint =
      outcome.checkpoint ??
      runtimeSession.lastCompactionCheckpoint() ??
      this.lastRuntimeCheckpoint ??
      undefined;
    if (checkpoint) this.lastRuntimeCheckpoint = checkpoint;
    const timestamp = new Date().toISOString();
    const seq = await this.nextLedgerSeq();
    const ledgerEntry: LedgerCompactionCheckpointEntry = {
      kind: 'compaction_checkpoint',
      seq,
      coveredThroughTurn: this.stateValue.turnCount,
      runtimeId: this.stateValue.runtimeId,
      visibility: checkpoint?.visibility ?? 'encrypted_or_opaque',
      summaryText: checkpoint?.summaryText ?? null,
      ...(checkpoint?.preTokens !== undefined ? { preTokens: checkpoint.preTokens } : {}),
      ...(checkpoint?.postTokens !== undefined ? { postTokens: checkpoint.postTokens } : {}),
      timestamp
    };
    await this.sessionStore.appendLedgerEntry(this.id, ledgerEntry);
    this.emitAgentEvent({ kind: 'ledger_appended', entry: ledgerEntry });
    await this.persistState({ ...this.stateValue, updatedAt: timestamp });
    return {
      accepted: true,
      ...(checkpoint !== undefined ? { checkpoint } : {}),
      ledgerEntry
    };
  }

  private async buildSideQuestionContext(): Promise<string> {
    const ledger = await this.sessionStore.readLedgerEntries(this.id);
    const recentTurns = ledger
      .filter((entry) => entry.kind === 'turn_completed')
      .slice(-6);
    const budget = 12_000;
    const blocks: string[] = [];
    let used = 0;
    for (let index = recentTurns.length - 1; index >= 0; index -= 1) {
      const entry = recentTurns[index]!;
      if (entry.kind !== 'turn_completed') continue;
      const remaining = budget - used;
      if (remaining <= 0) break;
      const block = `Turn ${entry.turnNumber}\nUser: ${entry.userText}\nAssistant: ${entry.assistantText}`;
      const separator = blocks.length > 0 ? 2 : 0;
      if (block.length + separator <= remaining) {
        blocks.push(block);
        used += block.length + separator;
      } else {
        const available = remaining - separator;
        if (available > 0) {
          blocks.push(block.slice(0, available));
          used += available + separator;
        }
        break;
      }
    }
    return blocks.reverse().join('\n\n');
  }

  async askSideQuestion(
    question: string,
    options?: AgentSideQuestionOptions
  ): Promise<AgentSideQuestionResult> {
    this.assertAlive();
    if (typeof question !== 'string' || question.trim().length === 0) {
      throw new AgentValidationError('Side question must be a non-empty string');
    }
    const runtimeId = this.stateValue.runtimeId;
    const liveSession = await this.ensureRuntimeSession();
    if (typeof liveSession.askSideQuestion === 'function') {
      const nativeResult = await liveSession.askSideQuestion({
        question,
        ...(options?.model !== undefined ? { model: options.model } : {}),
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options?.signal !== undefined ? { signal: options.signal } : {})
      });
      return {
        ok: nativeResult.ok,
        question,
        answer: nativeResult.answer ?? null,
        ...(nativeResult.reason !== undefined ? { errorMessage: nativeResult.reason } : {}),
        ...(nativeResult.usage !== undefined ? { usage: nativeResult.usage } : {}),
        mechanism: 'native_fork',
        runtimeId,
        answeredAt: new Date().toISOString()
      };
    }

    // Universal zero-pollution fallback: a one-shot ephemeral read-only side session.
    const recentContext = await this.buildSideQuestionContext();
    const promptText = [
      'Answer this side question only as a read-only aside.',
      'Do not modify files, do not run destructive commands, and do not assume this response becomes part of the main conversation.',
      recentContext.length > 0
        ? `Recent conversation context (read-only, compressed):\n${recentContext}`
        : 'Recent conversation context: (none)',
      `Side question:\n${question}`
    ].join('\n\n');
    const tempProfileRoot = fs.mkdtempSync(path.join(this.dataDir, 'side-question-'));
    let tempSession: RuntimeSessionPort | null = null;
    try {
      const model = options?.model ?? this.stateValue.model ?? undefined;
      tempSession = await this.runtime.openSession({
        runtimeId,
        cwd: this.stateValue.cwd,
        profileRoot: tempProfileRoot,
        ephemeral: true,
        permissions: { mode: 'read-only' },
        ...(model !== undefined ? { model } : {})
      });
      let answerText = '';
      let turnErrorMessage: string | undefined;
      let turnOutcome: 'completed' | 'aborted' | 'failed' = 'completed';
      let usageTotals: RuntimeTokenTotals | undefined;
      let resolveEnd: (() => void) | null = null;
      const turnEnd = new Promise<void>((resolve) => {
        resolveEnd = resolve;
      });
      const unsubscribe = tempSession.events((event) => {
        if (event.kind === 'text_delta' && event.agentPath.length === 0) {
          answerText += event.text;
        } else if (event.kind === 'usage' && event.usage.total !== null) {
          usageTotals = event.usage.total;
        } else if (event.kind === 'turn_ended') {
          turnOutcome = event.outcome;
          if (event.errorMessage !== undefined) turnErrorMessage = event.errorMessage;
          resolveEnd?.();
        }
      });
      try {
        const promptOutcome = await tempSession.prompt(promptText);
        if (!promptOutcome.accepted) {
          return {
            ok: false,
            question,
            answer: null,
            errorMessage:
              promptOutcome.reason ?? promptOutcome.code ?? 'Side question prompt rejected',
            mechanism: 'ephemeral_readonly',
            runtimeId,
            answeredAt: new Date().toISOString()
          };
        }
        await turnEnd;
      } finally {
        unsubscribe();
      }
      const effectiveUsage =
        usageTotals ?? tempSession.usage().value.total ?? undefined;
      const answeredAt = new Date().toISOString();
      if (turnOutcome !== 'completed') {
        return {
          ok: false,
          question,
          answer: answerText.length > 0 ? answerText : null,
          ...(turnErrorMessage !== undefined
            ? { errorMessage: turnErrorMessage }
            : { errorMessage: `Side question turn ${turnOutcome}` }),
          ...(effectiveUsage !== undefined ? { usage: effectiveUsage } : {}),
          mechanism: 'ephemeral_readonly',
          runtimeId,
          answeredAt
        };
      }
      return {
        ok: true,
        question,
        answer: answerText.length > 0 ? answerText : null,
        ...(effectiveUsage !== undefined ? { usage: effectiveUsage } : {}),
        mechanism: 'ephemeral_readonly',
        runtimeId,
        answeredAt
      };
    } catch (err) {
      return {
        ok: false,
        question,
        answer: null,
        errorMessage: err instanceof Error ? err.message : String(err),
        mechanism: 'ephemeral_readonly',
        runtimeId,
        answeredAt: new Date().toISOString()
      };
    } finally {
      if (tempSession !== null) {
        try {
          await tempSession.dispose();
        } catch {
          // Best-effort temporary side-session cleanup.
        }
      }
      try {
        fs.rmSync(tempProfileRoot, { recursive: true, force: true });
      } catch {
        // Best-effort temporary profile cleanup.
      }
    }
  }

  async readLedger(filter?: LedgerFilter): Promise<readonly LedgerEntry[]> {
    this.assertAlive();
    return this.sessionStore.readLedgerEntries(this.id, filter);
  }

  async searchLedger(query: string): Promise<readonly LedgerSearchHit[]> {
    this.assertAlive();
    return this.sessionStore.searchLedger(this.id, query);
  }

  async readBlob(blobId: string): Promise<string | null> {
    this.assertAlive();
    return this.sessionStore.readBlob(this.id, blobId);
  }

  events(
    observer: (event: AgentSessionEvent) => void,
    options?: { readonly afterSeq?: number }
  ): () => void {
    const afterSeq = options?.afterSeq;
    if (afterSeq !== undefined) {
      for (const event of [...this.retainedEvents]) {
        if (event.seq > afterSeq) observer(event);
      }
    }
    this.subscribers.add(observer);
    return () => {
      this.subscribers.delete(observer);
    };
  }

  dispose(): Promise<void> {
    if (this.disposePromise !== null) return this.disposePromise;
    this.disposed = true;
    this.disposePromise = (async () => {
      this.clearAllPendingQuestions(`Session "${this.id}" has been disposed`);
      if (this.queueTimer !== null) {
        clearTimeout(this.queueTimer);
        this.queueTimer = null;
      }
      try {
        if (this.runtimeSession) {
          this.unsubscribeRuntime?.();
          this.unsubscribeRuntime = null;
          const session = this.runtimeSession;
          this.runtimeSession = null;
          try {
            await session.dispose();
          } finally {
            this.activeTurn = null;
            this.currentTurnActive = false;
          }
        }
      } finally {
        await this.disposeActivePlugins();
        this.activeRuntimeCapabilities = undefined;
      }
      this.emitAgentEvent({ kind: 'session_disposed' });
      this.subscribers.clear();
      this.onDispose?.(this.id);
    })();
    return this.disposePromise;
  }
}

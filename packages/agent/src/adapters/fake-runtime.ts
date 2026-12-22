import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type {
  RuntimeAccountUsage,
  RuntimeAuthStatus,
  RuntimeCompactionCheckpoint,
  RuntimeCompactionOutcome,
  RuntimeDescriptor,
  RuntimeHistoryInjectionItem,
  RuntimeHistoryInjectionResult,
  RuntimeId,
  RuntimeMcpServerConfig,
  RuntimeModelEntry,
  RuntimeOpenSessionOptions,
  RuntimePermissionMode,
  RuntimePort,
  RuntimeProbeResult,
  RuntimePromptOptions,
  RuntimeQueryFold,
  RuntimeSessionControlOutcome,
  RuntimeSessionEvent,
  RuntimeSessionPort,
  RuntimeStaticCapabilities,
  RuntimeTokenTotals,
  RuntimeUpdateInfo,
  RuntimeUpgradeResult,
  RuntimeUsageSummary
} from '../contracts/index.js';

export interface FakeToolCallConfig {
  readonly callId?: string;
  readonly toolName: string;
  readonly input?: unknown;
  readonly outputText?: string;
  readonly failed?: boolean;
  readonly fileChanges?: readonly {
    readonly path: string;
    readonly kind: 'add' | 'modify' | 'delete';
  }[];
}

export interface FakeUsageConfig {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly reasoningTokens?: number;
  readonly costUsd?: number;
}

export interface FakeTurnConfig {
  readonly matchText?: string | RegExp;
  readonly replyText?: string;
  readonly deltas?: readonly string[];
  readonly userQuestions?: readonly {
    readonly requestId: string;
    readonly questions: unknown;
  }[];
  readonly toolCalls?: readonly FakeToolCallConfig[];
  readonly fileChanges?: readonly {
    readonly path: string;
    readonly kind: 'add' | 'modify' | 'delete';
  }[];
  readonly usage?: FakeUsageConfig;
  readonly contextUsage?: { readonly tokens: number; readonly contextWindow: number };
  readonly compactionCheckpoint?: RuntimeCompactionCheckpoint;
  readonly delayMs?: number;
  readonly barrierId?: string;
  readonly outcome?: 'completed' | 'aborted' | 'failed';
  readonly errorMessage?: string;
  readonly failureClass?: string;
  readonly forkAnchor?: string;
}

export interface FakeRuntimeConfig {
  readonly descriptors?: readonly RuntimeDescriptor[];
  readonly capabilities?: Readonly<Record<string, RuntimeStaticCapabilities>>;
  readonly probes?: Readonly<Record<string, Partial<RuntimeProbeResult>>>;
  readonly authStatuses?: Readonly<Record<string, Partial<RuntimeAuthStatus>>>;
  readonly models?: Readonly<Record<string, readonly RuntimeModelEntry[]>>;
  readonly accountUsages?: Readonly<Record<string, RuntimeAccountUsage | null>>;
  readonly updates?: Readonly<Record<string, RuntimeUpdateInfo | null>>;
  readonly upgrades?: Readonly<Record<string, RuntimeUpgradeResult | null>>;
  readonly turns?: readonly FakeTurnConfig[];
}

export interface FakeOpenedSessionRecord {
  readonly runtimeId: RuntimeId;
  readonly sessionId: string;
  readonly options: RuntimeOpenSessionOptions;
}

export interface FakeAnsweredQuestionRecord {
  readonly sessionId: string;
  readonly requestId: string;
  readonly answers: Readonly<Record<string, string | readonly string[]>>;
}

export interface FakeRuntime extends RuntimePort {
  getOpenedSessions(): readonly FakeOpenedSessionRecord[];
  getLastOpenedSession(runtimeId?: RuntimeId): FakeOpenedSessionRecord | undefined;
  getAnsweredQuestions(sessionId?: string): readonly FakeAnsweredQuestionRecord[];
  getInjectedHistories(): readonly {
    readonly sessionId: string;
    readonly items: readonly RuntimeHistoryInjectionItem[];
  }[];
  getInjectedHistory(sessionId: string): readonly RuntimeHistoryInjectionItem[];
  getPrompts(sessionId?: string): readonly string[];
  getSteeredTexts(sessionId?: string): readonly string[];
  getActiveSessionCount(): number;
  pushTurn(turn: FakeTurnConfig): void;
  waitForBarrier(barrierId: string, timeoutMs?: number): Promise<void>;
  releaseBarrier(barrierId: string): boolean;
  releaseAllBarriers(): void;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const DEFAULT_RUNTIME_IDS: readonly RuntimeId[] = [
  'claude',
  'codex',
  'antigravity',
  'opencode',
  'pi',
  'dsh'
];

function defaultCapabilities(runtimeId: RuntimeId): RuntimeStaticCapabilities {
  return {
    steer: true,
    images: true,
    manualCompaction: true,
    stopTask: false,
    fileChanges: true,
    nativeSessionFile: true,
    sideQuestion: false,
    ephemeral: true,
    upgrade: false,
    historyInjection: runtimeId === 'codex',
    mcpTransports: ['stdio', 'http'],
    supportsMcpCredentials: true,
    supportsSystemPromptReplace: runtimeId !== 'antigravity',
    supportsAppendSystemPrompt: true,
    supportsNativeReadOnly: runtimeId === 'claude' || runtimeId === 'codex',
    supportsSandboxReadOnlyFallback: true
  };
}

function defaultDescriptor(runtimeId: RuntimeId): RuntimeDescriptor {
  return {
    id: runtimeId,
    brand: { name: runtimeId, icon: '' },
    binaryNames: runtimeId === 'antigravity' ? ['agy'] : [runtimeId],
    supportsCrossCwdResume: runtimeId === 'claude' || runtimeId === 'codex',
    supportsHistoryInjection: runtimeId === 'codex'
  };
}

function turnMatches(turn: FakeTurnConfig, text: string): boolean {
  if (turn.matchText === undefined) return true;
  if (turn.matchText instanceof RegExp) return turn.matchText.test(text);
  return text.includes(turn.matchText);
}

function toTotals(usage: FakeUsageConfig): RuntimeTokenTotals {
  return {
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
    ...(usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
    ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
    ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {})
  };
}

function addTotals(
  base: RuntimeTokenTotals | null,
  add: RuntimeTokenTotals
): RuntimeTokenTotals {
  if (!base) return { ...add };
  const merged: {
    -readonly [K in keyof RuntimeTokenTotals]: RuntimeTokenTotals[K];
  } = {
    inputTokens: base.inputTokens + add.inputTokens,
    outputTokens: base.outputTokens + add.outputTokens
  };
  if (base.cacheReadTokens !== undefined || add.cacheReadTokens !== undefined) {
    merged.cacheReadTokens = (base.cacheReadTokens ?? 0) + (add.cacheReadTokens ?? 0);
  }
  if (base.cacheWriteTokens !== undefined || add.cacheWriteTokens !== undefined) {
    merged.cacheWriteTokens = (base.cacheWriteTokens ?? 0) + (add.cacheWriteTokens ?? 0);
  }
  if (base.reasoningTokens !== undefined || add.reasoningTokens !== undefined) {
    merged.reasoningTokens = (base.reasoningTokens ?? 0) + (add.reasoningTokens ?? 0);
  }
  if (base.costUsd !== undefined || add.costUsd !== undefined) {
    merged.costUsd = (base.costUsd ?? 0) + (add.costUsd ?? 0);
  }
  return merged;
}

type EventWithoutSeq = RuntimeSessionEvent extends infer E
  ? E extends { readonly seq: number }
    ? Omit<E, 'seq'>
    : never
  : never;

interface BarrierState {
  reached: boolean;
  released: boolean;
  readonly promise: Promise<void>;
  resolve: () => void;
  readonly waiters: Array<() => void>;
}

export function createFakeRuntime(config: FakeRuntimeConfig = {}): FakeRuntime {
  const descriptors = config.descriptors
    ? [...config.descriptors]
    : DEFAULT_RUNTIME_IDS.map(defaultDescriptor);
  const descriptorMap = new Map(descriptors.map((descriptor) => [descriptor.id, descriptor]));
  const turns: FakeTurnConfig[] = [...(config.turns ?? [])];
  const consumedTurns = new Set<number>();
  const openedSessions: FakeOpenedSessionRecord[] = [];
  const activeSessions = new Set<string>();
  const injectedBySession = new Map<string, RuntimeHistoryInjectionItem[]>();
  const promptsBySession = new Map<string, string[]>();
  const steeredBySession = new Map<string, string[]>();
  const answeredQuestions: FakeAnsweredQuestionRecord[] = [];
  const binaryOverrides = new Map<RuntimeId, string>();
  const barriers = new Map<string, BarrierState>();
  const releasedBarriers = new Set<string>();
  let sessionCounter = 0;

  const getOrCreateBarrier = (barrierId: string): BarrierState => {
    const existing = barriers.get(barrierId);
    if (existing) return existing;
    let resolveFn: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      resolveFn = resolve;
    });
    const state: BarrierState = {
      reached: false,
      released: releasedBarriers.has(barrierId),
      promise,
      resolve: () => {
        state.released = true;
        resolveFn();
      },
      waiters: []
    };
    if (state.released) {
      resolveFn();
    }
    barriers.set(barrierId, state);
    return state;
  };

  const markBarrierReached = (barrierId: string): BarrierState => {
    const barrier = getOrCreateBarrier(barrierId);
    barrier.reached = true;
    if (barrier.released) barrier.resolve();
    for (const waiter of barrier.waiters.splice(0)) waiter();
    return barrier;
  };

  const capabilitiesFor = (runtimeId: RuntimeId): RuntimeStaticCapabilities =>
    config.capabilities?.[runtimeId] ?? defaultCapabilities(runtimeId);

  const pickTurn = (text: string): FakeTurnConfig | undefined => {
    for (let i = 0; i < turns.length; i += 1) {
      if (consumedTurns.has(i)) continue;
      const candidate = turns[i]!;
      if (turnMatches(candidate, text)) {
        consumedTurns.add(i);
        return candidate;
      }
    }
    return undefined;
  };

  return {
    getOpenedSessions(): readonly FakeOpenedSessionRecord[] {
      return [...openedSessions];
    },

    getLastOpenedSession(runtimeId?: RuntimeId): FakeOpenedSessionRecord | undefined {
      if (!runtimeId) return openedSessions[openedSessions.length - 1];
      for (let i = openedSessions.length - 1; i >= 0; i -= 1) {
        if (openedSessions[i]!.runtimeId === runtimeId) return openedSessions[i];
      }
      return undefined;
    },

    getAnsweredQuestions(sessionId?: string): readonly FakeAnsweredQuestionRecord[] {
      return answeredQuestions
        .filter((entry) => sessionId === undefined || entry.sessionId === sessionId)
        .map((entry) => ({ ...entry, answers: { ...entry.answers } }));
    },

    setBinaryOverride(runtimeId: RuntimeId, binaryPath: string | null): void {
      if (binaryPath === null || binaryPath.trim().length === 0) {
        binaryOverrides.delete(runtimeId);
        return;
      }
      binaryOverrides.set(runtimeId, binaryPath.trim());
    },

    getBinaryOverrides(): Readonly<Record<string, string>> {
      return { ...Object.fromEntries(binaryOverrides.entries()) };
    },

    getInjectedHistories(): readonly {
      readonly sessionId: string;
      readonly items: readonly RuntimeHistoryInjectionItem[];
    }[] {
      return [...injectedBySession.entries()].map(([sessionId, items]) => ({
        sessionId,
        items: [...items]
      }));
    },

    getInjectedHistory(sessionId: string): readonly RuntimeHistoryInjectionItem[] {
      return [...(injectedBySession.get(sessionId) ?? [])];
    },

    getPrompts(sessionId?: string): readonly string[] {
      if (sessionId !== undefined) return [...(promptsBySession.get(sessionId) ?? [])];
      return [...promptsBySession.values()].flat();
    },

    getSteeredTexts(sessionId?: string): readonly string[] {
      if (sessionId !== undefined) return [...(steeredBySession.get(sessionId) ?? [])];
      return [...steeredBySession.values()].flat();
    },

    getActiveSessionCount(): number {
      return activeSessions.size;
    },

    pushTurn(turn: FakeTurnConfig): void {
      turns.push(turn);
    },

    waitForBarrier(barrierId: string, timeoutMs = 5000): Promise<void> {
      const barrier = getOrCreateBarrier(barrierId);
      if (barrier.reached) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for fake runtime barrier "${barrierId}"`));
        }, timeoutMs);
        barrier.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },

    releaseBarrier(barrierId: string): boolean {
      const barrier = getOrCreateBarrier(barrierId);
      const wasReleased = barrier.released;
      barrier.resolve();
      return !wasReleased;
    },

    releaseAllBarriers(): void {
      for (const [barrierId, barrier] of barriers) {
        releasedBarriers.add(barrierId);
        barrier.resolve();
      }
    },

    listDescriptors(): readonly RuntimeDescriptor[] {
      return [...descriptors];
    },

    getDescriptor(runtimeId: RuntimeId): RuntimeDescriptor | undefined {
      return descriptorMap.get(runtimeId);
    },

    async probe(runtimeId: RuntimeId): Promise<RuntimeProbeResult> {
      const custom = config.probes?.[runtimeId];
      return {
        runtimeId,
        installed: custom?.installed ?? true,
        ...(custom?.binaryPath !== undefined ? { binaryPath: custom.binaryPath } : {}),
        ...(custom?.version !== undefined ? { version: custom.version } : {}),
        meetsMinVersion: custom?.meetsMinVersion ?? true,
        upgradeAdvice: custom?.upgradeAdvice ?? null,
        capabilities: custom?.capabilities ?? capabilitiesFor(runtimeId)
      };
    },

    async probeAll(): Promise<readonly RuntimeProbeResult[]> {
      return Promise.all(descriptors.map((descriptor) => this.probe(descriptor.id)));
    },

    async authStatus(runtimeId: RuntimeId): Promise<RuntimeAuthStatus> {
      const custom = config.authStatuses?.[runtimeId];
      return {
        runtimeId,
        authenticated: custom?.authenticated ?? true,
        method: custom?.method ?? 'fake',
        ...(custom?.accountLabel !== undefined ? { accountLabel: custom.accountLabel } : {}),
        ...(custom?.detail !== undefined ? { detail: custom.detail } : {}),
        ...(typeof custom?.trainingOptIn === 'boolean'
          ? { trainingOptIn: custom.trainingOptIn }
          : {})
      };
    },

    async listModels(runtimeId: RuntimeId): Promise<readonly RuntimeModelEntry[]> {
      return config.models?.[runtimeId] ?? [];
    },

    async accountUsage(runtimeId: RuntimeId): Promise<RuntimeAccountUsage | null> {
      if (config.accountUsages && Object.hasOwn(config.accountUsages, runtimeId)) {
        return config.accountUsages[runtimeId] ?? null;
      }
      return null;
    },

    async checkUpdate(runtimeId: RuntimeId): Promise<RuntimeUpdateInfo | null> {
      if (config.updates && Object.hasOwn(config.updates, runtimeId)) {
        return config.updates[runtimeId] ?? null;
      }
      return null;
    },

    async upgrade(runtimeId: RuntimeId): Promise<RuntimeUpgradeResult> {
      if (config.upgrades && Object.hasOwn(config.upgrades, runtimeId)) {
        return (
          config.upgrades[runtimeId] ?? {
            runtimeId,
            kind: 'unsupported',
            reason: 'upgrade_not_supported'
          }
        );
      }
      return { runtimeId, kind: 'unsupported', reason: 'upgrade_not_supported' };
    },

    async openSession(options: RuntimeOpenSessionOptions): Promise<RuntimeSessionPort> {
      options.onOpenStep?.({
        seq: 1,
        method: 'prepare',
        durationMs: 1,
        outcome: 'success'
      });
      const runtimeId = options.runtimeId;
      const capabilities = capabilitiesFor(runtimeId);
      const sessionId = options.resume ?? `fake-${runtimeId}-${(sessionCounter += 1)}`;
      const profileDir = path.join(options.profileRoot, runtimeId);
      const record: FakeOpenedSessionRecord = {
        runtimeId,
        sessionId,
        options
      };
      openedSessions.push(record);
      activeSessions.add(sessionId);
      injectedBySession.set(sessionId, []);
      promptsBySession.set(sessionId, []);
      steeredBySession.set(sessionId, []);

      const log: RuntimeSessionEvent[] = [];
      const observers = new Set<(event: RuntimeSessionEvent) => void>();
      const queuedInputs: Array<{ readonly inputId: string; readonly text: string }> = [];
      let nextSeq = 0;
      let disposed = false;
      let running = false;
      let abortRequested = false;
      let abortWake: (() => void) | null = null;
      let lastCheckpoint: RuntimeCompactionCheckpoint | null = null;
      let cumulativeUsage: RuntimeTokenTotals | null = null;
      let usageFold: RuntimeQueryFold<RuntimeUsageSummary> = { value: { total: null }, seq: -1 };
      let contextUsageFold: RuntimeQueryFold<{
        readonly tokens: number;
        readonly contextWindow: number;
      } | null> = { value: null, seq: -1 };
      const modelFold: RuntimeQueryFold<string | null> = {
        value: options.model ?? null,
        seq: -1
      };

      const emit = (payload: EventWithoutSeq): RuntimeSessionEvent => {
        const event = { ...payload, seq: nextSeq } as RuntimeSessionEvent;
        nextSeq += 1;
        log.push(event);
        for (const observer of [...observers]) {
          observer(event);
        }
        return event;
      };

      const abortPromise = (): Promise<void> =>
        new Promise<void>((resolve) => {
          if (abortRequested) {
            resolve();
            return;
          }
          abortWake = resolve;
        });

      const sleep = async (ms: number, wake: Promise<void>): Promise<void> => {
        if (ms <= 0) return;
        await Promise.race([new Promise<void>((resolve) => setTimeout(resolve, ms)), wake]);
      };

      const runTurn = async (text: string, inputId?: string): Promise<void> => {
        const turn = pickTurn(text);
        const wake = abortPromise();
        emit({ kind: 'turn_started', turnId: inputId ?? `turn-${nextSeq}`, agentPath: [] });
        emit({ kind: 'status', status: 'running', agentPath: [] });

        if (turn?.barrierId) {
          const barrier = markBarrierReached(turn.barrierId);
          await Promise.race([barrier.promise, wake]);
        }
        if (turn?.delayMs && turn.delayMs > 0) {
          await sleep(turn.delayMs, wake);
        }

        let outcome: 'completed' | 'aborted' | 'failed' = turn?.outcome ?? 'completed';
        if (abortRequested) outcome = 'aborted';

        if (outcome !== 'aborted') {
          for (const delta of turn?.deltas ?? (turn?.replyText !== undefined ? [turn.replyText] : [])) {
            emit({ kind: 'text_delta', text: delta, agentPath: [] });
          }

          for (const question of turn?.userQuestions ?? []) {
            emit({
              kind: 'user_question',
              requestId: question.requestId,
              questions: question.questions,
              agentPath: []
            });
          }

          for (const call of turn?.toolCalls ?? []) {
            const callId = call.callId ?? `call-${nextSeq}`;
            emit({
              kind: 'tool_call',
              callId,
              toolName: call.toolName,
              ...(call.input !== undefined ? { input: call.input } : {}),
              status: 'started',
              agentPath: []
            });
            emit({
              kind: 'tool_call',
              callId,
              toolName: call.toolName,
              ...(call.input !== undefined ? { input: call.input } : {}),
              status: call.failed ? 'failed' : 'completed',
              ...(call.outputText !== undefined ? { outputText: call.outputText } : {}),
              ...(call.fileChanges !== undefined ? { fileChanges: call.fileChanges } : {}),
              agentPath: []
            });
          }

          if (turn?.fileChanges && turn.fileChanges.length > 0) {
            const callId = `call-files-${nextSeq}`;
            emit({
              kind: 'tool_call',
              callId,
              toolName: 'file_changes',
              status: 'completed',
              outputText: '',
              fileChanges: turn.fileChanges,
              agentPath: []
            });
          }

          if (turn?.compactionCheckpoint) {
            lastCheckpoint = turn.compactionCheckpoint;
            emit({ kind: 'compaction', phase: 'started', agentPath: [] });
            emit({
              kind: 'compaction',
              phase: 'ended',
              checkpoint: turn.compactionCheckpoint,
              agentPath: []
            });
          }
        }

        if (turn?.usage) {
          cumulativeUsage = addTotals(cumulativeUsage, toTotals(turn.usage));
          usageFold = { value: { total: cumulativeUsage }, seq: nextSeq };
          emit({
            kind: 'usage',
            usage: { total: cumulativeUsage },
            ...(turn.contextUsage !== undefined ? { contextUsage: turn.contextUsage } : {}),
            agentPath: []
          });
        } else if (turn?.contextUsage) {
          emit({
            kind: 'usage',
            usage: usageFold.value,
            contextUsage: turn.contextUsage,
            agentPath: []
          });
        }
        if (turn?.contextUsage) {
          contextUsageFold = { value: turn.contextUsage, seq: nextSeq };
        }

        emit({
          kind: 'turn_ended',
          outcome,
          ...(turn?.forkAnchor !== undefined ? { forkAnchor: turn.forkAnchor } : {}),
          ...(outcome === 'failed' && turn?.errorMessage !== undefined
            ? { errorMessage: turn.errorMessage }
            : {}),
          ...(outcome === 'failed' && turn?.failureClass !== undefined
            ? { failureClass: turn.failureClass }
            : {}),
          agentPath: []
        });
        emit({ kind: 'status', status: 'idle', agentPath: [] });
        running = false;
        abortRequested = false;
        abortWake = null;
      };

      const session: {
        -readonly [K in keyof RuntimeSessionPort]: RuntimeSessionPort[K];
      } = {
        id: sessionId,
        runtimeId,
        profileDir,
        effectivePermissions: (() => {
          const requestedMode: RuntimePermissionMode = options.permissions?.mode ?? 'full-access';
          if (requestedMode === 'inherit') {
            return { requestedMode, mechanism: 'inherit' as const };
          }
          if (requestedMode === 'read-only') {
            return {
              requestedMode,
              mechanism: capabilities.supportsNativeReadOnly ? ('native' as const) : ('os-sandbox' as const)
            };
          }
          return { requestedMode, mechanism: 'bypass' as const };
        })(),
        capabilities: {
          durableQueue: true,
          attribution: 'attributed',
          images: true,
          ...(options.instructions?.nativeAutoMemory === 'off'
            ? { nativeMemory: 'off' as const }
            : {})
        },

        async prompt(
          text: string,
          promptOptions?: RuntimePromptOptions
        ): Promise<RuntimeSessionControlOutcome> {
          if (
            promptOptions?.inputId !== undefined &&
            !UUID_RE.test(promptOptions.inputId)
          ) {
            throw new Error('inputId must be a UUID');
          }
          if (disposed) {
            return { accepted: false, code: 'disposed', reason: 'Session is disposed' };
          }
          if (running) {
            return { accepted: false, code: 'busy', reason: 'Turn already running' };
          }
          running = true;
          abortRequested = false;
          promptsBySession.get(sessionId)!.push(text);
          void runTurn(text, promptOptions?.inputId);
          return { accepted: true };
        },

        async queue(
          text: string,
          queueOptions?: RuntimePromptOptions
        ): Promise<RuntimeSessionControlOutcome> {
          if (queueOptions?.inputId !== undefined && !UUID_RE.test(queueOptions.inputId)) {
            throw new Error('inputId must be a UUID');
          }
          if (disposed) {
            return { accepted: false, code: 'disposed', reason: 'Session is disposed' };
          }
          queuedInputs.push({
            inputId: queueOptions?.inputId ?? randomUUID(),
            text
          });
          return { accepted: true };
        },

        async withdraw(inputId: string): Promise<RuntimeSessionControlOutcome> {
          const index = queuedInputs.findIndex((item) => item.inputId === inputId);
          if (index === -1) {
            return { accepted: false, code: 'not_queued', reason: `Input "${inputId}" not queued` };
          }
          queuedInputs.splice(index, 1);
          return { accepted: true };
        },

        async steer(
          text: string,
          steerOptions?: RuntimePromptOptions
        ): Promise<RuntimeSessionControlOutcome> {
          if (steerOptions?.inputId !== undefined && !UUID_RE.test(steerOptions.inputId)) {
            throw new Error('inputId must be a UUID');
          }
          if (disposed) {
            return { accepted: false, code: 'disposed', reason: 'Session is disposed' };
          }
          if (!running) {
            return { accepted: false, code: 'no_active_turn', reason: 'No active turn to steer' };
          }
          steeredBySession.get(sessionId)!.push(text);
          emit({ kind: 'text_delta', text: `[steered] ${text}`, agentPath: [] });
          return { accepted: true };
        },

        async interrupt(): Promise<RuntimeSessionControlOutcome> {
          if (disposed) {
            return { accepted: false, code: 'disposed', reason: 'Session is disposed' };
          }
          if (!running) {
            return { accepted: false, code: 'no_active_turn', reason: 'No active turn to interrupt' };
          }
          abortRequested = true;
          abortWake?.();
          return { accepted: true };
        },

        async compact(compactOptions?: {
          readonly timeoutMs?: number;
          readonly signal?: AbortSignal;
        }): Promise<RuntimeCompactionOutcome> {
          if (disposed) {
            return { accepted: false, reason: 'Session is disposed' };
          }
          if (compactOptions?.signal?.aborted) {
            return { accepted: false, reason: 'Compaction aborted' };
          }
          const checkpoint: RuntimeCompactionCheckpoint = {
            summaryText: 'Summary: fake runtime compaction checkpoint',
            visibility: 'plaintext'
          };
          lastCheckpoint = checkpoint;
          emit({ kind: 'compaction', phase: 'started', agentPath: [] });
          emit({ kind: 'compaction', phase: 'ended', checkpoint, agentPath: [] });
          return { accepted: true, checkpoint };
        },

        async answerQuestion(
          requestId: string,
          answers: Readonly<Record<string, string | readonly string[]>>
        ): Promise<void> {
          answeredQuestions.push({
            sessionId,
            requestId,
            answers: { ...answers }
          });
        },

        async injectHistory(
          items: readonly RuntimeHistoryInjectionItem[]
        ): Promise<RuntimeHistoryInjectionResult> {
          const existing = injectedBySession.get(sessionId)!;
          existing.push(...items);
          return {
            supported: true,
            injectedCount: items.length,
            threadId: sessionId,
            nativeSessionFile: null
          };
        },

        events(
          observer: (event: RuntimeSessionEvent) => void,
          eventOptions?: { readonly afterSeq?: number }
        ): () => void {
          const afterSeq = eventOptions?.afterSeq;
          if (afterSeq !== undefined) {
            for (const event of log) {
              if (event.seq > afterSeq) observer(event);
            }
          }
          observers.add(observer);
          return () => {
            observers.delete(observer);
          };
        },

        usage(): RuntimeQueryFold<RuntimeUsageSummary> {
          return usageFold;
        },

        contextUsage(): RuntimeQueryFold<{
          readonly tokens: number;
          readonly contextWindow: number;
        } | null> {
          return contextUsageFold;
        },

        model(): RuntimeQueryFold<string | null> {
          return modelFold;
        },

        lastCompactionCheckpoint(): RuntimeCompactionCheckpoint | null {
          return lastCheckpoint;
        },

        async nativeSessionFile(): Promise<string | null> {
          return path.join(profileDir, `${sessionId}.jsonl`);
        },

        async dispose(): Promise<void> {
          disposed = true;
          running = false;
          abortRequested = true;
          abortWake?.();
          observers.clear();
          activeSessions.delete(sessionId);
        }
      };

      return session;
    }
  };
}

export type { RuntimeMcpServerConfig };

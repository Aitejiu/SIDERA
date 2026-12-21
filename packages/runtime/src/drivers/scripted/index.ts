import { randomUUID } from 'node:crypto';
import type {
  CompactionCheckpoint,
  HistoryInjectionItem,
  HistoryInjectionResult,
  QueryFold,
  RuntimeAccountUsage,
  RuntimeAuthStatus,
  RuntimeId,
  RuntimeModelEntry,
  RuntimeProbeResult,
  RuntimeSessionEvent,
  RuntimeStaticCapabilities,
  RuntimeTokenTotals,
  RuntimeUpdateInfo,
  RuntimeUpgradeResult,
  RuntimeUsageSummary,
  SessionCompactionOutcome,
  SessionControlOutcome,
  SessionDeliverOptions,
  SessionDeliverOutcome,
  SessionInputOptions
} from '../../contracts/index.js';
import type {
  DriverEventsOptions,
  DriverMetadata,
  DriverOpenSessionInput,
  DriverSession,
  RuntimeDriverPort
} from '../driver-port.js';

export interface ScriptedToolCall {
  readonly callId: string;
  readonly toolName: string;
  readonly input?: unknown;
  readonly outputText?: string;
  readonly failed?: boolean;
  readonly fileChanges?: readonly {
    readonly path: string;
    readonly kind: 'add' | 'modify' | 'delete';
  }[];
}

export interface ScriptedTurn {
  readonly matchText?: string | RegExp;
  readonly deltas?: readonly string[];
  readonly reasoningDeltas?: readonly string[];
  readonly messageId?: string;
  readonly toolCalls?: readonly ScriptedToolCall[];
  readonly compaction?: CompactionCheckpoint;
  readonly userQuestion?: {
    readonly requestId: string;
    readonly questions: unknown;
  };
  readonly usage?: RuntimeTokenTotals;
  readonly contextUsage?: { readonly tokens: number; readonly contextWindow: number };
  readonly outcome?: 'completed' | 'aborted' | 'failed';
  readonly errorMessage?: string;
  readonly failureClass?: string;
  readonly forkAnchor?: string;
}

export interface ScriptedSessionCapabilities {
  readonly durableQueue?: boolean;
  readonly attribution?: 'none' | 'opaque' | 'attributed' | 'nested';
  readonly images?: boolean;
  readonly nativeMemory?: 'on' | 'off';
  readonly steer?: boolean;
  readonly withdraw?: boolean;
  readonly stopTask?: boolean;
  readonly compact?: boolean;
  readonly injectHistory?: boolean;
  readonly answerQuestion?: boolean;
  readonly sideQuestion?: boolean;
  readonly nativeSessionFile?: string | null;
  readonly resources?: {
    readonly rss: number;
    readonly processes: number;
    readonly scope?: 'shared_process';
  } | null;
}

export interface ScriptedSessionScript {
  readonly sessionId?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly capabilities?: ScriptedSessionCapabilities;
  readonly turns?: readonly ScriptedTurn[];
  readonly sideQuestion?: {
    readonly answer?: string;
    readonly reason?: string;
    readonly usage?: RuntimeTokenTotals;
    readonly delayMs?: number;
    readonly throwMessage?: string;
  };
  readonly onOpen?: (input: DriverOpenSessionInput) => void;
}

export interface ScriptedDriverConfig {
  readonly metadata?: Readonly<Record<string, Partial<DriverMetadata>>>;
  readonly probes?: Readonly<Record<string, Partial<RuntimeProbeResult>>>;
  readonly authStatuses?: Readonly<Record<string, Partial<RuntimeAuthStatus>>>;
  readonly models?: Readonly<Record<string, readonly RuntimeModelEntry[]>>;
  readonly accountUsages?: Readonly<Record<string, RuntimeAccountUsage | null>>;
  readonly updates?: Readonly<Record<string, RuntimeUpdateInfo | null>>;
  readonly upgrades?: Readonly<Record<string, RuntimeUpgradeResult | null>>;
  readonly scripts?: Readonly<Record<string, readonly ScriptedSessionScript[]>>;
}

export interface ScriptedDriver extends RuntimeDriverPort {
  getInjectedHistory(sessionId: string): readonly HistoryInjectionItem[];
  getAnsweredQuestions(
    sessionId: string
  ): readonly {
    readonly requestId: string;
    readonly answers: Readonly<Record<string, string | readonly string[]>>;
  }[];
  getLastOpenInput(runtimeId: RuntimeId): DriverOpenSessionInput | undefined;
}

const DEFAULT_CAPABILITIES: RuntimeStaticCapabilities = {
  steer: true,
  images: false,
  manualCompaction: true,
  stopTask: false,
  fileChanges: true,
  nativeSessionFile: true,
  historyInjection: true,
  mcpTransports: ['stdio', 'http'],
  supportsMcpCredentials: true,
  supportsSystemPromptReplace: true,
  supportsAppendSystemPrompt: true,
  supportsNativeReadOnly: false,
  supportsSandboxReadOnlyFallback: true
};

function addTotals(a: RuntimeTokenTotals | null, b: RuntimeTokenTotals): RuntimeTokenTotals {
  if (!a) return { ...b };
  const merged: {
    -readonly [K in keyof RuntimeTokenTotals]: RuntimeTokenTotals[K];
  } = {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens
  };
  if (a.cacheReadTokens !== undefined || b.cacheReadTokens !== undefined) {
    merged.cacheReadTokens = (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0);
  }
  if (a.cacheWriteTokens !== undefined || b.cacheWriteTokens !== undefined) {
    merged.cacheWriteTokens = (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0);
  }
  if (a.reasoningTokens !== undefined || b.reasoningTokens !== undefined) {
    merged.reasoningTokens = (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0);
  }
  return merged;
}

function turnMatches(turn: ScriptedTurn, text: string): boolean {
  if (turn.matchText === undefined) return true;
  if (turn.matchText instanceof RegExp) return turn.matchText.test(text);
  return text.includes(turn.matchText);
}

type EventWithoutSeq = RuntimeSessionEvent extends infer E
  ? E extends { readonly seq: number }
    ? Omit<E, 'seq'>
    : never
  : never;

export function createScriptedDriver(config: ScriptedDriverConfig = {}): ScriptedDriver {
  const openCursors = new Map<string, number>();
  const injectedBySession = new Map<string, HistoryInjectionItem[]>();
  const answeredBySession = new Map<
    string,
    Array<{
      readonly requestId: string;
      readonly answers: Readonly<Record<string, string | readonly string[]>>;
    }>
  >();
  const lastOpenByRuntime = new Map<string, DriverOpenSessionInput>();

  return {
    getInjectedHistory(sessionId: string): readonly HistoryInjectionItem[] {
      return [...(injectedBySession.get(sessionId) ?? [])];
    },

    getAnsweredQuestions(sessionId: string) {
      return [...(answeredBySession.get(sessionId) ?? [])];
    },

    getLastOpenInput(runtimeId: RuntimeId): DriverOpenSessionInput | undefined {
      return lastOpenByRuntime.get(runtimeId);
    },

    getMetadata(runtimeId: RuntimeId): DriverMetadata | undefined {
      const custom = config.metadata?.[runtimeId];
      if (!custom) return undefined;
      return { id: runtimeId, ...custom };
    },

    async probe(runtimeId: RuntimeId): Promise<RuntimeProbeResult> {
      const custom = config.probes?.[runtimeId];
      if (custom) {
        return {
          runtimeId,
          installed: custom.installed ?? true,
          binaryPath: custom.binaryPath,
          version: custom.version,
          meetsMinVersion: custom.meetsMinVersion ?? true,
          upgradeAdvice: custom.upgradeAdvice ?? null,
          capabilities: custom.capabilities ?? DEFAULT_CAPABILITIES
        };
      }
      return {
        runtimeId,
        installed: true,
        binaryPath: `/scripted/bin/${runtimeId}`,
        version: '1.0.0-scripted',
        meetsMinVersion: true,
        upgradeAdvice: null,
        capabilities: DEFAULT_CAPABILITIES
      };
    },

    async authStatus(runtimeId: RuntimeId): Promise<RuntimeAuthStatus> {
      const custom = config.authStatuses?.[runtimeId];
      return {
        runtimeId,
        authenticated: custom?.authenticated ?? true,
        method: custom?.method ?? 'scripted',
        ...(custom?.accountLabel ? { accountLabel: custom.accountLabel } : {}),
        ...(custom?.detail ? { detail: custom.detail } : {}),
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

    async upgrade(runtimeId: RuntimeId): Promise<RuntimeUpgradeResult | null> {
      if (config.upgrades && Object.hasOwn(config.upgrades, runtimeId)) {
        return config.upgrades[runtimeId] ?? null;
      }
      return null;
    },

    async openSession(input: DriverOpenSessionInput): Promise<DriverSession> {
      const { runtimeId } = input.options;
      lastOpenByRuntime.set(runtimeId, input);

      const list = config.scripts?.[runtimeId] ?? [];
      const cursor = openCursors.get(runtimeId) ?? 0;
      const script = list[cursor] ?? list[list.length - 1] ?? {};
      openCursors.set(runtimeId, cursor + 1);
      input.options.onOpenStep?.({
        seq: 1,
        method: 'prepare',
        durationMs: 1,
        outcome: 'success'
      });
      script.onOpen?.(input);

      const sessionId = script.sessionId ?? `scripted-${runtimeId}-${randomUUID()}`;
      const caps = script.capabilities ?? {};
      const turns = script.turns ?? [];
      const consumedTurns = new Set<number>();

      let nextSeq = 0;
      const log: RuntimeSessionEvent[] = [];
      const observers = new Set<(event: RuntimeSessionEvent) => void>();
      const queuedInputs: Array<{ readonly inputId: string; readonly text: string }> = [];
      const activeTasks = new Set<string>();
      const injectedHistory: HistoryInjectionItem[] = [];
      const answeredQuestions: Array<{
        readonly requestId: string;
        readonly answers: Readonly<Record<string, string | readonly string[]>>;
      }> = [];
      injectedBySession.set(sessionId, injectedHistory);
      answeredBySession.set(sessionId, answeredQuestions);

      let disposed = false;
      let statusFold: QueryFold<'idle' | 'running'> = { value: 'idle', seq: -1 };
      const modelFold: QueryFold<string | null> = {
        value: script.model ?? input.options.model ?? null,
        seq: -1
      };
      const effortFold: QueryFold<string | null> = {
        value: script.effort ?? input.options.effort ?? null,
        seq: -1
      };
      let totalTokens: RuntimeTokenTotals | null = null;
      let usageFold: QueryFold<RuntimeUsageSummary> = { value: { total: null }, seq: -1 };
      let contextUsageFold: QueryFold<{
        readonly tokens: number;
        readonly contextWindow: number;
      } | null> = { value: null, seq: -1 };

      const emit = (payload: EventWithoutSeq): RuntimeSessionEvent => {
        const event = { ...payload, seq: nextSeq } as RuntimeSessionEvent;
        nextSeq += 1;
        log.push(event);
        if (event.kind === 'status') {
          statusFold = { value: event.status, seq: event.seq };
        } else if (event.kind === 'turn_started') {
          statusFold = { value: 'running', seq: event.seq };
        } else if (event.kind === 'turn_ended') {
          statusFold = { value: 'idle', seq: event.seq };
        } else if (event.kind === 'usage') {
          usageFold = { value: event.usage, seq: event.seq };
          if (event.contextUsage !== undefined) {
            contextUsageFold = { value: event.contextUsage, seq: event.seq };
          }
        }
        for (const obs of [...observers]) {
          obs(event);
        }
        return event;
      };

      const pickTurn = (text: string): ScriptedTurn | undefined => {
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

      const runTurn = (text: string, inputId?: string): void => {
        const rootPath: readonly string[] = [];
        const turn = pickTurn(text);
        emit({ kind: 'turn_started', turnId: inputId ?? `turn-${nextSeq}`, agentPath: rootPath });

        if (!turn) {
          emit({ kind: 'turn_ended', outcome: 'completed', agentPath: rootPath });
          return;
        }

        for (const rDelta of turn.reasoningDeltas ?? []) {
          emit({ kind: 'reasoning_delta', text: rDelta, agentPath: rootPath });
        }

        for (const delta of turn.deltas ?? []) {
          emit({
            kind: 'text_delta',
            text: delta,
            ...(turn.messageId !== undefined ? { messageId: turn.messageId } : {}),
            agentPath: rootPath
          });
        }

        for (const call of turn.toolCalls ?? []) {
          emit({
            kind: 'tool_call',
            callId: call.callId,
            toolName: call.toolName,
            ...(call.input !== undefined ? { input: call.input } : {}),
            status: 'started',
            agentPath: rootPath
          });
          emit({
            kind: 'tool_call',
            callId: call.callId,
            toolName: call.toolName,
            ...(call.input !== undefined ? { input: call.input } : {}),
            status: call.failed ? 'failed' : 'completed',
            ...(call.outputText !== undefined ? { outputText: call.outputText } : {}),
            ...(call.fileChanges !== undefined ? { fileChanges: call.fileChanges } : {}),
            agentPath: rootPath
          });
        }

        if (turn.userQuestion) {
          emit({
            kind: 'user_question',
            requestId: turn.userQuestion.requestId,
            questions: turn.userQuestion.questions,
            agentPath: rootPath
          });
        }

        if (turn.compaction) {
          emit({ kind: 'compaction', phase: 'started', agentPath: rootPath });
          emit({
            kind: 'compaction',
            phase: 'ended',
            checkpoint: turn.compaction,
            agentPath: rootPath
          });
        }

        if (turn.usage || turn.contextUsage !== undefined) {
          if (turn.usage) {
            totalTokens = addTotals(totalTokens, turn.usage);
          }
          emit({
            kind: 'usage',
            usage: { total: totalTokens },
            ...(turn.contextUsage !== undefined ? { contextUsage: turn.contextUsage } : {}),
            agentPath: rootPath
          });
        }

        emit({
          kind: 'turn_ended',
          outcome: turn.outcome ?? 'completed',
          ...(turn.forkAnchor !== undefined ? { forkAnchor: turn.forkAnchor } : {}),
          ...(turn.errorMessage !== undefined ? { errorMessage: turn.errorMessage } : {}),
          ...(turn.failureClass !== undefined ? { failureClass: turn.failureClass } : {}),
          agentPath: rootPath
        });
      };

      const session: {
        -readonly [K in keyof DriverSession]: DriverSession[K];
      } = {
        id: sessionId,
        runtimeId,
        capabilities: {
          durableQueue: caps.durableQueue ?? false,
          attribution: caps.attribution ?? 'attributed',
          images: caps.images ?? false,
          ...(caps.nativeMemory !== undefined ? { nativeMemory: caps.nativeMemory } : {})
        },

        async prompt(text: string, options?: SessionInputOptions): Promise<SessionControlOutcome> {
          if (disposed) {
            return { accepted: false, code: 'disposed', reason: 'Session is disposed' };
          }
          if (statusFold.value === 'running') {
            return { accepted: false, code: 'busy', reason: 'Turn already running' };
          }
          runTurn(text, options?.inputId);
          return { accepted: true };
        },

        async queue(text: string, options?: SessionInputOptions): Promise<SessionControlOutcome> {
          if (disposed) {
            return { accepted: false, code: 'disposed', reason: 'Session is disposed' };
          }
          const inputId = options?.inputId ?? randomUUID();
          queuedInputs.push({ inputId, text });
          return { accepted: true };
        },

        async deliver(text: string, options?: SessionDeliverOptions): Promise<SessionDeliverOutcome> {
          if (disposed) {
            return {
              accepted: false,
              landed: 'rejected',
              code: 'disposed',
              reason: 'Session is disposed'
            };
          }
          const when = options?.when ?? 'now';
          if (when === 'next_turn') {
            const outcome = await session.queue(text, options);
            return outcome.accepted
              ? { accepted: true, landed: 'queued' }
              : { accepted: false, landed: 'rejected', code: outcome.code, reason: outcome.reason };
          }
          if (when === 'interrupt' && statusFold.value === 'running') {
            await session.abort();
            const outcome = await session.prompt(text, options);
            return outcome.accepted
              ? { accepted: true, landed: 'prompted' }
              : { accepted: false, landed: 'rejected', code: outcome.code, reason: outcome.reason };
          }
          if (statusFold.value === 'running' && session.steer) {
            const outcome = await session.steer(text, options);
            return outcome.accepted
              ? { accepted: true, landed: 'steered' }
              : { accepted: false, landed: 'rejected', code: outcome.code, reason: outcome.reason };
          }
          const outcome = await session.prompt(text, options);
          return outcome.accepted
            ? { accepted: true, landed: 'prompted' }
            : { accepted: false, landed: 'rejected', code: outcome.code, reason: outcome.reason };
        },

        async abort(): Promise<SessionControlOutcome> {
          if (disposed) {
            return { accepted: false, code: 'disposed', reason: 'Session is disposed' };
          }
          if (statusFold.value !== 'running') {
            return { accepted: false, code: 'no_active_turn', reason: 'No active turn to abort' };
          }
          emit({ kind: 'turn_ended', outcome: 'aborted', agentPath: [] });
          return { accepted: true };
        },

        async dispose(): Promise<void> {
          disposed = true;
          observers.clear();
        },

        events(observer: (event: RuntimeSessionEvent) => void, options?: DriverEventsOptions) {
          const afterSeq = options?.afterSeq;
          if (afterSeq !== undefined) {
            for (const event of log) {
              if (event.seq > afterSeq) {
                observer(event);
              }
            }
          }
          observers.add(observer);
          return () => {
            observers.delete(observer);
          };
        },

        status: () => statusFold,
        model: () => modelFold,
        effort: () => effortFold,
        usage: () => usageFold,
        contextUsage: () => contextUsageFold
      };

      // Attach optional methods ONLY when enabled in script capabilities (Presence-as-Capability)
      if (caps.steer === true) {
        session.steer = async (text: string) => {
          if (disposed) {
            return { accepted: false, code: 'disposed', reason: 'Session is disposed' };
          }
          emit({ kind: 'text_delta', text: `[steered] ${text}`, agentPath: [] });
          return { accepted: true };
        };
      }

      if (caps.withdraw === true) {
        session.withdraw = async (inputId: string) => {
          const idx = queuedInputs.findIndex((item) => item.inputId === inputId);
          if (idx === -1) {
            return { accepted: false, code: 'not_queued', reason: `Input "${inputId}" not queued` };
          }
          queuedInputs.splice(idx, 1);
          return { accepted: true };
        };
      }

      if (caps.stopTask === true) {
        session.stopTask = async (taskId: string) => {
          activeTasks.delete(taskId);
          emit({
            kind: 'task_lifecycle',
            taskId,
            status: 'stopped',
            agentPath: []
          });
          return { accepted: true };
        };
      }

      if (caps.compact === true) {
        session.compact = async (options?: {
          readonly timeoutMs?: number;
          readonly signal?: AbortSignal;
        }): Promise<SessionCompactionOutcome> => {
          if (disposed) {
            return { accepted: false, reason: 'Session is disposed' };
          }
          if (options?.signal?.aborted) {
            return { accepted: false, reason: 'Compaction aborted' };
          }
          const checkpoint: CompactionCheckpoint = {
            summaryText: 'Summary: scripted compaction checkpoint',
            visibility: 'plaintext'
          };
          emit({ kind: 'compaction', phase: 'started', agentPath: [] });
          emit({ kind: 'compaction', phase: 'ended', checkpoint, agentPath: [] });
          return { accepted: true, checkpoint };
        };
      }

      if (caps.injectHistory === true) {
        session.injectHistory = async (
          items: readonly HistoryInjectionItem[]
        ): Promise<HistoryInjectionResult> => {
          injectedHistory.push(...items);
          return {
            supported: true,
            injectedCount: items.length,
            threadId: sessionId,
            nativeSessionFile: caps.nativeSessionFile ?? null
          };
        };
      }

      if (caps.answerQuestion === true) {
        session.answerQuestion = async (
          requestId: string,
          answers: Readonly<Record<string, string | readonly string[]>>
        ) => {
          answeredQuestions.push({ requestId, answers });
        };
      }

      if (caps.sideQuestion === true || script.sideQuestion !== undefined) {
        const sideConfig = script.sideQuestion;
        session.askSideQuestion = async (sideInput) => {
          if (sideConfig?.delayMs && sideConfig.delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, sideConfig.delayMs));
          }
          if (sideConfig?.throwMessage !== undefined) {
            throw new Error(sideConfig.throwMessage);
          }
          if (sideConfig?.reason !== undefined) {
            return {
              ok: false,
              reason: sideConfig.reason,
              ...(sideConfig.usage ? { usage: sideConfig.usage } : {}),
              mechanism: 'native_fork'
            };
          }
          return {
            ok: true,
            answer: sideConfig?.answer ?? `Side answer: ${sideInput.question}`,
            ...(sideConfig?.usage ? { usage: sideConfig.usage } : {}),
            mechanism: 'native_fork'
          };
        };
      }

      if (caps.nativeSessionFile !== undefined) {
        const file = caps.nativeSessionFile;
        session.nativeSessionFile = async () => file;
      }

      if (caps.resources !== undefined) {
        const res = caps.resources;
        session.resources = async () => res;
      }

      return session;
    }
  };
}

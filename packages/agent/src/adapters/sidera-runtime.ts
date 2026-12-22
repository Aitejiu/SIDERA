import {
  createRuntime,
  type RuntimeEngine,
  type RuntimeSession as L1RuntimeSession,
  type RuntimeSessionEvent as L1SessionEvent,
  type SessionControlOutcome as L1ControlOutcome,
  type SessionMountOptions
} from '@sidera/runtime';
import type {
  RuntimeCompactionCheckpoint,
  RuntimeCompactionOutcome,
  RuntimeHistoryInjectionItem,
  RuntimeHistoryInjectionResult,
  RuntimePort,
  RuntimePromptOptions,
  RuntimeQueryFold,
  RuntimeSessionControlOutcome,
  RuntimeSessionEvent,
  RuntimeSessionPort,
  RuntimeUsageSummary
} from '../contracts/index.js';

function mapOutcome(outcome: L1ControlOutcome): RuntimeSessionControlOutcome {
  return {
    accepted: outcome.accepted,
    ...(outcome.code !== undefined ? { code: outcome.code } : {}),
    ...(outcome.reason !== undefined ? { reason: outcome.reason } : {})
  };
}

function mapEvent(event: L1SessionEvent): RuntimeSessionEvent {
  return { ...event } as RuntimeSessionEvent;
}

function wrapSession(l1: L1RuntimeSession): RuntimeSessionPort {
  let lastCheckpoint: RuntimeCompactionCheckpoint | null = null;
  const unsubscribeInternal = l1.events(
    (event) => {
      if (event.kind === 'compaction' && event.phase === 'ended' && event.checkpoint) {
        lastCheckpoint = event.checkpoint;
      }
    },
    { afterSeq: -1 }
  );

  const session: {
    -readonly [K in keyof RuntimeSessionPort]: RuntimeSessionPort[K];
  } = {
    get id(): string {
      return l1.id;
    },
    runtimeId: l1.runtimeId,
    profileDir: l1.profileDir,
    effectivePermissions: l1.effectivePermissions,
    capabilities: l1.capabilities,

    async prompt(
      text: string,
      options?: RuntimePromptOptions
    ): Promise<RuntimeSessionControlOutcome> {
      return mapOutcome(await l1.prompt(text, options));
    },

    async queue(
      text: string,
      options?: RuntimePromptOptions
    ): Promise<RuntimeSessionControlOutcome> {
      return mapOutcome(await l1.queue(text, options));
    },

    async interrupt(): Promise<RuntimeSessionControlOutcome> {
      return mapOutcome(await l1.abort());
    },

    events(
      observer: (event: RuntimeSessionEvent) => void,
      options?: {
        readonly afterSeq?: number;
        readonly coalesceText?: boolean | { readonly maxHoldMs: number };
      }
    ): () => void {
      return l1.events((event) => observer(mapEvent(event)), options);
    },

    usage(): RuntimeQueryFold<RuntimeUsageSummary> {
      const fold = l1.usage();
      return { value: fold.value as RuntimeUsageSummary, seq: fold.seq };
    },

    contextUsage(): RuntimeQueryFold<{
      readonly tokens: number;
      readonly contextWindow: number;
    } | null> {
      const fold = l1.contextUsage();
      return { value: fold.value, seq: fold.seq };
    },

    model(): RuntimeQueryFold<string | null> {
      const fold = l1.model();
      return { value: fold.value, seq: fold.seq };
    },

    lastCompactionCheckpoint(): RuntimeCompactionCheckpoint | null {
      return lastCheckpoint;
    },

    async nativeSessionFile(): Promise<string | null> {
      return (await l1.nativeSessionFile?.()) ?? null;
    },

    async dispose(): Promise<void> {
      unsubscribeInternal();
      await l1.dispose();
    }
  };

  if (typeof l1.withdraw === 'function') {
    const withdrawFn = l1.withdraw;
    session.withdraw = async (inputId: string) => mapOutcome(await withdrawFn.call(l1, inputId));
  }
  if (typeof l1.steer === 'function') {
    const steerFn = l1.steer;
    session.steer = async (text: string, options?: RuntimePromptOptions) =>
      mapOutcome(await steerFn.call(l1, text, options));
  }
  if (typeof l1.compact === 'function') {
    const compactFn = l1.compact;
    session.compact = async (options?: {
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    }): Promise<RuntimeCompactionOutcome> => {
      lastCheckpoint = null;
      const result = await compactFn.call(l1, options);
      if (result.checkpoint) {
        lastCheckpoint = result.checkpoint;
      }
      return result;
    };
  }
  if (typeof l1.injectHistory === 'function') {
    const injectFn = l1.injectHistory;
    session.injectHistory = async (
      items: readonly RuntimeHistoryInjectionItem[]
    ): Promise<RuntimeHistoryInjectionResult> => injectFn.call(l1, items);
  }
  if (typeof l1.askSideQuestion === 'function') {
    const sideQuestionFn = l1.askSideQuestion;
    session.askSideQuestion = async (input) => sideQuestionFn.call(l1, input);
  }
  if (typeof l1.answerQuestion === 'function') {
    const answerQuestionFn = l1.answerQuestion;
    session.answerQuestion = async (requestId, answers) =>
      answerQuestionFn.call(l1, requestId, answers);
  }

  return session;
}

export function createSideraRuntimeAdapter(engine?: RuntimeEngine): RuntimePort {
  const runtime = engine ?? createRuntime();
  return {
    listDescriptors: () => runtime.listDescriptors(),
    getDescriptor: (runtimeId) => runtime.getDescriptor(runtimeId),
    probe: (runtimeId) => runtime.probe(runtimeId),
    probeAll: () => runtime.probeAll(),
    authStatus: (runtimeId) => runtime.authStatus(runtimeId),
    listModels: (runtimeId) => runtime.listModels(runtimeId),
    accountUsage: (runtimeId) => runtime.accountUsage(runtimeId),
    checkUpdate: (runtimeId) => runtime.checkUpdate(runtimeId),
    upgrade: (runtimeId, options) =>
      runtime.upgrade(
        runtimeId,
        options as Parameters<RuntimeEngine['upgrade']>[1]
      ),
    async openSession(options): Promise<RuntimeSessionPort> {
      const session = await runtime.openSession(options as SessionMountOptions);
      return wrapSession(session);
    },
    setBinaryOverride: (runtimeId, binaryPath) => {
      runtime.setBinaryOverride(runtimeId, binaryPath);
    },
    getBinaryOverrides: () => runtime.getBinaryOverrides()
  };
}

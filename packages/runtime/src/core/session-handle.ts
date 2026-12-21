import {
  RuntimeSessionDisposedError,
  type CompactionCheckpoint,
  type HistoryInjectionItem,
  type HistoryInjectionResult,
  type QueryFold,
  type RuntimeSession,
  type RuntimeSessionEvent,
  type RuntimeUsageSummary,
  type SessionCompactionOutcome,
  type SessionControlOutcome,
  type SessionDeliverOptions,
  type SessionDeliverOutcome,
  type SessionEffectivePermissions,
  type SessionInputOptions,
  type SideQuestionOutcome
} from '../contracts/index.js';
import type { DriverSession } from '../drivers/driver-port.js';
import type { Redactor } from './redaction.js';

function sameAgentPath(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function redactCheckpoint(
  checkpoint: CompactionCheckpoint | undefined,
  redactor: Redactor
): CompactionCheckpoint | undefined {
  if (!checkpoint) return undefined;
  if (checkpoint.summaryText === null) return checkpoint;
  const redacted = redactor.redact(checkpoint.summaryText);
  return redacted === checkpoint.summaryText ? checkpoint : { ...checkpoint, summaryText: redacted };
}

function redactEvent(event: RuntimeSessionEvent, redactor: Redactor): RuntimeSessionEvent {
  switch (event.kind) {
    case 'text_delta': {
      const text = redactor.redact(event.text);
      return text === event.text ? event : { ...event, text };
    }
    case 'reasoning_delta': {
      const text = redactor.redact(event.text);
      return text === event.text ? event : { ...event, text };
    }
    case 'tool_call': {
      const input = event.input !== undefined ? redactor.redactUnknown(event.input) : undefined;
      const outputText =
        event.outputText !== undefined ? redactor.redact(event.outputText) : undefined;
      if (input === event.input && outputText === event.outputText) return event;
      return {
        ...event,
        ...(input !== undefined ? { input } : {}),
        ...(outputText !== undefined ? { outputText } : {})
      };
    }
    case 'task_lifecycle': {
      if (event.summary === undefined) return event;
      const summary = redactor.redact(event.summary);
      return summary === event.summary ? event : { ...event, summary };
    }
    case 'user_question': {
      const questions = redactor.redactUnknown(event.questions);
      return questions === event.questions ? event : { ...event, questions };
    }
    case 'compaction': {
      const checkpoint = redactCheckpoint(event.checkpoint, redactor);
      return checkpoint === event.checkpoint ? event : { ...event, checkpoint };
    }
    case 'turn_ended': {
      if (event.errorMessage === undefined) return event;
      const errorMessage = redactor.redact(event.errorMessage);
      return errorMessage === event.errorMessage ? event : { ...event, errorMessage };
    }
    case 'warning': {
      const message = redactor.redact(event.message);
      return message === event.message ? event : { ...event, message };
    }
    default:
      return event;
  }
}

function estimateEventBytes(event: RuntimeSessionEvent): number {
  return Buffer.byteLength(JSON.stringify(event), 'utf8');
}

function redactSideQuestionOutcome(
  outcome: SideQuestionOutcome,
  redactor: Redactor
): SideQuestionOutcome {
  const answer = outcome.answer !== undefined ? redactor.redact(outcome.answer) : undefined;
  const reason = outcome.reason !== undefined ? redactor.redact(outcome.reason) : undefined;
  if (answer === outcome.answer && reason === outcome.reason) return outcome;
  return {
    ...outcome,
    ...(answer !== undefined ? { answer } : {}),
    ...(reason !== undefined ? { reason } : {})
  };
}

interface Subscriber {
  readonly observer: (event: RuntimeSessionEvent) => void;
  readonly coalesce: boolean;
  readonly maxHoldMs?: number;
  active: boolean;
  held: Extract<RuntimeSessionEvent, { readonly kind: 'text_delta' }> | null;
  timer: ReturnType<typeof setTimeout> | null;
}

function clearSubscriberTimer(sub: Subscriber): void {
  if (sub.timer !== null) {
    clearTimeout(sub.timer);
    sub.timer = null;
  }
}

function flushSubscriber(sub: Subscriber): void {
  clearSubscriberTimer(sub);
  if (!sub.active || sub.held === null) {
    sub.held = null;
    return;
  }
  const event = sub.held;
  sub.held = null;
  sub.observer(event);
}

function dispatchToSubscriber(sub: Subscriber, event: RuntimeSessionEvent): void {
  if (!sub.active) return;

  if (!sub.coalesce) {
    sub.observer(event);
    return;
  }

  if (event.kind === 'text_delta') {
    if (
      sub.held !== null &&
      sameAgentPath(sub.held.agentPath, event.agentPath) &&
      sub.held.messageId === event.messageId
    ) {
      sub.held = {
        ...event,
        text: sub.held.text + event.text
      };
      return;
    }

    if (sub.held !== null) {
      flushSubscriber(sub);
      if (!sub.active) return;
    }

    sub.held = event;
    if (sub.maxHoldMs !== undefined) {
      sub.timer = setTimeout(() => {
        flushSubscriber(sub);
      }, sub.maxHoldMs);
    }
    return;
  }

  if (sub.held !== null) {
    flushSubscriber(sub);
    if (!sub.active) return;
  }
  sub.observer(event);
}

export interface SessionHandleParams {
  readonly driverSession: DriverSession;
  readonly profileDir: string;
  readonly effectivePermissions: SessionEffectivePermissions;
  readonly redactor: Redactor;
  readonly onDispose: () => Promise<void>;
  readonly retainedBytes?: number;
}

export function createSessionHandle(params: SessionHandleParams): RuntimeSession {
  const { driverSession, profileDir, effectivePermissions, redactor, onDispose, retainedBytes } =
    params;

  const retained: RuntimeSessionEvent[] = [];
  let retainedSizeBytes = 0;
  let elideCursor = 0;
  const subscribers = new Set<Subscriber>();

  let nextSeq = 0;
  let statusFold: QueryFold<'idle' | 'running'> = { value: driverSession.status().value, seq: -1 };
  let usageFold: QueryFold<RuntimeUsageSummary> = { value: driverSession.usage().value, seq: -1 };
  let contextUsageFold: QueryFold<{ readonly tokens: number; readonly contextWindow: number } | null> =
    { value: driverSession.contextUsage().value, seq: -1 };
  let modelFold: QueryFold<string | null> = (() => {
    const raw = driverSession.model().value;
    return { value: raw === null ? null : redactor.redact(raw), seq: -1 };
  })();
  let effortFold: QueryFold<string | null> = { value: driverSession.effort().value, seq: -1 };

  let disposed = false;
  let disposePromise: Promise<void> | null = null;

  const assertAlive = (): void => {
    if (disposed) {
      throw new RuntimeSessionDisposedError(driverSession.id);
    }
  };

  const redactControlOutcome = (outcome: SessionControlOutcome): SessionControlOutcome => {
    if (outcome.reason === undefined) return outcome;
    const reason = redactor.redact(outcome.reason);
    return reason === outcome.reason ? outcome : { ...outcome, reason };
  };

  const redactDeliverOutcome = (outcome: SessionDeliverOutcome): SessionDeliverOutcome => {
    if (outcome.reason === undefined) return outcome;
    const reason = redactor.redact(outcome.reason);
    return reason === outcome.reason ? outcome : { ...outcome, reason };
  };

  const redactCompactionOutcome = (outcome: SessionCompactionOutcome): SessionCompactionOutcome => {
    const reason = outcome.reason !== undefined ? redactor.redact(outcome.reason) : undefined;
    const checkpoint = redactCheckpoint(outcome.checkpoint, redactor);
    if (reason === outcome.reason && checkpoint === outcome.checkpoint) return outcome;
    return {
      ...outcome,
      ...(reason !== undefined ? { reason } : {}),
      ...(checkpoint !== undefined ? { checkpoint } : {})
    };
  };

  const redactInjectionResult = (result: HistoryInjectionResult): HistoryInjectionResult => {
    if (result.reason === undefined) return result;
    const reason = redactor.redact(result.reason);
    return reason === result.reason ? result : { ...result, reason };
  };

  const enforceRetention = (): void => {
    if (retainedBytes === undefined || retainedBytes <= 0) return;
    while (retainedSizeBytes > retainedBytes && elideCursor < retained.length) {
      const target = retained[elideCursor]!;
      elideCursor += 1;
      if (target.kind !== 'tool_call') continue;
      if (target.input === undefined && target.outputText === undefined) continue;
      const before = estimateEventBytes(target);
      const slim: RuntimeSessionEvent = {
        seq: target.seq,
        kind: 'tool_call',
        callId: target.callId,
        toolName: target.toolName,
        status: target.status,
        ...(target.fileChanges ? { fileChanges: target.fileChanges } : {}),
        agentPath: target.agentPath
      };
      retained[elideCursor - 1] = slim;
      retainedSizeBytes -= before - estimateEventBytes(slim);
    }
  };

  const ingestEvent = (rawEvent: RuntimeSessionEvent): void => {
    const seq = nextSeq;
    nextSeq += 1;
    const event = { ...redactEvent(rawEvent, redactor), seq } as RuntimeSessionEvent;

    if (event.kind === 'status') {
      statusFold = { value: event.status, seq };
    } else if (event.kind === 'turn_started') {
      statusFold = { value: 'running', seq };
    } else if (event.kind === 'turn_ended') {
      statusFold = { value: 'idle', seq };
    } else if (event.kind === 'usage') {
      usageFold = { value: event.usage, seq };
      if (event.contextUsage !== undefined) {
        contextUsageFold = { value: event.contextUsage, seq };
      }
    }

    const rawModel = driverSession.model().value;
    const redactedModel = rawModel === null ? null : redactor.redact(rawModel);
    if (redactedModel !== modelFold.value) {
      modelFold = { value: redactedModel, seq };
    }

    const rawEffort = driverSession.effort().value;
    if (rawEffort !== effortFold.value) {
      effortFold = { value: rawEffort, seq };
    }

    retained.push(event);
    if (retainedBytes !== undefined && retainedBytes > 0) {
      retainedSizeBytes += estimateEventBytes(event);
      enforceRetention();
    }

    for (const sub of [...subscribers]) {
      dispatchToSubscriber(sub, event);
    }
  };

  const unsubDriver = driverSession.events(ingestEvent, { afterSeq: -1 });

  const session: {
    -readonly [K in keyof RuntimeSession]: RuntimeSession[K];
  } = {
    get id(): string {
      return driverSession.id;
    },
    runtimeId: driverSession.runtimeId,
    profileDir,
    effectivePermissions,
    capabilities: driverSession.capabilities,

    async prompt(text: string, options?: SessionInputOptions): Promise<SessionControlOutcome> {
      assertAlive();
      return redactControlOutcome(await driverSession.prompt(text, options));
    },

    async queue(text: string, options?: SessionInputOptions): Promise<SessionControlOutcome> {
      assertAlive();
      return redactControlOutcome(await driverSession.queue(text, options));
    },

    async deliver(text: string, options?: SessionDeliverOptions): Promise<SessionDeliverOutcome> {
      assertAlive();
      return redactDeliverOutcome(await driverSession.deliver(text, options));
    },

    async abort(): Promise<SessionControlOutcome> {
      assertAlive();
      return redactControlOutcome(await driverSession.abort());
    },

    dispose(): Promise<void> {
      if (disposePromise !== null) {
        return disposePromise;
      }
      disposed = true;
      disposePromise = (async () => {
        for (const sub of [...subscribers]) {
          flushSubscriber(sub);
          sub.active = false;
          clearSubscriberTimer(sub);
        }
        subscribers.clear();
        unsubDriver();

        let driverErr: unknown;
        let hasDriverErr = false;
        try {
          await driverSession.dispose();
        } catch (err) {
          driverErr = err;
          hasDriverErr = true;
        } finally {
          await onDispose();
        }
        if (hasDriverErr) {
          throw driverErr;
        }
      })();
      return disposePromise;
    },

    events(observer, options) {
      const coalesceOpt = options?.coalesceText;
      const coalesce = coalesceOpt === true || typeof coalesceOpt === 'object';
      const maxHoldMs =
        typeof coalesceOpt === 'object' && coalesceOpt !== null ? coalesceOpt.maxHoldMs : undefined;

      const sub: Subscriber = {
        observer,
        coalesce,
        maxHoldMs,
        active: true,
        held: null,
        timer: null
      };

      const afterSeq = options?.afterSeq;
      if (afterSeq !== undefined) {
        const snapshot = retained.slice();
        for (const event of snapshot) {
          if (!sub.active) break;
          if (event.seq > afterSeq) {
            dispatchToSubscriber(sub, event);
          }
        }
      }

      if (sub.active) {
        subscribers.add(sub);
      }

      return () => {
        sub.active = false;
        clearSubscriberTimer(sub);
        sub.held = null;
        subscribers.delete(sub);
      };
    },

    status(): QueryFold<'idle' | 'running'> {
      return statusFold;
    },

    model(): QueryFold<string | null> {
      const rawModel = driverSession.model().value;
      const redactedModel = rawModel === null ? null : redactor.redact(rawModel);
      if (redactedModel !== modelFold.value) {
        modelFold = { value: redactedModel, seq: nextSeq > 0 ? nextSeq - 1 : -1 };
      }
      return modelFold;
    },

    effort(): QueryFold<string | null> {
      const rawEffort = driverSession.effort().value;
      if (rawEffort !== effortFold.value) {
        effortFold = { value: rawEffort, seq: nextSeq > 0 ? nextSeq - 1 : -1 };
      }
      return effortFold;
    },

    usage(): QueryFold<RuntimeUsageSummary> {
      return usageFold;
    },

    contextUsage(): QueryFold<{ readonly tokens: number; readonly contextWindow: number } | null> {
      return contextUsageFold;
    }
  };

  // Presence-as-Capability: attach optional methods ONLY when supported by underlying driver session.
  if (typeof driverSession.steer === 'function') {
    const steerFn = driverSession.steer;
    session.steer = async (text: string, options?: SessionInputOptions) => {
      assertAlive();
      return redactControlOutcome(await steerFn(text, options));
    };
  }

  if (typeof driverSession.withdraw === 'function') {
    const withdrawFn = driverSession.withdraw;
    session.withdraw = async (inputId: string) => {
      assertAlive();
      return redactControlOutcome(await withdrawFn(inputId));
    };
  }

  if (typeof driverSession.stopTask === 'function') {
    const stopTaskFn = driverSession.stopTask;
    session.stopTask = async (taskId: string) => {
      assertAlive();
      return redactControlOutcome(await stopTaskFn(taskId));
    };
  }

  if (typeof driverSession.compact === 'function') {
    const compactFn = driverSession.compact;
    session.compact = async (options?: {
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    }) => {
      assertAlive();
      return redactCompactionOutcome(await compactFn(options));
    };
  }

  if (typeof driverSession.injectHistory === 'function') {
    const injectHistoryFn = driverSession.injectHistory;
    session.injectHistory = async (items: readonly HistoryInjectionItem[]) => {
      assertAlive();
      return redactInjectionResult(await injectHistoryFn(items));
    };
  }

  if (typeof driverSession.answerQuestion === 'function') {
    const answerQuestionFn = driverSession.answerQuestion;
    session.answerQuestion = async (
      requestId: string,
      answers: Readonly<Record<string, string | readonly string[]>>
    ) => {
      assertAlive();
      await answerQuestionFn(requestId, answers);
    };
  }

  if (typeof driverSession.nativeSessionFile === 'function') {
    const nativeSessionFileFn = driverSession.nativeSessionFile;
    session.nativeSessionFile = async () => nativeSessionFileFn();
  }

  if (typeof driverSession.resources === 'function') {
    const resourcesFn = driverSession.resources;
    session.resources = async () => resourcesFn();
  }

  if (typeof driverSession.askSideQuestion === 'function') {
    const askSideQuestionFn = driverSession.askSideQuestion;
    session.askSideQuestion = async (input) => {
      assertAlive();
      return redactSideQuestionOutcome(await askSideQuestionFn.call(driverSession, input), redactor);
    };
  }

  return session;
}

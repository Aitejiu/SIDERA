import {
  OrchestrationValidationError,
  type ActorControlOutcome,
  type ActorPort,
  type ActorStreamEvent,
  type ActorTurnRequest,
  type ActorTurnResult
} from '../contracts/index.js';

export interface FakeActorHostOptions {
  readonly handlers?: Readonly<
    Record<string, (request: ActorTurnRequest) => ActorTurnResult | Promise<ActorTurnResult>>
  >;
  readonly defaultHandler?: (
    request: ActorTurnRequest
  ) => ActorTurnResult | Promise<ActorTurnResult>;
}

export interface FakeActorHost extends ActorPort {
  readonly requests: readonly ActorTurnRequest[];
  getRequests(): readonly ActorTurnRequest[];
  getLastRequest(sessionKey?: string): ActorTurnRequest | undefined;
  getActiveSessionKeys(): readonly string[];
  getInterruptedSessionKeys(): readonly string[];
  getDisposedSessionKeys(): readonly string[];
  waitForBarrier(barrierId: string, timeoutMs?: number): Promise<void>;
  releaseBarrier(barrierId: string): boolean;
  releaseAllBarriers(): void;
}

interface BarrierState {
  reached: boolean;
  released: boolean;
  promise: Promise<void>;
  resolve: () => void;
  waiters: Array<() => void>;
}

interface ActiveSessionState {
  interrupted: boolean;
  disposed: boolean;
  resolveInterrupt: () => void;
}

export function createFakeActorHost(options: FakeActorHostOptions = {}): FakeActorHost {
  const handlers = options.handlers ?? {};
  const requests: ActorTurnRequest[] = [];
  const activeSessions = new Map<string, ActiveSessionState>();
  const interruptedSessionKeys: string[] = [];
  const disposedSessionKeys: string[] = [];
  const barriers = new Map<string, BarrierState>();
  const releasedBarriers = new Set<string>();
  let disposed = false;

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
    if (state.released) resolveFn();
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

  const emitStream = (request: ActorTurnRequest, event: ActorStreamEvent): void => {
    if (!request.onEvent) return;
    try {
      request.onEvent(event);
    } catch {
      // Stream observers must not break actor execution.
    }
  };

  const resolveHandler = (
    request: ActorTurnRequest
  ): ((request: ActorTurnRequest) => ActorTurnResult | Promise<ActorTurnResult>) | undefined =>
    handlers[request.seatId] ??
    handlers[request.sessionKey] ??
    handlers['*'] ??
    handlers['default'] ??
    options.defaultHandler;

  return {
    get requests(): readonly ActorTurnRequest[] {
      return [...requests];
    },

    getRequests(): readonly ActorTurnRequest[] {
      return [...requests];
    },

    getLastRequest(sessionKey?: string): ActorTurnRequest | undefined {
      if (sessionKey === undefined) return requests.at(-1);
      for (let index = requests.length - 1; index >= 0; index -= 1) {
        const request = requests[index]!;
        if (request.sessionKey === sessionKey) return request;
      }
      return undefined;
    },

    getActiveSessionKeys(): readonly string[] {
      return [...activeSessions.keys()];
    },

    getInterruptedSessionKeys(): readonly string[] {
      return [...interruptedSessionKeys];
    },

    getDisposedSessionKeys(): readonly string[] {
      return [...disposedSessionKeys];
    },

    async runTurn(request: ActorTurnRequest): Promise<ActorTurnResult> {
      if (disposed) {
        throw new Error('FakeActorHost is disposed');
      }
      if (typeof request.sessionKey !== 'string' || request.sessionKey.trim().length === 0) {
        throw new OrchestrationValidationError('sessionKey must be a non-empty string');
      }
      if (typeof request.seatId !== 'string' || request.seatId.trim().length === 0) {
        throw new OrchestrationValidationError('seatId must be a non-empty string');
      }
      if (typeof request.prompt !== 'string') {
        throw new OrchestrationValidationError('prompt must be a string');
      }
      requests.push(request);
      emitStream(request, {
        kind: 'status',
        status: 'running',
        timestamp: new Date().toISOString()
      });

      if (request.signal?.aborted) {
        return { assistantText: '', outcome: 'aborted', sessionKey: request.sessionKey };
      }

      let resolveInterrupt: () => void = () => {};
      const interruptPromise = new Promise<void>((resolve) => {
        resolveInterrupt = resolve;
      });
      const sessionState: ActiveSessionState = {
        interrupted: false,
        disposed: false,
        resolveInterrupt
      };
      const onSignalAbort = (): void => {
        sessionState.interrupted = true;
        sessionState.resolveInterrupt();
      };
      request.signal?.addEventListener('abort', onSignalAbort, { once: true });
      activeSessions.set(request.sessionKey, sessionState);
      const isCancelled = (): boolean =>
        sessionState.interrupted || sessionState.disposed || request.signal?.aborted === true;

      try {
        if (request.barrierId !== undefined) {
          const barrier = markBarrierReached(request.barrierId);
          await Promise.race([barrier.promise, interruptPromise]);
          if (isCancelled()) {
            const aborted: ActorTurnResult = {
              assistantText: '',
              outcome: 'aborted',
              sessionKey: request.sessionKey
            };
            emitStream(request, {
              kind: 'turn_ended',
              status: 'aborted',
              timestamp: new Date().toISOString()
            });
            return aborted;
          }
        }

        const handler = resolveHandler(request);
        let result: ActorTurnResult | null = null;
        if (handler) {
          try {
            const handlerPromise = Promise.resolve().then(() => handler(request));
            const raced = await Promise.race([
              handlerPromise.then((value) => ({ value })),
              interruptPromise.then(() => null)
            ]);
            if (raced === null || isCancelled()) {
              const aborted: ActorTurnResult = {
                assistantText: '',
                outcome: 'aborted',
                sessionKey: request.sessionKey
              };
              emitStream(request, {
                kind: 'turn_ended',
                status: 'aborted',
                timestamp: new Date().toISOString()
              });
              return aborted;
            }
            result = raced.value;
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            const failed: ActorTurnResult = {
              assistantText: '',
              outcome: 'failed',
              errorMessage: message,
              sessionKey: request.sessionKey
            };
            emitStream(request, {
              kind: 'turn_ended',
              status: 'failed',
              errorMessage: message,
              timestamp: new Date().toISOString()
            });
            return failed;
          }
        } else {
          result = {
            assistantText: '',
            outcome: 'completed'
          };
        }

        if (isCancelled()) {
          return { assistantText: '', outcome: 'aborted', sessionKey: request.sessionKey };
        }
        const normalized: ActorTurnResult = {
          ...result,
          outcome: result.outcome ?? 'completed',
          sessionKey: request.sessionKey,
          ...(result.sessionId !== undefined ? { sessionId: result.sessionId } : {})
        };
        if (normalized.assistantText.length > 0) {
          emitStream(request, {
            kind: 'text_delta',
            text: normalized.assistantText,
            timestamp: new Date().toISOString()
          });
        }
        emitStream(request, {
          kind: 'turn_ended',
          status: normalized.outcome ?? 'completed',
          ...(normalized.errorMessage !== undefined
            ? { errorMessage: normalized.errorMessage }
            : {}),
          timestamp: new Date().toISOString()
        });
        return normalized;
      } finally {
        request.signal?.removeEventListener('abort', onSignalAbort);
        if (activeSessions.get(request.sessionKey) === sessionState) {
          activeSessions.delete(request.sessionKey);
        }
      }
    },

    async interrupt(sessionKey: string): Promise<ActorControlOutcome> {
      const active = activeSessions.get(sessionKey);
      if (!active) {
        return { accepted: false, reason: 'no_active_session' };
      }
      active.interrupted = true;
      if (!interruptedSessionKeys.includes(sessionKey)) {
        interruptedSessionKeys.push(sessionKey);
      }
      active.resolveInterrupt();
      return { accepted: true };
    },

    async disposeSession(sessionKey: string): Promise<void> {
      if (!disposedSessionKeys.includes(sessionKey)) {
        disposedSessionKeys.push(sessionKey);
      }
      const active = activeSessions.get(sessionKey);
      if (active) {
        active.disposed = true;
        active.interrupted = true;
        active.resolveInterrupt();
        activeSessions.delete(sessionKey);
      }
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      for (const [sessionKey, active] of activeSessions) {
        active.disposed = true;
        active.interrupted = true;
        active.resolveInterrupt();
        if (!disposedSessionKeys.includes(sessionKey)) disposedSessionKeys.push(sessionKey);
      }
      activeSessions.clear();
    },

    waitForBarrier(barrierId: string, timeoutMs = 5000): Promise<void> {
      const barrier = getOrCreateBarrier(barrierId);
      if (barrier.reached) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for fake actor barrier "${barrierId}"`));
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
        barrier.resolve();
        releasedBarriers.add(barrierId);
      }
    }
  };
}

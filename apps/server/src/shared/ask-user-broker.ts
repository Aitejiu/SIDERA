export interface BrokerAskUserQuestion {
  readonly id?: string;
  readonly question: string;
  readonly options?: readonly string[];
  readonly multiSelect?: boolean;
}

export interface BrokerAskUserRequest {
  readonly requestId: string;
  readonly sessionId: string;
  readonly questions: readonly BrokerAskUserQuestion[];
}

export type AskUserAnswers = Readonly<Record<string, string | readonly string[]>>;

export interface BrokerAskUserResponse {
  readonly answers: AskUserAnswers;
}

export interface PendingAskUserSnapshot {
  readonly requestId: string;
  readonly sessionId: string;
  readonly questions: readonly BrokerAskUserQuestion[];
  readonly createdAt: string;
}

export interface AskUserResolvedEvent {
  readonly requestId: string;
  readonly sessionId: string;
}

export interface AskUserBroker {
  waitForAnswer(request: BrokerAskUserRequest): Promise<BrokerAskUserResponse>;
  resolve(sessionId: string, requestId: string, answers: AskUserAnswers): boolean;
  getPending(sessionId?: string): readonly PendingAskUserSnapshot[];
  getPendingById(sessionId: string, requestId: string): PendingAskUserSnapshot | null;
  onRequest(listener: (request: PendingAskUserSnapshot) => void): () => void;
  onResolved(listener: (event: AskUserResolvedEvent) => void): () => void;
  dispose(): void;
}

interface PendingInternal {
  readonly snapshot: PendingAskUserSnapshot;
  readonly resolve: (response: BrokerAskUserResponse) => void;
  readonly reject: (error: Error) => void;
}

function keyOf(sessionId: string, requestId: string): string {
  return `${sessionId}\u0000${requestId}`;
}

export function createAskUserBroker(): AskUserBroker {
  const pending = new Map<string, PendingInternal>();
  const requestListeners = new Set<(request: PendingAskUserSnapshot) => void>();
  const resolvedListeners = new Set<(event: AskUserResolvedEvent) => void>();
  let disposed = false;

  const notifyRequest = (snapshot: PendingAskUserSnapshot): void => {
    for (const listener of [...requestListeners]) {
      try {
        listener(snapshot);
      } catch {
        // SSE observers must never break the broker.
      }
    }
  };

  const notifyResolved = (event: AskUserResolvedEvent): void => {
    for (const listener of [...resolvedListeners]) {
      try {
        listener(event);
      } catch {
        // SSE observers must never break the broker.
      }
    }
  };

  return {
    waitForAnswer(request: BrokerAskUserRequest): Promise<BrokerAskUserResponse> {
      if (disposed) {
        return Promise.reject(new Error('AskUser broker has been disposed'));
      }
      const snapshot: PendingAskUserSnapshot = {
        requestId: request.requestId,
        sessionId: request.sessionId,
        questions: request.questions.map((question) => ({ ...question })),
        createdAt: new Date().toISOString()
      };
      const key = keyOf(request.sessionId, request.requestId);
      const existing = pending.get(key);
      if (existing) {
        existing.reject(new Error(`AskUser request superseded: ${request.requestId}`));
        pending.delete(key);
      }
      return new Promise<BrokerAskUserResponse>((resolve, reject) => {
        pending.set(key, { snapshot, resolve, reject });
        notifyRequest(snapshot);
      });
    },

    resolve(sessionId: string, requestId: string, answers: AskUserAnswers): boolean {
      const key = keyOf(sessionId, requestId);
      const entry = pending.get(key);
      if (!entry) return false;
      pending.delete(key);
      entry.resolve({ answers });
      notifyResolved({ requestId, sessionId });
      return true;
    },

    getPending(sessionId?: string): readonly PendingAskUserSnapshot[] {
      const values = [...pending.values()].map((entry) => entry.snapshot);
      return sessionId === undefined
        ? values
        : values.filter((entry) => entry.sessionId === sessionId);
    },

    getPendingById(sessionId: string, requestId: string): PendingAskUserSnapshot | null {
      return pending.get(keyOf(sessionId, requestId))?.snapshot ?? null;
    },

    onRequest(listener: (request: PendingAskUserSnapshot) => void): () => void {
      requestListeners.add(listener);
      return () => {
        requestListeners.delete(listener);
      };
    },

    onResolved(listener: (event: AskUserResolvedEvent) => void): () => void {
      resolvedListeners.add(listener);
      return () => {
        resolvedListeners.delete(listener);
      };
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      const entries = [...pending.values()];
      pending.clear();
      for (const entry of entries) {
        entry.reject(new Error('Server is shutting down'));
      }
      requestListeners.clear();
      resolvedListeners.clear();
    }
  };
}

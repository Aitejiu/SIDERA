export type WorkspaceTerminalStatus = 'running' | 'exited';

export interface WorkspaceTerminalSessionSummary {
  readonly terminalId: string;
  readonly chatId: string;
  readonly title: string;
  readonly cwd: string;
  readonly shell: string;
  readonly cols: number;
  readonly rows: number;
  readonly status: WorkspaceTerminalStatus;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly pid: number | null;
  readonly latestSeq: number;
  readonly createdAt: string;
  readonly exitedAt: string | null;
}

export type WorkspaceTerminalStreamEvent =
  | {
      readonly type: 'snapshot';
      readonly terminalId: string;
      readonly seq: number;
      readonly earliestSeq: number;
      readonly data: string;
      readonly status: WorkspaceTerminalStatus;
      readonly cols: number;
      readonly rows: number;
      readonly exitCode: number | null;
      readonly signal: string | null;
    }
  | {
      readonly type: 'resync';
      readonly terminalId: string;
      readonly seq: number;
      readonly earliestSeq: number;
      readonly data: string;
      readonly status: WorkspaceTerminalStatus;
      readonly cols: number;
      readonly rows: number;
      readonly exitCode: number | null;
      readonly signal: string | null;
    }
  | {
      readonly type: 'output';
      readonly terminalId: string;
      readonly seq: number;
      readonly data: string;
    }
  | {
      readonly type: 'exit';
      readonly terminalId: string;
      readonly seq: number;
      readonly exitCode: number | null;
      readonly signal: string | null;
      readonly exitedAt: string;
    };

export interface CreateWorkspaceTerminalRequest {
  readonly cols?: number;
  readonly rows?: number;
  readonly title?: string;
}

export interface WorkspaceTerminalInputRequest {
  readonly data: string;
  readonly repairBracketedPaste?: boolean;
}

export interface WorkspaceTerminalResizeRequest {
  readonly cols: number;
  readonly rows: number;
}

export interface WorkspaceTerminalCloseReceipt {
  readonly closed: true;
  readonly terminalId: string;
}

export class WorkspaceTerminalApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'WorkspaceTerminalApiError';
    this.status = status;
    this.code = code;
  }
}

async function requestJson<T>(
  url: string,
  init: RequestInit = {},
  body?: unknown
): Promise<T> {
  const headers = new Headers(init.headers);
  if (body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  const response = await fetch(url, {
    ...init,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const errRecord =
      typeof payload === 'object' && payload !== null
        ? (payload as { error?: unknown; message?: unknown })
        : {};
    const code =
      typeof errRecord.error === 'string' && errRecord.error.trim() !== ''
        ? errRecord.error
        : `http_${response.status}`;
    const message =
      typeof errRecord.message === 'string' && errRecord.message.trim() !== ''
        ? errRecord.message
        : response.statusText || `Request failed (${response.status})`;
    throw new WorkspaceTerminalApiError(response.status, code, message);
  }

  if (
    typeof payload === 'object' &&
    payload !== null &&
    'data' in payload
  ) {
    return (payload as { data: T }).data;
  }
  throw new WorkspaceTerminalApiError(
    response.status,
    'invalid_response',
    'Unexpected response envelope from workspace terminal API.'
  );
}

export interface WorkspaceTerminalSubscription {
  close(): void;
}

export interface WorkspaceTerminalStreamHandlers {
  readonly onEvent: (event: WorkspaceTerminalStreamEvent) => void;
  readonly onOpen?: () => void;
  readonly onError?: () => void;
}

export const workspaceTerminalApi = {
  async list(
    chatId: string,
    signal?: AbortSignal
  ): Promise<readonly WorkspaceTerminalSessionSummary[]> {
    const result = await requestJson<{ readonly items: readonly WorkspaceTerminalSessionSummary[] }>(
      `/api/chats/${encodeURIComponent(chatId)}/terminals`,
      { signal }
    );
    return Array.isArray(result.items) ? result.items : [];
  },

  create(
    chatId: string,
    input: CreateWorkspaceTerminalRequest = {}
  ): Promise<WorkspaceTerminalSessionSummary> {
    return requestJson<WorkspaceTerminalSessionSummary>(
      `/api/chats/${encodeURIComponent(chatId)}/terminals`,
      { method: 'POST' },
      input
    );
  },

  writeInput(
    terminalId: string,
    input: WorkspaceTerminalInputRequest
  ): Promise<{ readonly accepted: true }> {
    return requestJson<{ readonly accepted: true }>(
      `/api/workspace-terminals/${encodeURIComponent(terminalId)}/input`,
      { method: 'POST' },
      input
    );
  },

  resize(
    terminalId: string,
    input: WorkspaceTerminalResizeRequest
  ): Promise<{ readonly cols: number; readonly rows: number }> {
    return requestJson<{ readonly cols: number; readonly rows: number }>(
      `/api/workspace-terminals/${encodeURIComponent(terminalId)}/resize`,
      { method: 'POST' },
      input
    );
  },

  close(terminalId: string): Promise<WorkspaceTerminalCloseReceipt> {
    return requestJson<WorkspaceTerminalCloseReceipt>(
      `/api/workspace-terminals/${encodeURIComponent(terminalId)}`,
      { method: 'DELETE' }
    );
  },

  eventsUrl(terminalId: string, afterSeq = 0): string {
    const safeSeq = Number.isInteger(afterSeq) && afterSeq >= 0 ? afterSeq : 0;
    return `/api/workspace-terminals/${encodeURIComponent(terminalId)}/events?afterSeq=${safeSeq}`;
  },

  subscribe(
    terminalId: string,
    afterSeq: number,
    handlers: WorkspaceTerminalStreamHandlers
  ): WorkspaceTerminalSubscription {
    if (typeof EventSource === 'undefined') {
      return { close: () => undefined };
    }
    const source = new EventSource(workspaceTerminalApi.eventsUrl(terminalId, afterSeq));
    let closed = false;

    const handleMessage = (event: MessageEvent) => {
      if (closed) return;
      try {
        const parsed = JSON.parse(String(event.data)) as WorkspaceTerminalStreamEvent;
        handlers.onEvent(parsed);
      } catch {
        // Ignore malformed SSE frames.
      }
    };

    const eventTypes: readonly WorkspaceTerminalStreamEvent['type'][] = [
      'snapshot',
      'resync',
      'output',
      'exit'
    ];
    for (const type of eventTypes) {
      source.addEventListener(type, handleMessage as EventListener);
    }
    source.onopen = () => {
      if (!closed) handlers.onOpen?.();
    };
    source.onerror = () => {
      if (!closed) handlers.onError?.();
    };

    return {
      close() {
        if (closed) return;
        closed = true;
        for (const type of eventTypes) {
          source.removeEventListener(type, handleMessage as EventListener);
        }
        source.close();
      }
    };
  }
};

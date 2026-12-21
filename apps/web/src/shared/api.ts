import type { ApiErrorPayload } from './types';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export interface ApiFetchOptions extends RequestInit {}

export async function apiFetch<T>(path: string, init: ApiFetchOptions = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const response = await fetch(path, {
    ...init,
    credentials: 'same-origin',
    headers
  });
  const text = await response.text();
  let payload: unknown = null;
  if (text.length > 0) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = text;
    }
  }
  if (!response.ok) {
    const errorPayload =
      typeof payload === 'object' && payload !== null
        ? (payload as Partial<ApiErrorPayload>)
        : null;
    const code =
      typeof errorPayload?.error === 'string' ? errorPayload.error : 'request_failed';
    const message =
      typeof errorPayload?.message === 'string'
        ? errorPayload.message
        : `请求失败 (${response.status})`;
    throw new ApiError(response.status, code, message);
  }
  return payload as T;
}

export function apiRequest<T>(method: string, path: string, body?: unknown): Promise<T> {
  return apiFetch<T>(path, {
    method,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
}

export interface SseOptions {
  readonly onStatus?: (status: 'open' | 'reconnecting') => void;
  readonly reconnectDelayMs?: number;
}

export interface SseHandle {
  readonly close: () => void;
}

/**
 * Typed EventSource helper with sequence-aware reconnect and deterministic cleanup.
 */
export function openSse<T extends { readonly seq?: number }>(
  path: string,
  onEvent: (event: T) => void,
  options: SseOptions = {}
): SseHandle {
  let closed = false;
  let source: EventSource | null = null;
  let lastSeq: number | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  const reconnectDelayMs = options.reconnectDelayMs ?? 1200;

  const buildUrl = (): string => {
    if (lastSeq === undefined) return path;
    const [base, query = ''] = path.split('?');
    const params = new URLSearchParams(query);
    params.set('afterSeq', String(lastSeq));
    const search = params.toString();
    return search.length > 0 ? `${base ?? path}?${search}` : (base ?? path);
  };

  const connect = (): void => {
    if (closed) return;
    if (typeof EventSource === 'undefined') return;
    try {
      source = new EventSource(buildUrl());
    } catch {
      source = null;
      return;
    }
    source.onopen = () => {
      if (!closed) options.onStatus?.('open');
    };
    source.onmessage = (event: MessageEvent) => {
      if (closed) return;
      try {
        const parsed = JSON.parse(String(event.data)) as T;
        if (typeof parsed.seq === 'number') lastSeq = parsed.seq;
        onEvent(parsed);
      } catch {
        // Ignore malformed SSE frames.
      }
    };
    source.onerror = () => {
      if (closed) return;
      options.onStatus?.('reconnecting');
      const current = source;
      source = null;
      if (current) {
        try {
          current.close();
        } catch {
          // Ignore close errors from failed transports.
        }
      }
      if (retryTimer !== null) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connect();
      }, reconnectDelayMs);
    };
  };

  connect();

  return {
    close(): void {
      if (closed) return;
      closed = true;
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (source) {
        try {
          source.close();
        } catch {
          // Ignore close errors.
        }
        source = null;
      }
    }
  };
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

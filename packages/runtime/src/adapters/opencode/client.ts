import { MAX_TURN_SNAPSHOT_BODY_BYTES } from '../../turn-snapshot.js';
import {
  SseDecoder,
  OpenCodeProtocolError,
  parseActiveSessions,
  parseAgentList,
  parseBackgroundJobs,
  parseConfigEntries,
  parseDefaultModelEnvelope,
  parseEventFrame,
  parseFormList,
  parseIntegrationEnvelope,
  parseInterruptResponse,
  parseInboxList,
  parsePermissionRules,
  parseInboxUserEnvelope,
  parseMcpList,
  parseMessageEnvelope,
  parseMessagesEnvelope,
  parseModelList,
  parseProviderList,
  parseMessagesPageEnvelope,
  parsePermissionEnvelope,
  parsePermissionList,
  parseSessionEnvelope,
  parseSessionList,
  parseSkillList,
  type NativeAgentInfo,
  type NativeConfigEntry,
  type NativeEvent,
  type NativeForm,
  type NativeInboxItem,
  type NativePermissionRule,
  type NativeIntegrationInfo,
  type NativeMcpServer,
  type NativeModelInfo,
  type NativeModelRef,
  type NativeBackgroundJob,
  type NativeProviderInfo,
  type NativePermissionRequest,
  type NativeSessionInfo,
  type NativeSessionMessage,
  type NativeSkillInfo
} from './protocol.js';

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface RequestPolicy {
  assertRequest(method: string, url: URL): void;
}

export interface OpenCodeHttpClientOptions {
  readonly baseUrl: string;
  /** The per-process password printed by `opencode serve`; never logged. */
  readonly password: string;
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
  /** Optional hard allowlist applied before every network call. */
  readonly requestPolicy?: RequestPolicy;
}

export class OpenCodeApiError extends Error {
  readonly status: number;
  readonly tag?: string;
  /** Native `sessionID` from a structured error body, when present. */
  readonly sessionId?: string;
  /** True only when the JSON error body carried a string `message`. */
  readonly messageIsString: boolean;

  constructor(
    status: number,
    tag: string | undefined,
    message: string,
    details: { readonly sessionId?: string; readonly messageIsString?: boolean } = {}
  ) {
    super(`OpenCode HTTP ${status}${tag ? ` (${tag})` : ''}: ${message}`);
    this.name = 'OpenCodeApiError';
    this.status = status;
    this.tag = tag;
    this.sessionId = details.sessionId;
    this.messageIsString = details.messageIsString === true;
  }
}

/** Exact archived 2.2.7 `session.get` 404 shape for one owned Session id. */
export function isExactSessionNotFound(
  error: unknown,
  sessionId: string
): error is OpenCodeApiError {
  return (
    error instanceof OpenCodeApiError &&
    error.status === 404 &&
    error.tag === 'SessionNotFoundError' &&
    error.sessionId === sessionId &&
    error.messageIsString
  );
}

export interface OpenCodeServerInfo {
  readonly version: string;
  readonly pid: number;
  readonly capabilities?: Readonly<Record<string, unknown>>;
}

export interface OpenCodeCreateSessionInput {
  readonly id?: string;
  readonly title?: string;
  readonly directory: string;
  readonly model?: NativeModelRef;
  readonly agent?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

function parseErrorBody(text: string): {
  tag?: string;
  sessionId?: string;
  message: string;
  messageIsString: boolean;
} {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      return {
        ...(typeof record._tag === 'string' ? { tag: record._tag } : {}),
        ...(typeof record.sessionID === 'string' ? { sessionId: record.sessionID } : {}),
        message: typeof record.message === 'string' ? record.message : 'request failed',
        messageIsString: typeof record.message === 'string'
      };
    }
  } catch {
    // fall through to the non-JSON message
  }
  return { message: text.slice(0, 300) || 'request failed', messageIsString: false };
}

function parseServerInfo(value: unknown): OpenCodeServerInfo {
  if (typeof value !== 'object' || value === null) {
    throw new OpenCodeProtocolError('info', 'expected an object');
  }
  const record = value as Record<string, unknown>;
  if (typeof record.version !== 'string' || typeof record.pid !== 'number') {
    throw new OpenCodeProtocolError('info', 'missing version or pid');
  }
  return {
    version: record.version,
    pid: record.pid,
    ...(typeof record.capabilities === 'object' && record.capabilities !== null
      ? { capabilities: record.capabilities as Readonly<Record<string, unknown>> }
      : {})
  };
}

/**
 * Minimal typed client for the OpenCode 2.2.7 HTTP API.
 *
 * Read-only probe helpers and the W04 execution path share this class. The
 * execution methods are only reachable through an owned Session/process in the
 * Runtime module; the probe policy never allows them.
 */
export class OpenCodeHttpClient {
  readonly #baseUrl: URL;
  readonly #authorization: string;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;
  readonly #requestPolicy: RequestPolicy | undefined;

  constructor(options: OpenCodeHttpClientOptions) {
    if (options.password.trim() === '') {
      throw new OpenCodeApiError(0, 'configuration', 'server password is required');
    }
    const baseUrl = new URL(options.baseUrl);
    if (!baseUrl.pathname.endsWith('/')) baseUrl.pathname = `${baseUrl.pathname}/`;
    this.#baseUrl = baseUrl;
    this.#authorization = `Basic ${Buffer.from(`opencode:${options.password}`, 'utf8').toString('base64')}`;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? 15_000;
    this.#requestPolicy = options.requestPolicy;
  }

  #url(path: string, query?: Readonly<Record<string, string | undefined>>): URL {
    const relative = path.startsWith('/') ? path.slice(1) : path;
    const url = new URL(relative, this.#baseUrl);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, value);
    }
    return url;
  }

  async #request(
    method: string,
    url: URL,
    body?: unknown,
    signal?: AbortSignal
  ): Promise<{ status: number; text: string }> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: this.#authorization
    };
    if (body !== undefined) headers['content-type'] = 'application/json';

    this.#requestPolicy?.assertRequest(method, url);
    const response = await this.#fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: signal ?? AbortSignal.timeout(this.#timeoutMs)
    });
    const text = await response.text();
    if (!response.ok) {
      const error = parseErrorBody(text);
      throw new OpenCodeApiError(response.status, error.tag, error.message, {
        sessionId: error.sessionId,
        messageIsString: error.messageIsString
      });
    }
    return { status: response.status, text };
  }

  async #json<T>(method: string, path: string, body?: unknown, query?: Readonly<Record<string, string | undefined>>, signal?: AbortSignal): Promise<T> {
    const { text } = await this.#request(method, this.#url(path, query), body, signal);
    if (text.trim() === '') return undefined as T;
    return JSON.parse(text) as T;
  }

  async info(): Promise<OpenCodeServerInfo> {
    return parseServerInfo(await this.#json('GET', '/api/info'));
  }

  async location(directory?: string): Promise<{ directory: string }> {
    const value = await this.#json<Record<string, unknown>>('GET', '/api/location', undefined, {
      'location[directory]': directory
    });
    if (typeof value.directory !== 'string') {
      throw new OpenCodeProtocolError('location.directory', 'expected a string');
    }
    return { directory: value.directory };
  }

  async listProviders(directory?: string): Promise<readonly NativeProviderInfo[]> {
    return parseProviderList(
      await this.#json('GET', '/api/provider', undefined, {
        'location[directory]': directory
      })
    );
  }

  async listModels(directory?: string): Promise<readonly NativeModelInfo[]> {
    return parseModelList(
      await this.#json('GET', '/api/model', undefined, {
        'location[directory]': directory
      })
    );
  }

  async getDefaultModel(directory?: string): Promise<NativeModelInfo | null> {
    return parseDefaultModelEnvelope(
      await this.#json('GET', '/api/model/default', undefined, {
        'location[directory]': directory
      })
    );
  }

  async getIntegration(integrationId: string, directory?: string): Promise<NativeIntegrationInfo> {
    return parseIntegrationEnvelope(
      await this.#json(
        'GET',
        `/api/integration/${encodeURIComponent(integrationId)}`,
        undefined,
        { 'location[directory]': directory }
      )
    );
  }

  async createSession(input: OpenCodeCreateSessionInput): Promise<NativeSessionInfo> {
    const body = {
      ...(input.id === undefined ? {} : { id: input.id }),
      title: input.title ?? null,
      location: { directory: input.directory },
      ...(input.agent === undefined ? {} : { agent: input.agent }),
      ...(input.model ? { model: input.model } : {}),
      ...(input.metadata === undefined ? {} : { metadata: input.metadata })
    };
    return parseSessionEnvelope(await this.#json('POST', '/api/session', body));
  }

  async getSession(sessionId: string): Promise<NativeSessionInfo> {
    return parseSessionEnvelope(
      await this.#json('GET', `/api/session/${encodeURIComponent(sessionId)}`)
    );
  }

  async listSessions(): Promise<readonly NativeSessionInfo[]> {
    return parseSessionList(await this.#json('GET', '/api/session'));
  }

  /**
   * Foreground Session drains currently owned by this OpenCode process.
   * Absence means inactive; background jobs are a separate inventory.
   */
  async listActiveSessions(): Promise<ReadonlySet<string>> {
    return parseActiveSessions(await this.#json('GET', '/api/session/active'));
  }

  /**
   * Active and unconsumed background jobs, including child and nested
   * subagent Sessions. This is a current-state inventory, not an event replay.
   */
  async listBackgroundJobs(sessionId: string): Promise<readonly NativeBackgroundJob[]> {
    return parseBackgroundJobs(
      await this.#json('GET', '/api/experimental/job', undefined, {
        sessionID: sessionId,
        descendants: 'true'
      })
    );
  }

  async moveSession(sessionId: string, directory: string): Promise<void> {
    await this.#request('POST', this.#url(`/api/session/${encodeURIComponent(sessionId)}/move`), {
      directory
    });
  }

  async listMessages(sessionId: string, order: 'asc' | 'desc' = 'asc'): Promise<readonly NativeSessionMessage[]> {
    return parseMessagesEnvelope(
      await this.#json('GET', `/api/session/${encodeURIComponent(sessionId)}/message`, undefined, { order })
    );
  }

  async switchModel(sessionId: string, model: NativeModelRef): Promise<void> {
    await this.#request('POST', this.#url(`/api/session/${encodeURIComponent(sessionId)}/model`), {
      model
    });
  }

  async switchAgent(sessionId: string, agent: string): Promise<void> {
    await this.#request('POST', this.#url(`/api/session/${encodeURIComponent(sessionId)}/agent`), {
      agent
    });
  }

  async interrupt(
    sessionId: string,
    options: { readonly resume?: boolean } = {}
  ): Promise<{ interrupted: boolean }> {
    return parseInterruptResponse(
      await this.#json(
        'POST',
        `/api/session/${encodeURIComponent(sessionId)}/interrupt`,
        options.resume === undefined ? undefined : { resume: options.resume }
      )
    );
  }

  async listPermissions(sessionId: string): Promise<readonly Readonly<Record<string, unknown>>[]> {
    const response = await this.#json<{ data?: unknown }>(
      'GET',
      `/api/session/${encodeURIComponent(sessionId)}/permission`
    );
    if (!Array.isArray(response.data)) {
      throw new OpenCodeProtocolError('permission.data', 'expected an array');
    }
    return response.data.filter(
      (item): item is Readonly<Record<string, unknown>> =>
        typeof item === 'object' && item !== null && !Array.isArray(item)
    );
  }

  async listAgents(directory?: string): Promise<readonly NativeAgentInfo[]> {
    return parseAgentList(
      await this.#json('GET', '/api/agent', undefined, { 'location[directory]': directory })
    );
  }

  async listSkills(directory?: string): Promise<readonly NativeSkillInfo[]> {
    return parseSkillList(
      await this.#json('GET', '/api/skill', undefined, { 'location[directory]': directory })
    );
  }

  async listMcp(directory?: string): Promise<readonly NativeMcpServer[]> {
    return parseMcpList(
      await this.#json('GET', '/api/mcp', undefined, { 'location[directory]': directory })
    );
  }

  async listConfig(directory?: string): Promise<readonly NativeConfigEntry[]> {
    return parseConfigEntries(
      await this.#json('GET', '/api/config', undefined, { 'location[directory]': directory })
    );
  }

  async reloadLocation(): Promise<void> {
    await this.#request('POST', this.#url('/api/location/reload'));
  }

  async promptSession(
    sessionId: string,
    input: {
      readonly id?: string;
      readonly text: string;
      readonly delivery?: 'queue' | 'steer';
      readonly signal?: AbortSignal;
      readonly resume?: boolean;
    }
  ): Promise<{ readonly id: string; readonly sessionID: string }> {
    return parseInboxUserEnvelope(
      await this.#json(
        'POST',
        `/api/session/${encodeURIComponent(sessionId)}/prompt`,
        {
          ...(input.id === undefined ? {} : { id: input.id }),
          text: input.text,
          ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
          ...(input.resume === undefined ? {} : { resume: input.resume })
        },
        undefined,
        input.signal
      )
    );
  }

  async listMessagesPage(
    sessionId: string,
    options: {
      readonly order?: 'asc' | 'desc';
      readonly limit?: number;
      readonly cursor?: string;
      readonly type?: string;
    } = {}
  ): Promise<{ readonly messages: readonly NativeSessionMessage[]; readonly cursor: { readonly previous?: string | null; readonly next?: string | null } }> {
    return parseMessagesPageEnvelope(
      await this.#json('GET', `/api/session/${encodeURIComponent(sessionId)}/message`, undefined, {
        order: options.cursor === undefined ? options.order : undefined,
        limit: options.limit === undefined ? undefined : String(options.limit),
        cursor: options.cursor,
        type: options.type
      })
    );
  }

  async getSessionMessage(sessionId: string, messageId: string): Promise<NativeSessionMessage> {
    return parseMessageEnvelope(
      await this.#json(
        'GET',
        `/api/session/${encodeURIComponent(sessionId)}/message/${encodeURIComponent(messageId)}`
      )
    );
  }

  /**
   * Read one native turn snapshot. The body is capped before JSON parsing and
   * is never returned through a generic text path.
   */
  async sessionDiff(sessionId: string, fromMessageId: string): Promise<unknown> {
    const url = this.#url(`/api/session/${encodeURIComponent(sessionId)}/diff`, {
      from: fromMessageId
    });
    this.#requestPolicy?.assertRequest('GET', url);
    const response = await this.#fetch(url, {
      headers: {
        accept: 'application/json',
        authorization: this.#authorization
      },
      redirect: 'error',
      signal: AbortSignal.timeout(this.#timeoutMs)
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new OpenCodeApiError(response.status, undefined, 'request failed');
    }
    if (response.body === null) {
      throw new OpenCodeProtocolError('diff', 'response has no body');
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_TURN_SNAPSHOT_BODY_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new OpenCodeProtocolError(
            'diff_body_too_large',
            'diff response exceeds the bounded body limit'
          );
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    if (total === 0) {
      throw new OpenCodeProtocolError('diff', 'empty response body');
    }
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(
        Buffer.concat(chunks, total)
      );
    } catch {
      throw new OpenCodeProtocolError('diff', 'response is not valid UTF-8');
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new OpenCodeProtocolError('diff', 'response is not valid JSON');
    }
  }

  async listInbox(sessionId: string): Promise<readonly NativeInboxItem[]> {
    return parseInboxList(
      await this.#json('GET', `/api/session/${encodeURIComponent(sessionId)}/inbox`)
    );
  }

  async listPermissionRequests(sessionId: string): Promise<readonly NativePermissionRequest[]> {
    return parsePermissionList(
      await this.#json('GET', `/api/session/${encodeURIComponent(sessionId)}/permission`)
    );
  }

  async listForms(sessionId: string): Promise<readonly NativeForm[]> {
    return parseFormList(
      await this.#json('GET', `/api/session/${encodeURIComponent(sessionId)}/form`)
    );
  }

  async getPermission(sessionId: string, requestId: string): Promise<NativePermissionRequest> {
    return parsePermissionEnvelope(
      await this.#json(
        'GET',
        `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}`
      )
    );
  }

  async replyPermission(
    sessionId: string,
    requestId: string,
    decision: 'once' | 'always' | 'reject',
    message?: string
  ): Promise<void> {
    await this.#request(
      'POST',
      this.#url(
        `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`
      ),
      { decision, ...(message === undefined ? {} : { message }) }
    );
  }

  async patchSession(
    sessionId: string,
    patch: {
      readonly title?: string | null;
      readonly metadata?: Readonly<Record<string, unknown>> | null;
      readonly archived?: boolean;
      readonly permissions?: readonly NativePermissionRule[] | null;
    }
  ): Promise<void> {
    await this.#request(
      'PATCH',
      this.#url(`/api/session/${encodeURIComponent(sessionId)}`),
      patch
    );
  }

  async *subscribeEvents(options: {
    readonly types?: readonly string[];
    readonly signal?: AbortSignal;
    readonly onOpen?: () => void;
    readonly onConnected?: () => void;
  } = {}): AsyncGenerator<NativeEvent> {
    const url = this.#url('/api/event');
    for (const type of options.types ?? []) url.searchParams.append('types', type);

    this.#requestPolicy?.assertRequest('GET', url);
    const response = await this.#fetch(url, {
      headers: {
        accept: 'text/event-stream',
        authorization: this.#authorization
      },
      redirect: 'error',
      signal: options.signal
    });
    if (!response.ok) {
      const text = await response.text();
      const error = parseErrorBody(text);
      throw new OpenCodeApiError(response.status, error.tag, error.message, {
        sessionId: error.sessionId,
        messageIsString: error.messageIsString
      });
    }
    if (!response.body) throw new OpenCodeProtocolError('event', 'response has no body');
    options.onOpen?.();

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const sse = new SseDecoder();
    let connected = false;
    const abort = (): void => {
      void reader.cancel().catch(() => undefined);
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const frame of sse.push(decoder.decode(value, { stream: true }))) {
          try {
            const event = parseEventFrame(frame);
            if (!connected && event.type === 'server.connected') {
              connected = true;
              options.onConnected?.();
            }
            yield event;
          } catch (error) {
            if (error instanceof OpenCodeProtocolError) continue;
            throw error;
          }
        }
      }
    } finally {
      options.signal?.removeEventListener('abort', abort);
      await reader.cancel().catch(() => undefined);
    }
  }
}

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import type {
  ModelSelection,
  RuntimeAuthorizer,
  RuntimeModelInspection,
  RuntimeNativeSession,
  RuntimeNativeSessionService,
  RuntimePreparation,
  RuntimePreparationRequest,
  RuntimePreparationResources,
  RuntimeSessionMoveVerification,
  RuntimeSessionPermissionPolicy,
  RuntimeSessionPermissionReceipt,
  RuntimeSessionPermissionUpdate
} from './contracts.js';
import { RuntimeModuleError } from './errors.js';
import type {
  NativeExecutionPort,
  NativeExecutionPortProvider,
  NativeRecoveryPort
} from './execution-port.js';
import type {
  NativeEvent,
  NativeInboxItem,
  NativeMessagesPage,
  NativePermissionRequest,
  NativeSessionInfo,
  NativeSessionMessage
} from './adapters/opencode/protocol.js';
import {
  CodexAppServerClient,
  CodexRpcError,
  codexEnvironment,
  defaultCodexHome,
  inspectCodexNative,
  type CodexCatalogModel
} from './adapters/codex/client.js';
import type { RuntimeProcessSpawner } from './process.js';
import { RuntimeStore, type RuntimePreparationRow, type RuntimeSessionRow } from './store.js';
import { accessibleWorkspace, agentIdFor, hash } from './native-service.js';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function assertUuid(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `'${field}' must be a UUID.`,
      'invalid_runtime_id'
    );
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function threadRecord(result: unknown): Record<string, unknown> | undefined {
  const body = record(result);
  return record(body?.thread);
}

function turnOf(result: unknown): Record<string, unknown> | undefined {
  const body = record(result);
  return record(body?.turn);
}

function exactEffort(preparation: RuntimePreparationRow): string {
  const value = optionalString(preparation.model.variant);
  if (value === undefined) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'Codex preparation requires an explicit per-model reasoning effort.',
      'missing_reasoning_effort'
    );
  }
  return value;
}

function codexErrorStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' ? status : undefined;
}

class CodexThreadNotFound extends Error {
  readonly status = 404;
}

class CodexMessageNotFound extends Error {
  readonly status = 404;
}

async function threadNotFoundOr(
  client: CodexAppServerClient,
  threadId: string
): Promise<Record<string, unknown>> {
  let result: unknown;
  try {
    result = await client.request('thread/read', { threadId, includeTurns: false });
  } catch (error) {
    if (error instanceof Error && /not found|not loaded|no rollout|unknown thread|no such thread/i.test(error.message)) {
      throw new CodexThreadNotFound(`Codex thread '${threadId}' was not found.`);
    }
    throw error;
  }
  const thread = threadRecord(result);
  if (thread === undefined || optionalString(thread.id) !== threadId) {
    throw new CodexThreadNotFound(`Codex thread '${threadId}' was not found.`);
  }
  return thread;
}

function turnStatus(thread: Record<string, unknown>): string | undefined {
  if (!Array.isArray(thread.turns) || thread.turns.length === 0) return undefined;
  const last = record(thread.turns[thread.turns.length - 1]);
  return optionalString(last?.status);
}

interface CodexSessionMetadata {
  readonly scopeId: string;
  readonly preparationId: string;
  readonly snapshotHash: string;
  readonly agentId: string;
  readonly title: string;
  readonly workspaceDirectory: string;
}

function sessionInfo(
  metadata: CodexSessionMetadata,
  thread: Record<string, unknown>
): NativeSessionInfo {
  const directory = optionalString(thread.cwd) ?? metadata.workspaceDirectory;
  const model = optionalString(thread.model);
  const providerId = optionalString(thread.modelProvider);
  const effort = optionalString(thread.reasoningEffort);
  const createdAt = optionalNumber(thread.createdAt);
  const updatedAt = optionalNumber(thread.updatedAt);
  const status = turnStatus(thread);
  return {
    id: optionalString(thread.id) ?? '',
    projectID: 'codex',
    title: metadata.title,
    agent: metadata.agentId,
    ...(model === undefined || providerId === undefined
      ? {}
      : {
          model: {
            providerID: providerId,
            id: model,
            ...(effort === undefined ? {} : { variant: effort })
          }
        }),
    location: { directory },
    ...(status === 'failed'
      ? { outcome: 'failed' as const }
      : status === 'interrupted'
        ? { outcome: 'interrupted' as const }
        : status === 'completed'
          ? { outcome: 'succeeded' as const }
          : {}),
    metadata: {
      owner: 'workbench',
      scopeId: metadata.scopeId,
      preparationId: metadata.preparationId,
      snapshotHash: metadata.snapshotHash
    },
    permissions: null,
    time: {
      created: (createdAt ?? Math.floor(Date.now() / 1000)) * 1000,
      updated: (updatedAt ?? Math.floor(Date.now() / 1000)) * 1000,
      idle: (updatedAt ?? Math.floor(Date.now() / 1000)) * 1000
    }
  };
}

function messagesFromTurns(
  turns: readonly unknown[],
  providerID: string,
  modelId: string,
  effort: string | undefined,
  updatedAt: number | undefined
): NativeSessionMessage[] {
  const messages: NativeSessionMessage[] = [];
  const completedAt = updatedAt;
  for (const rawTurn of turns) {
    const turn = record(rawTurn);
    if (turn === undefined || !Array.isArray(turn.items)) continue;
    const at = optionalNumber(turn.completedAt) ?? completedAt;
    const failed = turn.status === 'failed' || turn.status === 'interrupted';
    const error = record(turn.error);
    for (const rawItem of turn.items) {
      const item = record(rawItem);
      if (item === undefined) continue;
      const id = optionalString(item.id);
      if (id === undefined) continue;
      if (item.type === 'userMessage') {
        const content = Array.isArray(item.content) ? item.content : [];
        const text = content
          .map((entry) => record(entry)?.text)
          .filter((entry): entry is string => typeof entry === 'string')
          .join('');
        messages.push({
          id: optionalString(item.clientId) ?? id,
          type: 'user',
          ...(text === '' ? {} : { text }),
          ...(at === undefined ? {} : { time: { created: at * 1000 } })
        });
        continue;
      }
      if (item.type === 'agentMessage') {
        const text = optionalString(item.text) ?? '';
        messages.push({
          id,
          type: 'assistant',
          text,
          content: [{ type: 'text', text }],
          model: {
            providerID,
            id: modelId,
            ...(effort === undefined ? {} : { variant: effort })
          },
          modelSource: 'configured',
          finish: failed ? 'error' : 'stop',
          ...(error === undefined ? {} : { error: optionalString(error.message) }),
          ...(at === undefined ? {} : { time: { completed: at * 1000 } })
        });
      }
    }
  }
  return messages;
}

interface CodexExecutionPortOptions {
  readonly store: RuntimeStore;
  readonly row: RuntimeSessionRow;
  readonly preparation: RuntimePreparationRow;
  readonly executablePath: string;
  readonly codexHome: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly instructions?: string;
  readonly spawner?: RuntimeProcessSpawner;
  readonly now: () => string;
}

class CodexExecutionPort implements NativeExecutionPort {
  readonly nativeSessionId: string;
  readonly runtimeId: string;
  readonly scopeId: string;
  readonly #options: CodexExecutionPortOptions;
  #client: CodexAppServerClient | undefined;
  #startedSeq: number | undefined;
  #turnId: string | undefined;
  #turnFailed: string | undefined;
  #queue: NativeEvent[] = [];
  #waiters: Array<(value: IteratorResult<NativeEvent>) => void> = [];
  #closed = false;
  #assistantText = new Map<string, string>();
  #assistantMessages = new Map<string, NativeSessionMessage>();
  #metadata: CodexSessionMetadata;

  constructor(options: CodexExecutionPortOptions) {
    this.#options = options;
    this.nativeSessionId = options.row.nativeSessionId;
    this.runtimeId = options.row.runtimeId;
    this.scopeId = options.row.scopeId;
    this.#metadata = {
      scopeId: options.row.scopeId,
      preparationId: options.row.preparationId,
      snapshotHash: options.row.snapshotHash,
      agentId: options.row.agentId,
      title: options.row.title,
      workspaceDirectory: options.row.directory
    };
  }

  async readSession(): Promise<NativeSessionInfo> {
    return this.#withThread((thread) => sessionInfo(this.#metadata, thread));
  }

  async listMessages(order: 'asc' | 'desc' = 'asc'): Promise<readonly NativeSessionMessage[]> {
    const messages = await this.#readHistory();
    return order === 'asc' ? messages : [...messages].reverse();
  }

  async listMessagesPage(options?: {
    readonly order?: 'asc' | 'desc';
    readonly limit?: number;
    readonly cursor?: string;
  }): Promise<NativeMessagesPage> {
    const messages = await this.listMessages(options?.order ?? 'asc');
    const limited = options?.limit === undefined ? messages : messages.slice(0, options.limit);
    return { messages: limited, cursor: {} };
  }

  async getMessage(messageId: string): Promise<NativeSessionMessage> {
    const cached = this.#assistantMessages.get(messageId);
    if (cached !== undefined) return cached;
    const messages = await this.#readHistory();
    const found = messages.find((message) => message.id === messageId);
    if (found === undefined) throw new CodexMessageNotFound(`Codex message '${messageId}' was not found.`);
    return found;
  }

  async prompt(input: {
    readonly messageId: string;
    readonly text: string;
    readonly delivery?: 'queue' | 'steer';
    readonly signal?: AbortSignal;
    readonly resume?: boolean;
  }): Promise<{ readonly id: string; readonly sessionID: string }> {
    const client = this.#requireClient();
    const preparation = this.#options.preparation;
    const effort = exactEffort(preparation);
    const result = await client.request('turn/start', {
      threadId: this.nativeSessionId,
      input: [{ type: 'text', text: input.text }],
      clientUserMessageId: input.messageId,
      cwd: preparation.workspaceDirectory,
      model: preparation.model.modelId,
      modelProvider: preparation.model.providerId,
      effort,
      approvalPolicy: 'never',
    });
    const turn = turnOf(result);
    const turnId = optionalString(turn?.id);
    if (turnId !== undefined) this.#turnId = turnId;
    this.#ensureStarted();
    return { id: input.messageId, sessionID: this.nativeSessionId };
  }

  async listInbox(): Promise<readonly NativeInboxItem[]> {
    return [];
  }

  async listPermissionRequests(): Promise<readonly NativePermissionRequest[]> {
    return [];
  }

  async replyPermission(): Promise<void> {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'Codex approvals are not implemented in this build.',
      'codex_approvals_unsupported'
    );
  }

  async *subscribe(options?: {
    readonly signal?: AbortSignal;
    readonly onOpen?: () => void;
    readonly onConnected?: () => void;
  }): AsyncGenerator<NativeEvent> {
    const client = new CodexAppServerClient({
      executablePath: this.#options.executablePath,
      cwd: this.#options.row.directory,
      env: { ...this.#options.environment },
      ...(this.#options.spawner === undefined ? {} : { spawner: this.#options.spawner }),
      onNotification: (method, params) => this.#onNotification(method, params)
    });
    this.#client = client;
    const abort = (): void => {
      this.#close();
    };
    options?.signal?.addEventListener('abort', abort, { once: true });
    try {
      await client.start();
      options?.onOpen?.();
      const preparation = this.#options.preparation;
      const effort = exactEffort(preparation);
      const resumed = await client.request('thread/resume', {
        threadId: this.nativeSessionId,
        cwd: preparation.workspaceDirectory,
        model: preparation.model.modelId,
        modelProvider: preparation.model.providerId,
        ...(this.#options.instructions === undefined
          ? {}
          : { developerInstructions: this.#options.instructions }),
        config: { model_reasoning_effort: effort },
        excludeTurns: true,
        approvalPolicy: 'never',
        sandbox: 'read-only'
      });
      const thread = threadRecord(resumed);
      if (
        thread === undefined ||
        optionalString(thread.id) !== this.nativeSessionId ||
        optionalString(thread.cwd) !== preparation.workspaceDirectory ||
        optionalString(thread.model) !== preparation.model.modelId ||
        optionalString(thread.modelProvider) !== preparation.model.providerId ||
        optionalString(thread.reasoningEffort) !== effort
      ) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The Codex thread did not read back the recorded owner, directory, model and effort.',
          'codex_thread_rebind_mismatch'
        );
      }
      options?.onConnected?.();
      while (true) {
        const next = await this.#next(options?.signal);
        if (next.done) return;
        yield next.value;
      }
    } finally {
      options?.signal?.removeEventListener('abort', abort);
      await this.#close();
    }
  }

  async interrupt(): Promise<{ readonly interrupted: boolean }> {
    const client = this.#client;
    if (client === undefined || this.#turnId === undefined) return { interrupted: false };
    try {
      await client.request('turn/interrupt', {
        threadId: this.nativeSessionId,
        turnId: this.#turnId
      });
      return { interrupted: true };
    } catch {
      return { interrupted: false };
    }
  }

  async rebind(input: {
    readonly model: ModelSelection;
    readonly agentId: string;
    readonly preparationId: string;
    readonly snapshotHash: string;
    readonly directory: string;
  }): Promise<void> {
    const effort = optionalString(input.model.variant);
    if (effort === undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Codex rebind requires an explicit reasoning effort.',
        'missing_reasoning_effort'
      );
    }
    await this.#withClient(async (client) => {
      const resumed = await client.request('thread/resume', {
        threadId: this.nativeSessionId,
        cwd: input.directory,
        model: input.model.modelId,
        modelProvider: input.model.providerId,
        ...(this.#options.instructions === undefined
          ? {}
          : { developerInstructions: this.#options.instructions }),
        config: { model_reasoning_effort: effort },
        excludeTurns: true,
        approvalPolicy: 'never',
        sandbox: 'read-only'
      });
      const thread = threadRecord(resumed);
      if (
        thread === undefined ||
        optionalString(thread.id) !== this.nativeSessionId ||
        optionalString(thread.cwd) !== input.directory ||
        optionalString(thread.model) !== input.model.modelId ||
        optionalString(thread.modelProvider) !== input.model.providerId ||
        optionalString(thread.reasoningEffort) !== effort
      ) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The Codex thread did not read back the updated route.',
          'codex_thread_rebind_mismatch'
        );
      }
      this.#metadata = {
        scopeId: this.#metadata.scopeId,
        preparationId: input.preparationId,
        snapshotHash: input.snapshotHash,
        agentId: input.agentId,
        title: this.#metadata.title,
        workspaceDirectory: input.directory
      };
    });
  }


  #ensureStarted(): void {
    if (this.#startedSeq !== undefined) return;
    const previous = this.#options.store.latestDurableEventForSession(this.nativeSessionId);
    const seq = (previous?.seq ?? 0) + 1;
    this.#startedSeq = seq;
    this.#push({
      type: 'session.execution.started',
      created: Date.now(),
      data: { sessionID: this.nativeSessionId, ...(this.#turnId === undefined ? {} : { turnId: this.#turnId }) },
      durable: { aggregateID: this.nativeSessionId, seq }
    });
  }

  #onNotification(method: string, params: Readonly<Record<string, unknown>>): void {
    if (optionalString(params.threadId) !== this.nativeSessionId) return;
    if (method === 'turn/started') {
      const turn = record(params.turn);
      if (optionalString(turn?.id) !== undefined) this.#turnId = optionalString(turn?.id);
      this.#ensureStarted();
      return;
    }
    if (method === 'item/agentMessage/delta') {
      this.#ensureStarted();
      const itemId = optionalString(params.itemId);
      const delta = typeof params.delta === 'string' ? params.delta : '';
      if (itemId === undefined || delta === '') return;
      this.#assistantText.set(itemId, `${this.#assistantText.get(itemId) ?? ''}${delta}`);
      this.#assistantMessages.set(itemId, this.#message(itemId));
      this.#push({
        type: 'session.text.delta',
        created: Date.now(),
        data: {
          sessionID: this.nativeSessionId,
          assistantMessageID: itemId,
          delta,
          ordinal: 0
        }
      });
      return;
    }
    if (method === 'item/started') {
      const item = record(params.item);
      if (item?.type === 'agentMessage') {
        const id = optionalString(item.id);
        if (id === undefined) return;
        this.#ensureStarted();
        this.#assistantMessages.set(id, this.#message(id));
        this.#push({
          type: 'session.text.started',
          created: Date.now(),
          data: { sessionID: this.nativeSessionId, assistantMessageID: id, ordinal: 0 }
        });
      }
      return;
    }
    if (method === 'item/completed') {
      const item = record(params.item);
      if (item?.type !== 'agentMessage') return;
      const id = optionalString(item.id);
      if (id === undefined) return;
      const text = optionalString(item.text) ?? this.#assistantText.get(id) ?? '';
      this.#assistantText.set(id, text);
      this.#assistantMessages.set(id, this.#message(id, true));
      this.#push({
        type: 'session.text.ended',
        created: Date.now(),
        data: { sessionID: this.nativeSessionId, assistantMessageID: id, ordinal: 0 }
      });
      return;
    }
    if (method === 'turn/completed') {
      this.#ensureStarted();
      const turn = record(params.turn);
      const status = optionalString(turn?.status);
      const error = record(turn?.error);
      if (status === 'failed') this.#turnFailed = optionalString(error?.message) ?? 'Codex turn failed.';
      const seq = this.#startedSeq === undefined ? undefined : this.#startedSeq + 1;
      const type =
        status === 'failed'
          ? 'session.execution.failed'
          : status === 'interrupted'
            ? 'session.execution.interrupted'
            : 'session.execution.succeeded';
      this.#push({
        type,
        created: Date.now(),
        ...(seq === undefined
          ? {}
          : { durable: { aggregateID: this.nativeSessionId, seq } }),
        data: {
          sessionID: this.nativeSessionId,
          ...(status === 'failed' && this.#turnFailed !== undefined
            ? { error: this.#turnFailed }
            : {}),
          ...(status === 'interrupted' ? { reason: 'user' } : {})
        }
      });
      this.#closed = true;
      this.#wake();
      return;
    }
    if (method === 'error') {
      const error = record(params.error);
      if (params.willRetry === false && error !== undefined) {
        this.#turnFailed = optionalString(error.message) ?? 'Codex turn failed.';
      }
    }
  }

  #message(itemId: string, completed = false): NativeSessionMessage {
    const preparation = this.#options.preparation;
    const effort = exactEffort(preparation);
    return {
      id: itemId,
      type: 'assistant',
      text: this.#assistantText.get(itemId) ?? '',
      content: [{ type: 'text', text: this.#assistantText.get(itemId) ?? '' }],
      model: {
        providerID: preparation.model.providerId,
        id: preparation.model.modelId,
        variant: effort
      },
      modelSource: 'configured',
      ...(completed ? { finish: 'stop', time: { completed: Date.now() } } : {})
    };
  }

  #push(event: NativeEvent): void {
    this.#queue.push(event);
    this.#wake();
  }

  #wake(): void {
    const waiter = this.#waiters.shift();
    if (waiter === undefined) return;
    if (this.#queue.length > 0) {
      waiter({ done: false, value: this.#queue.shift()! });
    } else if (this.#closed) {
      waiter({ done: true, value: undefined });
    } else {
      this.#waiters.unshift(waiter);
    }
  }

  #next(
    signal?: AbortSignal
  ): Promise<IteratorResult<NativeEvent>> {
    if (signal?.aborted === true) return Promise.resolve({ done: true, value: undefined });
    if (this.#queue.length > 0) return Promise.resolve({ done: false, value: this.#queue.shift()! });
    if (this.#closed) return Promise.resolve({ done: true, value: undefined });
    return new Promise((resolve) => {
      this.#waiters.push(resolve);
    });
  }

  async #withThread(fn: (thread: Record<string, unknown>) => NativeSessionInfo): Promise<NativeSessionInfo> {
    return this.#withClient(async (client) => {
      const thread = await threadNotFoundOr(client, this.nativeSessionId);
      return fn(thread);
    });
  }

  async #withClient<T>(fn: (client: CodexAppServerClient) => Promise<T>): Promise<T> {
    const client = new CodexAppServerClient({
      executablePath: this.#options.executablePath,
      cwd: this.#options.row.directory,
      env: { ...this.#options.environment },
      ...(this.#options.spawner === undefined ? {} : { spawner: this.#options.spawner })
    });
    try {
      await client.start();
      return await fn(client);
    } finally {
      await client.close();
    }
  }

  async #readHistory(): Promise<NativeSessionMessage[]> {
    return this.#withClient(async (client) => {
      const read = threadRecord(
        await client.request('thread/read', {
          threadId: this.nativeSessionId,
          includeTurns: false
        })
      );
      if (read === undefined) {
        throw new CodexThreadNotFound(`Codex thread '${this.nativeSessionId}' was not found.`);
      }
      const providerID =
        optionalString(read.modelProvider) ?? this.#options.preparation.model.providerId;
      const modelId = optionalString(read.model) ?? this.#options.preparation.model.modelId;
      const effort = optionalString(read.reasoningEffort);
      const updatedAt = optionalNumber(read.updatedAt);
      // Prefer the paginated turn view over deprecated full-history hydration.
      // Bound this to the most recent 200 turns; an older execution can remain
      // explicitly unverified instead of loading an unbounded rollout.
      try {
        const turns: Record<string, unknown>[] = [];
        const seen = new Set<string>();
        let cursor: string | undefined;
        for (let page = 0; page < 4; page += 1) {
          const result = record(
            await client.request('thread/turns/list', {
              threadId: this.nativeSessionId,
              limit: 50,
              sortDirection: 'desc',
              itemsView: 'full',
              ...(cursor === undefined ? {} : { cursor })
            })
          );
          if (result === undefined || !Array.isArray(result.data)) {
            throw new CodexRpcError('Codex thread/turns/list returned an unexpected payload.');
          }
          turns.push(...result.data.map((item) => record(item)).filter((item): item is Record<string, unknown> => item !== undefined));
          const next = optionalString(result.nextCursor);
          if (next === undefined) break;
          if (seen.has(next)) break;
          seen.add(next);
          cursor = next;
        }
        return messagesFromTurns(turns.reverse(), providerID, modelId, effort, updatedAt);
      } catch (error) {
        if (error instanceof CodexThreadNotFound) throw error;
        // Older app-server builds may not expose the paginated turn view. Keep
        // a bounded fallback rather than failing an otherwise usable turn.
        const result = await client.request('thread/read', {
          threadId: this.nativeSessionId,
          includeTurns: true
        });
        const thread = threadRecord(result);
        if (thread === undefined) {
          throw new CodexThreadNotFound(`Codex thread '${this.nativeSessionId}' was not found.`);
        }
        const turns = (Array.isArray(thread.turns) ? thread.turns : []).slice(-200);
        return messagesFromTurns(
          turns,
          optionalString(thread.modelProvider) ?? providerID,
          optionalString(thread.model) ?? modelId,
          optionalString(thread.reasoningEffort) ?? effort,
          optionalNumber(thread.updatedAt) ?? updatedAt
        );
      }
    });
  }

  async #close(): Promise<void> {
    this.#closed = true;
    this.#wake();
    const client = this.#client;
    this.#client = undefined;
    if (client !== undefined) await client.close();
  }

  #requireClient(): CodexAppServerClient {
    if (this.#client === undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The Codex app-server is not connected for this turn.',
        'codex_stream_not_connected'
      );
    }
    return this.#client;
  }
}

export interface CodexNativeServiceOptions {
  readonly store: RuntimeStore;
  readonly runtimeId: string;
  readonly dataRoot: string;
  readonly codexHomeDirectory?: string;
  readonly codexEnvironment?: Readonly<Record<string, string>>;
  readonly processSpawner?: RuntimeProcessSpawner;
  readonly authorizer: RuntimeAuthorizer;
  readonly now?: () => string;
  readonly idFactory?: () => string;
}

/**
 * Native-current Codex execution over the owned app-server. A Chat owns one
 * Codex thread; each turn uses a fresh owned app-server process and resumes
 * that thread. No default daemon, peer discovery or shared process is used.
 */
export class CodexNativeService implements RuntimeNativeSessionService, NativeExecutionPortProvider {
  readonly #options: CodexNativeServiceOptions;
  readonly #now: () => string;
  readonly #idFactory: () => string;

  constructor(options: CodexNativeServiceOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#idFactory = options.idFactory ?? randomUUID;
  }

  async prepare(request: RuntimePreparationRequest): Promise<RuntimePreparation> {
    assertUuid(request.runtimeId, 'runtimeId');
    assertUuid(request.scopeId, 'scopeId');
    if (request.runtimeId !== this.#options.runtimeId) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The preparation request selected a different runtime installation.',
        'runtime_id_mismatch'
      );
    }
    if (request.settings.scopeId !== undefined && request.settings.scopeId !== request.scopeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The resolved settings scope does not match the preparation scope.',
        'scope_mismatch'
      );
    }
    const model = request.settings.model;
    if (model === undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'An explicit model is required before Codex preparation.',
        'missing_model'
      );
    }
    const authSource = request.settings.authSource === 'native_current'
      ? 'native_current'
      : 'workbench_credential';
    if (authSource !== 'native_current') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Codex native execution requires the native-current auth source.',
        'codex_workbench_credential_unsupported'
      );
    }
    if ((request.settings.credentialIds ?? []).length > 0) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Codex native preparation cannot be combined with a Workbench credential.',
        'auth_source_conflict'
      );
    }
    if (request.settings.skills.length > 0 || request.settings.mcp.length > 0) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Codex resource delivery is not implemented in this build.',
        'codex_resources_unsupported'
      );
    }
    const effort = request.settings.thinking?.variant ?? model.variant;
    if (effort === undefined || effort.trim() === '') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Codex preparation requires an explicit per-model reasoning effort.',
        'missing_reasoning_effort'
      );
    }
    const workspaceDirectory = accessibleWorkspace(request.workspaceDirectory);
    this.#options.authorizer.authorize('prepare', {
      actor: 'local-owner',
      scopeId: request.scopeId,
      runtimeId: request.runtimeId,
      workspaceDirectory,
      roleRevision: request.settings.roleRevision,
      resourceRefs: []
    });
    const installation = this.#options.store.getInstallation(request.runtimeId);
    if (!installation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The runtime installation is not registered.',
        'runtime_not_registered'
      );
    }
    const codexHome = this.#codexHome();
    await assertCodexStore(codexHome);
    await fs.mkdir(this.#options.dataRoot, { recursive: true, mode: 0o700 });
    const observation = await inspectCodexNative({
      executablePath: installation.executablePath,
      cwd: this.#options.dataRoot,
      env: this.#environment(codexHome),
      ...(this.#options.processSpawner === undefined
        ? {}
        : { spawner: this.#options.processSpawner })
    });
    if (observation.catalog.models.length === 0) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The selected Codex installation did not report a usable model catalog.',
        'codex_catalog_unavailable'
      );
    }
    const selected = observation.catalog.models.find(
      (entry) => entry.modelId === model.modelId
    );
    if (
      selected === undefined ||
      observation.catalog.providerId !== model.providerId
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The selected model is not present in this Codex installation catalog.',
        'codex_model_unavailable'
      );
    }
    if (selected.efforts === undefined || !selected.efforts.includes(effort)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The selected reasoning effort is not supported by this Codex model.',
        'codex_reasoning_effort_unsupported'
      );
    }
    if (observation.catalog.authMode === 'environment_variable') {
      if (
        observation.catalog.envKey === undefined ||
        observation.catalog.envKeyPresent !== true
      ) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The selected Codex provider requires an environment variable that is unavailable to the owned app-server.',
          'codex_provider_env_unavailable'
        );
      }
    } else if (observation.catalog.authMode === 'openai') {
      if (observation.account.status !== 'present') {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The selected Codex installation does not expose a usable native account.',
          'codex_account_unavailable'
        );
      }
    } else if (observation.catalog.authMode !== 'none') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The selected Codex provider authentication could not be verified.',
        'codex_provider_auth_unconfirmed'
      );
    }
    const preparationId = this.#idFactory();
    const agentId = agentIdFor(request.scopeId);
    const snapshotHash = hash({
      runtimeId: request.runtimeId,
      runtimeVersion: installation.version,
      scopeId: request.scopeId,
      settings: request.settings,
      authSource,
      model: { ...model, variant: effort },
      codexHome,
      agentId
    });
    const configPath = path.join(this.#options.dataRoot, 'codex-preparations', preparationId);
    await fs.mkdir(configPath, { recursive: true, mode: 0o700 });
    const instructionText = request.settings.instructions.join('\n').trim();
    if (instructionText !== '') {
      await fs.writeFile(path.join(configPath, 'instructions.txt'), instructionText, {
        mode: 0o600
      });
    }
    if (
      observation.catalog.authMode === 'environment_variable' &&
      observation.catalog.envKey !== undefined
    ) {
      await fs.writeFile(path.join(configPath, 'provider-env-key.txt'), observation.catalog.envKey, {
        mode: 0o600
      });
    }
    const row: RuntimePreparationRow = {
      preparationId,
      authSource,
      runtimeId: request.runtimeId,
      scopeId: request.scopeId,
      snapshotHash,
      processId: `codex:${preparationId}`,
      agentId,
      model: { ...model, variant: effort },
      workspaceDirectory,
      configPath,
      createdAt: this.#now()
    };
    this.#options.store.addPreparation(row);
    return {
      preparationId,
      authSource,
      runtimeId: request.runtimeId,
      scopeId: request.scopeId,
      snapshotHash,
      model: row.model,
      agentId,
      workspaceDirectory,
      status: 'ready'
    };
  }

  async createSession(input: {
    readonly preparationId: string;
    readonly title?: string;
  }): Promise<RuntimeNativeSession> {
    const preparation = this.#preparation(input.preparationId);
    const effort = exactEffort(preparation);
    const instructions = await this.#readInstructions(preparation);
    const title = input.title?.trim() || `workbench-${preparation.scopeId.slice(0, 8)}`;
    const threadId = await this.#withClient(preparation, async (client) => {
      const result = await client.request('thread/start', {
        cwd: preparation.workspaceDirectory,
        model: preparation.model.modelId,
        modelProvider: preparation.model.providerId,
        config: { model_reasoning_effort: effort },
        ...(instructions === undefined ? {} : { developerInstructions: instructions }),
        approvalPolicy: 'never',
        sandbox: 'read-only',
        ephemeral: false,
        serviceName: 'workbench'
      });
      const thread = threadRecord(result);
      const id = optionalString(thread?.id);
      if (
        id === undefined ||
        optionalString(thread?.cwd) !== preparation.workspaceDirectory ||
        optionalString(thread?.model) !== preparation.model.modelId ||
        optionalString(thread?.modelProvider) !== preparation.model.providerId ||
        optionalString(thread?.reasoningEffort) !== effort
      ) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The Codex thread did not report the requested directory, model and effort.',
          'codex_thread_unverified'
        );
      }
      await client.request('thread/name/set', { threadId: id, name: title }).catch(() => undefined);
      return id;
    });
    const createdAt = this.#now();
    const row: RuntimeSessionRow = {
      nativeSessionId: threadId,
      authSource: 'native_current',
      runtimeId: preparation.runtimeId,
      scopeId: preparation.scopeId,
      snapshotHash: preparation.snapshotHash,
      preparationId: preparation.preparationId,
      directory: preparation.workspaceDirectory,
      model: preparation.model,
      agentId: preparation.agentId,
      title,
      state: 'ready',
      createdAt,
      updatedAt: createdAt
    };
    this.#options.store.addSession(row);
    return {
      nativeSessionId: threadId,
      authSource: 'native_current',
      runtimeId: row.runtimeId,
      scopeId: row.scopeId,
      snapshotHash: row.snapshotHash,
      directory: row.directory,
      model: row.model,
      agentId: row.agentId,
      title: row.title,
      createdAt: row.createdAt,
      status: 'ready'
    };
  }

  async getSession(reference: string | { readonly runtimeId: string; readonly sessionId: string }): Promise<RuntimeNativeSession> {
    const row = this.#sessionRow(reference);
    const preparation = this.#preparation(row.preparationId);
    const thread = await this.#readThread(row, preparation);
    this.#assertThreadIdentity(thread, row, preparation);
    this.#options.store.updateSessionState(row.nativeSessionId, 'ready');
    return this.#sessionFromRow(row);
  }

  async reconcileSession(reference: string | { readonly runtimeId: string; readonly sessionId: string }): Promise<RuntimeNativeSession> {
    try {
      return await this.getSession(reference);
    } catch (error) {
      if (codexErrorStatus(error) === 404) {
        this.#options.store.updateSessionState((typeof reference === 'string' ? reference : reference.sessionId), 'unverified');
        throw new RuntimeModuleError(
          'runtime_not_found',
          'The Codex thread was not found.',
          'session_reconcile_not_found'
        );
      }
      throw error;
    }
  }

  async moveSession(): Promise<RuntimeNativeSession> {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'Codex thread moves are not supported in this build.',
      'codex_session_move_unsupported'
    );
  }

  async verifyMove(): Promise<RuntimeSessionMoveVerification> {
    return { status: 'rejected', reasonCode: 'codex_session_move_unsupported' };
  }


  async getPermissions(): Promise<RuntimeSessionPermissionPolicy> {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'Codex session permissions are not implemented in this build.',
      'codex_permissions_unsupported'
    );
  }

  async updatePermissions(
    _reference: string | { readonly runtimeId: string; readonly sessionId: string },
    _request: RuntimeSessionPermissionUpdate
  ): Promise<RuntimeSessionPermissionReceipt> {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'Codex session permissions are not implemented in this build.',
      'codex_permissions_unsupported'
    );
  }

  async getPreparationResources(preparationId: string): Promise<RuntimePreparationResources> {
    const preparation = this.#preparation(preparationId);
    return {
      preparationId,
      runtimeId: preparation.runtimeId,
      scopeId: preparation.scopeId,
      snapshotHash: preparation.snapshotHash,
      status: 'ready',
      verified: true,
      observedAt: this.#now(),
      resources: []
    };
  }

  async inspectModels(request: {
    readonly runtimeId: string;
    readonly workspaceDirectory: string;
    readonly scopeId: string;
    readonly providerId?: string;
    readonly modelId?: string;
    readonly variant?: string;
  }): Promise<RuntimeModelInspection> {
    assertUuid(request.runtimeId, 'runtimeId');
    assertUuid(request.scopeId, 'scopeId');
    const installation = this.#options.store.getInstallation(request.runtimeId);
    if (!installation) {
      throw new RuntimeModuleError('runtime_not_found', 'The runtime installation is not registered.', 'runtime_not_registered');
    }
    this.#options.authorizer.authorize('model.inspect', {
      actor: 'local-owner',
      scopeId: request.scopeId,
      runtimeId: request.runtimeId,
      workspaceDirectory: accessibleWorkspace(request.workspaceDirectory),
      ...(request.providerId === undefined ? {} : { providerId: request.providerId })
    });
    const codexHome = this.#codexHome();
    const observation = await inspectCodexNative({
      executablePath: installation.executablePath,
      cwd: accessibleWorkspace(request.workspaceDirectory),
      env: this.#environment(codexHome),
      ...(this.#options.processSpawner === undefined ? {} : { spawner: this.#options.processSpawner })
    });
    const providerId = observation.catalog.providerId;
    const selected = request.modelId === undefined
      ? undefined
      : observation.catalog.models.find((model) => model.modelId === request.modelId);
    return {
      contractVersion: 'workbench.v1',
      runtimeId: request.runtimeId,
      checkedAt: this.#now(),
      status: observation.catalog.source === 'unconfirmed' ? 'unconfirmed' : 'observed',
      providers: [{ providerId, name: providerId, activation: 'native_current' }],
      models: observation.catalog.models.map((model) => ({
        providerId,
        modelId: model.modelId,
        name: model.displayName ?? model.modelId,
        variants: model.efforts ?? [],
        enabled: true,
        nativeStatus: observation.catalog.source
      })),
      ...(request.modelId === undefined
        ? {}
        : {
            selection: {
              requestedModel: {
                providerId: request.providerId ?? providerId,
                modelId: request.modelId,
                ...(request.variant === undefined ? {} : { variant: request.variant })
              },
              status:
                selected === undefined || (request.providerId !== undefined && request.providerId !== providerId)
                  ? 'mismatch'
                  : request.variant === undefined || selected.efforts?.includes(request.variant)
                    ? 'matched'
                    : 'mismatch',
              ...(selected === undefined ? { reasonCode: 'model_not_found' } : {})
            }
          })
    };
  }

  async openExecutionPort(nativeSessionId: string, preparationId: string): Promise<NativeExecutionPort> {
    const row = this.#options.store.getSession(nativeSessionId);
    if (row === undefined) {
      throw new RuntimeModuleError('runtime_not_found', 'The owned native Session was not found.', 'session_not_found');
    }
    const preparation = this.#preparation(preparationId);
    if (row.runtimeId !== preparation.runtimeId || row.scopeId !== preparation.scopeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The preparation does not belong to the owned Session scope.',
        'preparation_scope_mismatch'
      );
    }
    const instructions = await this.#readInstructions(preparation);
    return new CodexExecutionPort({
      store: this.#options.store,
      row,
      preparation,
      executablePath: this.#installation().executablePath,
      codexHome: this.#codexHome(),
      environment: await this.#environmentForPreparation(preparation),
      ...(instructions === undefined ? {} : { instructions }),
      ...(this.#options.processSpawner === undefined ? {} : { spawner: this.#options.processSpawner }),
      now: this.#now
    });
  }

  async openRecoveryPort(): Promise<NativeRecoveryPort> {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'Codex recovery is not implemented in this build.',
      'codex_recovery_unsupported'
    );
  }

  async dispose(): Promise<void> {
    // Each turn owns and closes its app-server; no shared child is retained.
  }

  #codexHome(): string {
    const value = this.#options.codexHomeDirectory ?? defaultCodexHome();
    if (!path.isAbsolute(value)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'CODEX_HOME must be an absolute path for native execution.',
        'codex_home_invalid'
      );
    }
    return value;
  }

  #environment(
    codexHome: string,
    envKey?: string
  ): Record<string, string> {
    const extra: Record<string, string> = { ...(this.#options.codexEnvironment ?? {}) };
    if (envKey !== undefined && extra[envKey] === undefined) {
      const hostValue = process.env[envKey];
      if (hostValue !== undefined && hostValue !== '') {
        // Only the provider-declared key is reused from the host. The full
        // environment and shell files are never forwarded or read.
        extra[envKey] = hostValue;
      }
    }
    return codexEnvironment({
      codexHome,
      ...(Object.keys(extra).length === 0 ? {} : { extra })
    });
  }

  async #environmentForPreparation(
    preparation: RuntimePreparationRow
  ): Promise<Record<string, string>> {
    let envKey: string | undefined;
    try {
      envKey = (await fs.readFile(
        path.join(preparation.configPath, 'provider-env-key.txt'),
        'utf8'
      )).trim() || undefined;
    } catch {
      envKey = undefined;
    }
    return this.#environment(this.#codexHome(), envKey);
  }

  #installation() {
    const installation = this.#options.store.getInstallation(this.#options.runtimeId);
    if (!installation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The runtime installation is not registered.',
        'runtime_not_registered'
      );
    }
    return installation;
  }

  #preparation(preparationId: string): RuntimePreparationRow {
    const preparation = this.#options.store.getPreparation(preparationId);
    if (preparation === undefined) {
      throw new RuntimeModuleError('runtime_not_found', 'The preparation was not found.', 'preparation_not_found');
    }
    if (preparation.runtimeId !== this.#options.runtimeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The preparation belongs to a different runtime installation.',
        'preparation_runtime_mismatch'
      );
    }
    return preparation;
  }

  #sessionRow(reference: string | { readonly runtimeId: string; readonly sessionId: string }): RuntimeSessionRow {
    const nativeSessionId = typeof reference === 'string' ? reference : reference.sessionId;
    const row = this.#options.store.getSession(nativeSessionId);
    if (row === undefined) {
      throw new RuntimeModuleError('runtime_not_found', 'The owned native Session was not found.', 'session_not_found');
    }
    if (typeof reference !== 'string' && reference.runtimeId !== row.runtimeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session reference belongs to a different runtime installation.',
        'session_runtime_mismatch'
      );
    }
    if (row.runtimeId !== this.#options.runtimeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session belongs to a different runtime installation.',
        'session_runtime_mismatch'
      );
    }
    return row;
  }

  #sessionFromRow(row: RuntimeSessionRow): RuntimeNativeSession {
    return {
      nativeSessionId: row.nativeSessionId,
      authSource: row.authSource === 'native_current' ? 'native_current' : 'workbench_credential',
      runtimeId: row.runtimeId,
      scopeId: row.scopeId,
      snapshotHash: row.snapshotHash,
      directory: row.directory,
      model: row.model,
      agentId: row.agentId,
      title: row.title,
      createdAt: row.createdAt,
      status: row.state === 'ready' ? 'ready' : 'unverified'
    };
  }

  async #readThread(row: RuntimeSessionRow, preparation: RuntimePreparationRow): Promise<Record<string, unknown>> {
    return this.#withClient(preparation, (client) => threadNotFoundOr(client, row.nativeSessionId));
  }

  #assertThreadIdentity(
    thread: Record<string, unknown>,
    row: RuntimeSessionRow,
    preparation: RuntimePreparationRow
  ): void {
    if (
      optionalString(thread.id) !== row.nativeSessionId ||
      optionalString(thread.cwd) !== row.directory ||
      optionalString(thread.model) !== preparation.model.modelId ||
      optionalString(thread.modelProvider) !== preparation.model.providerId ||
      optionalString(thread.reasoningEffort) !== exactEffort(preparation)
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The Codex thread does not match the recorded owner, directory, model and effort.',
        'session_identity_mismatch'
      );
    }
  }

  async #withClient<T>(
    preparation: RuntimePreparationRow,
    fn: (client: CodexAppServerClient) => Promise<T>
  ): Promise<T> {
    const client = new CodexAppServerClient({
      executablePath: this.#installation().executablePath,
      cwd: preparation.workspaceDirectory,
      env: await this.#environmentForPreparation(preparation),
      ...(this.#options.processSpawner === undefined ? {} : { spawner: this.#options.processSpawner })
    });
    try {
      await client.start();
      return await fn(client);
    } finally {
      await client.close();
    }
  }

  async #readInstructions(preparation: RuntimePreparationRow): Promise<string | undefined> {
    try {
      const text = (await fs.readFile(path.join(preparation.configPath, 'instructions.txt'), 'utf8')).trim();
      return text === '' ? undefined : text;
    } catch {
      return undefined;
    }
  }
}

async function assertCodexStore(codexHome: string): Promise<void> {
  if (!path.isAbsolute(codexHome)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'CODEX_HOME must be an absolute path for native execution.',
      'codex_home_invalid'
    );
  }
  try {
    const info = await fs.stat(codexHome);
    if (!info.isDirectory()) throw new Error('not a directory');
    await fs.access(codexHome, fs.constants.R_OK | fs.constants.W_OK);
  } catch {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'The selected Codex native account store is unavailable; refusing to create or switch another store.',
      'codex_account_unavailable'
    );
  }
}

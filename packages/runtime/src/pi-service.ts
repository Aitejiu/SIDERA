import { promises as fs } from 'node:fs';
import os from 'node:os';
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
  assertPiAgentDirectory,
  inspectPiModel,
  listPiCatalog,
  piControlArgs,
  piEnvironment,
  piSessionDirectory,
  piSessionFileExists,
  piSessionPathInside,
  readPiAccount,
  resolvePiAgentDirectory,
  readPiSessionRecord,
  writePiSessionRecord
} from './adapters/pi/client.js';
import type { RuntimeProcessSpawner } from './process.js';
import { PiRpcClient, PiRpcError, type PiCatalogModel } from './adapters/pi/client.js';
import { RuntimeStore, type RuntimePreparationRow, type RuntimeSessionRow } from './store.js';
import { accessibleWorkspace, agentIdFor, assertExecutionSupported, hash } from './native-service.js';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]$/;
const DEFAULT_SYSTEM_PROMPT = 'You are a helpful assistant running in Agent Workbench.';
const EXIT_CONFIRM_MS = 5_000;

function assertUuid(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new RuntimeModuleError('runtime_unavailable', `'${field}' must be a UUID.`, 'invalid_runtime_id');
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
function exactEffort(preparation: RuntimePreparationRow): string | undefined {
  return optionalString(preparation.model.variant);
}
function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let text = '';
  for (const block of content) {
    const item = record(block);
    if (item?.type === 'text' && typeof item.text === 'string') text += item.text;
  }
  return text;
}
function messageId(index: number): string {
  return `pi-assistant-${index}`;
}

class PiSessionNotFound extends Error {
  readonly status = 404;
}
class PiMessageNotFound extends Error {
  readonly status = 404;
}

interface PiSessionMetadata {
  readonly scopeId: string;
  readonly preparationId: string;
  readonly snapshotHash: string;
  readonly agentId: string;
  readonly title: string;
  readonly workspaceDirectory: string;
  readonly model: ModelSelection;
}

function sessionInfo(metadata: PiSessionMetadata, row: RuntimeSessionRow): NativeSessionInfo {
  return {
    id: row.nativeSessionId,
    projectID: 'pi',
    title: metadata.title,
    agent: metadata.agentId,
    model: {
      providerID: metadata.model.providerId,
      id: metadata.model.modelId,
      ...(metadata.model.variant === undefined ? {} : { variant: metadata.model.variant })
    },
    location: { directory: metadata.workspaceDirectory },
    metadata: {
      owner: 'workbench',
      scopeId: metadata.scopeId,
      preparationId: metadata.preparationId,
      snapshotHash: metadata.snapshotHash
    },
    permissions: null,
    time: {
      created: Date.parse(row.createdAt),
      updated: Date.now(),
      idle: Date.now()
    }
  };
}

interface PiPortOptions {
  readonly store: RuntimeStore;
  readonly row: RuntimeSessionRow;
  readonly preparation: RuntimePreparationRow;
  readonly executablePath: string;
  readonly agentDir: string;
  readonly sessionDir: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly instructions?: string;
  readonly spawner?: RuntimeProcessSpawner;
  readonly now: () => string;
}

interface SettledTurn {
  readonly aborted: boolean;
  readonly stopReason?: string;
  readonly errorMessage?: string;
}

class PiExecutionPort implements NativeExecutionPort {
  readonly nativeSessionId: string;
  readonly runtimeId: string;
  readonly scopeId: string;
  readonly #options: PiPortOptions;
  readonly #sessionDir: string;
  #metadata: PiSessionMetadata;
  #client: PiRpcClient | undefined;
  #startedSeq: number | undefined;
  #closed = false;
  #prompted = false;
  #abortRequested = false;
  #abortAccepted = false;
  #settled: SettledTurn | undefined;
  #exitTimer: NodeJS.Timeout | undefined;
  #lastAssistant: Record<string, unknown> | undefined;
  #queue: NativeEvent[] = [];
  #waiters: Array<(value: IteratorResult<NativeEvent>) => void> = [];
  #assistantText = new Map<string, string>();
  #assistantMessages = new Map<string, NativeSessionMessage>();
  #turns: NativeSessionMessage[] = [];
  #assistantSequence = 0;
  #activeAssistantId: string | undefined;

  constructor(options: PiPortOptions) {
    this.#options = options;
    this.nativeSessionId = options.row.nativeSessionId;
    this.runtimeId = options.row.runtimeId;
    this.scopeId = options.row.scopeId;
    this.#sessionDir = options.sessionDir;
    this.#metadata = {
      scopeId: options.row.scopeId,
      preparationId: options.row.preparationId,
      snapshotHash: options.row.snapshotHash,
      agentId: options.row.agentId,
      title: options.row.title,
      workspaceDirectory: options.row.directory,
      model: options.row.model
    };
  }

  async readSession(): Promise<NativeSessionInfo> {
    await this.#requireOwnedSession();
    return sessionInfo(this.#metadata, this.#options.row);
  }

  async listMessages(): Promise<readonly NativeSessionMessage[]> {
    return this.#turns;
  }

  async listMessagesPage(options?: {
    readonly order?: 'asc' | 'desc';
    readonly limit?: number;
    readonly cursor?: string;
  }): Promise<NativeMessagesPage> {
    const messages = options?.order === 'desc' ? [...this.#turns].reverse() : this.#turns;
    return {
      messages: options?.limit === undefined ? messages : messages.slice(0, options.limit),
      cursor: {}
    };
  }

  async getMessage(id: string): Promise<NativeSessionMessage> {
    const cached = this.#assistantMessages.get(id);
    if (cached !== undefined) return cached;
    const found = this.#turns.find((message) => message.id === id);
    if (found === undefined) throw new PiMessageNotFound(`Pi message '${id}' was not found.`);
    return found;
  }

  async prompt(input: {
    readonly messageId: string;
    readonly text: string;
    readonly images?: readonly {
      readonly mimeType: 'image/png';
      readonly data: Uint8Array;
    }[];
    readonly delivery?: 'queue' | 'steer';
    readonly signal?: AbortSignal;
    readonly resume?: boolean;
  }): Promise<{ readonly id: string; readonly sessionID: string }> {
    if (this.#closed) {
      throw new RuntimeModuleError('runtime_unavailable', 'The Pi turn is already closed.', 'pi_turn_closed');
    }
    if (this.#client !== undefined) {
      throw new RuntimeModuleError('runtime_unavailable', 'The Pi turn is already running.', 'pi_turn_busy');
    }
    const existing = await readPiSessionRecord(this.#sessionDir);
    const resumeIntent = input.resume === true || this.#resumeIntent();
    if (resumeIntent && existing === undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The recorded Pi transcript is missing; no new session will be created.',
        'session_reconcile_not_found'
      );
    }
    if (existing !== undefined && !(await piSessionFileExists(existing))) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The recorded Pi transcript is missing; no new session will be created.',
        'session_reconcile_not_found'
      );
    }
    const images = input.images ?? [];
    const user: NativeSessionMessage = {
      id: input.messageId,
      type: 'user',
      text: input.text,
      content: input.text === '' ? [] : [{ type: 'text', text: input.text }],
      time: { created: Date.now() }
    };
    this.#turns = [user];
    const args = [
      ...piControlArgs.common,
      '--provider', this.#options.preparation.model.providerId,
      '--model', this.#options.preparation.model.modelId,
      ...(exactEffort(this.#options.preparation) === undefined
        ? []
        : ['--thinking', exactEffort(this.#options.preparation)!]),
      '--system-prompt', this.#options.instructions ?? DEFAULT_SYSTEM_PROMPT,
      ...(resumeIntent
        ? ['--session', existing!.sessionFile]
        : ['--session-id', this.nativeSessionId, '--session-dir', this.#sessionDir])
    ];
    const client = new PiRpcClient({
      executablePath: this.#options.executablePath,
      args,
      cwd: this.#options.preparation.workspaceDirectory,
      env: { ...this.#options.environment },
      ...(this.#options.spawner === undefined ? {} : { spawner: this.#options.spawner }),
      onEvent: (event) => this.#onEvent(event),
      onExit: (code, signal) => this.#onExit(code, signal)
    });
    this.#client = client;
    try {
      client.start();
      const state = await client.request('get_state', {}, 15_000);
      const sessionId = optionalString(state.sessionId);
      const sessionFile = optionalString(state.sessionFile);
      const model = record(state.model);
      const providerId = optionalString(model?.provider);
      const modelId = optionalString(model?.id);
      if (
        providerId !== this.#options.preparation.model.providerId ||
        modelId !== this.#options.preparation.model.modelId
      ) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The Pi process did not select the requested provider/model.',
          'route_mismatch'
        );
      }
      if (
        exactEffort(this.#options.preparation) !== undefined &&
        optionalString(state.thinkingLevel) !== exactEffort(this.#options.preparation)
      ) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The Pi process did not select the requested thinking level.',
          'route_mismatch'
        );
      }
      if (existing === undefined) {
        if (
          sessionId !== this.nativeSessionId ||
          sessionFile === undefined ||
          !piSessionPathInside(this.#sessionDir, sessionFile)
        ) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'The Pi process did not create the owned session.',
            'pi_session_start_mismatch'
          );
        }
        await writePiSessionRecord(this.#sessionDir, { sessionId, sessionFile });
      } else if (
        sessionId !== existing.sessionId ||
        sessionFile === undefined ||
        path.resolve(sessionFile) !== path.resolve(existing.sessionFile)
      ) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The saved Pi transcript no longer maps to the original native session.',
          'session_reconcile_not_found'
        );
      }
      if (images.length > 0) {
        const catalog = await client.request('get_available_models', {}, 15_000);
        const rawModels = Array.isArray(catalog.models) ? catalog.models : [];
        const selected = rawModels
          .map((entry) => record(entry))
          .find(
            (entry) =>
              entry !== undefined &&
              optionalString(entry.provider) === this.#options.preparation.model.providerId &&
              optionalString(entry.id) === this.#options.preparation.model.modelId
          );
        const modalities = Array.isArray(selected?.input)
          ? selected.input.filter((entry): entry is string => typeof entry === 'string')
          : [];
        if (selected === undefined || !modalities.includes('image')) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'The selected Pi provider/model does not report image input support.',
            'pi_image_unsupported'
          );
        }
      }
      this.#ensureStarted();
      this.#prompted = true;
      await client.request('prompt', {
        message: input.text,
        ...(images.length === 0
          ? {}
          : {
              images: images.map((image) => ({
                type: 'image',
                mimeType: 'image/png',
                data: Buffer.from(image.data).toString('base64')
              }))
            })
      });
      return { id: input.messageId, sessionID: this.nativeSessionId };
    } catch (error) {
      this.#finish('failed', error instanceof RuntimeModuleError ? error.reasonCode ?? 'pi_turn_start_failed' : 'pi_turn_start_failed');
      await client.close(true);
      this.#client = undefined;
      if (error instanceof RuntimeModuleError) throw error;
      throw new RuntimeModuleError(
        'runtime_unavailable',
        error instanceof Error ? error.message : String(error),
        'pi_turn_start_failed'
      );
    }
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
      'Pi approvals are not implemented in this build.',
      'pi_approvals_unsupported'
    );
  }

  async *subscribe(options?: {
    readonly signal?: AbortSignal;
    readonly onOpen?: () => void;
    readonly onConnected?: () => void;
  }): AsyncGenerator<NativeEvent> {
    options?.onOpen?.();
    options?.onConnected?.();
    const abort = (): void => {
      void this.#terminate('cancelled');
    };
    options?.signal?.addEventListener('abort', abort, { once: true });
    try {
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
    if (client === undefined || this.#closed || !this.#prompted) {
      return { interrupted: false };
    }
    if (this.#abortRequested) return { interrupted: this.#abortAccepted };
    this.#abortRequested = true;
    try {
      await client.request('abort', {}, 15_000);
      this.#abortAccepted = true;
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
    await this.#requireOwnedSession();
    this.#metadata = {
      scopeId: this.#metadata.scopeId,
      preparationId: input.preparationId,
      snapshotHash: input.snapshotHash,
      agentId: input.agentId,
      title: this.#metadata.title,
      workspaceDirectory: input.directory,
      model: input.model
    };
  }

  #resumeIntent(): boolean {
    return this.#options.row.state === 'ready' ||
      this.#options.store.latestDurableEventForSession(this.nativeSessionId) !== undefined;
  }

  #ensureStarted(): void {
    if (this.#startedSeq !== undefined) return;
    const previous = this.#options.store.latestDurableEventForSession(this.nativeSessionId);
    const seq = (previous?.seq ?? 0) + 1;
    this.#startedSeq = seq;
    this.#push({
      type: 'session.execution.started',
      created: Date.now(),
      data: { sessionID: this.nativeSessionId },
      durable: { aggregateID: this.nativeSessionId, seq }
    });
  }

  #onEvent(raw: Record<string, unknown>): void {
    if (this.#closed) return;
    const type = optionalString(raw.type);
    if (type === 'message_start') {
      const message = record(raw.message);
      if (message?.role === 'assistant') {
        this.#assistantSequence += 1;
        this.#activeAssistantId = messageId(this.#assistantSequence);
      }
      return;
    }
    if (type === 'message_update') {
      const update = record(raw.assistantMessageEvent);
      if (update?.type !== 'text_delta' || typeof update.delta !== 'string' || update.delta === '') {
        return;
      }
      this.#ensureStarted();
      const id = this.#assistantId();
      this.#assistantText.set(id, `${this.#assistantText.get(id) ?? ''}${update.delta}`);
      this.#assistantMessages.set(id, this.#message(id));
      this.#push({
        type: 'session.text.delta',
        created: Date.now(),
        data: {
          sessionID: this.nativeSessionId,
          assistantMessageID: id,
          delta: update.delta,
          ordinal: 0
        }
      });
      return;
    }
    if (type === 'message_end') {
      const message = record(raw.message);
      if (message?.role !== 'assistant') return;
      this.#ensureStarted();
      const id = this.#assistantId();
      const text = messageText(message.content);
      const previous = this.#assistantText.get(id) ?? '';
      if (text !== '' && previous === '') {
        this.#assistantText.set(id, text);
        this.#push({
          type: 'session.text.delta',
          created: Date.now(),
          data: { sessionID: this.nativeSessionId, assistantMessageID: id, delta: text, ordinal: 0 }
        });
      }
      const assistant = this.#message(id, true, message);
      this.#assistantMessages.set(id, assistant);
      const existing = this.#turns.findIndex((turn) => turn.id === id);
      if (existing >= 0) this.#turns[existing] = assistant;
      else this.#turns.push(assistant);
      this.#lastAssistant = message;
      this.#activeAssistantId = undefined;
      this.#push({
        type: 'session.text.ended',
        created: Date.now(),
        data: { sessionID: this.nativeSessionId, assistantMessageID: id, ordinal: 0 }
      });
      return;
    }
    if (type === 'agent_settled') {
      this.#settled = {
        aborted: raw.aborted === true,
        ...(optionalString(this.#lastAssistant?.stopReason) === undefined
          ? {}
          : { stopReason: optionalString(this.#lastAssistant?.stopReason)! }),
        ...(optionalString(this.#lastAssistant?.errorMessage) === undefined
          ? {}
          : { errorMessage: optionalString(this.#lastAssistant?.errorMessage)! })
      };
      this.#client?.endInput();
      const client = this.#client;
      this.#exitTimer = setTimeout(() => {
        if (this.#closed) return;
        this.#finish('failed', 'pi_exit_unconfirmed');
        void client?.close(true);
      }, EXIT_CONFIRM_MS);
      this.#exitTimer.unref?.();
      return;
    }
    if (type === 'auto_retry_end' && raw.success === false) {
      const message = optionalString(raw.finalError);
      if (message !== undefined) this.#lastAssistant = { ...(this.#lastAssistant ?? {}), errorMessage: message };
    }
  }

  #onExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.#closed) return;
    if (this.#exitTimer !== undefined) {
      clearTimeout(this.#exitTimer);
      this.#exitTimer = undefined;
    }
    const settled = this.#settled;
    if (settled === undefined) {
      this.#finish(
        'failed',
        this.#client?.stderr.trim() || `pi_exit_${code ?? signal ?? 'unknown'}`
      );
      return;
    }
    const stop = settled.stopReason;
    if (settled.aborted) {
      if (this.#abortRequested) {
        this.#finish('interrupted', 'user');
      } else {
        this.#finish('failed', settled.errorMessage ?? 'pi_native_aborted');
      }
      return;
    }
    if (stop === 'aborted') {
      if (this.#abortRequested) {
        this.#finish('interrupted', 'user');
      } else {
        this.#finish('failed', settled.errorMessage ?? 'pi_native_aborted');
      }
      return;
    }
    if (stop === 'error') {
      this.#finish('failed', settled.errorMessage ?? 'pi_native_error');
      return;
    }
    if (stop === 'length') {
      this.#finish('failed', 'pi_native_length');
      return;
    }
    if (stop !== 'stop') {
      this.#finish('failed', stop === undefined ? 'pi_settled_without_message' : `pi_stop_${stop}`);
      return;
    }
    if (code !== 0) {
      this.#finish('failed', this.#client?.stderr.trim() || `pi_exit_${code ?? signal ?? 'unknown'}`);
      return;
    }
    void this.#persisted()
      .then((ok) => {
        this.#finish(ok ? 'succeeded' : 'failed', ok ? 'native_succeeded' : 'pi_session_not_persisted');
      })
      .catch(() => this.#finish('failed', 'pi_session_not_persisted'));
  }

  async #persisted(): Promise<boolean> {
    const recordValue = await readPiSessionRecord(this.#sessionDir);
    return recordValue !== undefined &&
      recordValue.sessionId === this.nativeSessionId &&
      await piSessionFileExists(recordValue);
  }

  #message(
    id: string,
    completed = false,
    message?: Record<string, unknown>
  ): NativeSessionMessage {
    const preparation = this.#options.preparation;
    const model = record(message?.model);
    // Pi's actual message_end shape has top-level `provider` and a string
    // `model`; older synthetic events carry the same fields in an object.
    const reportedProvider =
      optionalString(message?.provider) ?? optionalString(model?.provider);
    const reportedModel =
      optionalString(message?.model) ??
      optionalString(model?.model) ??
      optionalString(model?.id);
    const reportedEffort =
      optionalString(message?.thinkingLevel) ??
      optionalString(message?.reasoningEffort) ??
      optionalString(model?.variant);
    const modelSource =
      reportedProvider === undefined || reportedModel === undefined
        ? 'configured'
        : 'reported';
    const providerId = reportedProvider ?? preparation.model.providerId;
    const modelId = reportedModel ?? preparation.model.modelId;
    const requestedEffort = exactEffort(preparation);
    const effort =
      requestedEffort === undefined
        ? undefined
        : reportedEffort ?? (modelSource === 'configured' ? requestedEffort : undefined);
    return {
      id,
      type: 'assistant',
      text: this.#assistantText.get(id) ?? '',
      content: [{ type: 'text', text: this.#assistantText.get(id) ?? '' }],
      model: {
        providerID: providerId,
        id: modelId,
        ...(effort === undefined ? {} : { variant: effort })
      },
      modelSource,
      ...(completed ? { finish: 'stop', time: { completed: Date.now() } } : {})
    };
  }

  #assistantId(): string {
    if (this.#activeAssistantId === undefined) {
      this.#assistantSequence += 1;
      this.#activeAssistantId = messageId(this.#assistantSequence);
    }
    return this.#activeAssistantId;
  }

  #finish(state: 'succeeded' | 'failed' | 'interrupted', reason: string): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#exitTimer !== undefined) {
      clearTimeout(this.#exitTimer);
      this.#exitTimer = undefined;
    }
    this.#ensureStarted();
    const seq = (this.#startedSeq ?? 0) + 1;
    const type =
      state === 'succeeded'
        ? 'session.execution.succeeded'
        : state === 'failed'
          ? 'session.execution.failed'
          : 'session.execution.interrupted';
    this.#push({
      type,
      created: Date.now(),
      data: {
        sessionID: this.nativeSessionId,
        ...(state === 'succeeded' ? {} : { error: reason }),
        ...(state === 'interrupted' ? { reason } : {})
      },
      durable: { aggregateID: this.nativeSessionId, seq }
    });
    this.#options.store.updateSessionState(
      this.nativeSessionId,
      state === 'succeeded' ? 'ready' : 'unverified'
    );
    this.#wake();
    void this.#close();
  }

  async #terminate(reason: string): Promise<void> {
    if (this.#closed) return;
    this.#finish('failed', reason);
    await this.#close(true);
  }

  async #close(force = false): Promise<void> {
    const client = this.#client;
    this.#client = undefined;
    if (client !== undefined) await client.close(force);
  }

  async #requireOwnedSession(): Promise<void> {
    const recordValue = await readPiSessionRecord(this.#sessionDir);
    if (
      recordValue === undefined ||
      recordValue.sessionId !== this.nativeSessionId ||
      !(await piSessionFileExists(recordValue))
    ) {
      throw new PiSessionNotFound(`Pi session '${this.nativeSessionId}' was not found.`);
    }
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
  #next(signal?: AbortSignal): Promise<IteratorResult<NativeEvent>> {
    if (signal?.aborted === true) return Promise.resolve({ done: true, value: undefined });
    if (this.#queue.length > 0) return Promise.resolve({ done: false, value: this.#queue.shift()! });
    if (this.#closed) return Promise.resolve({ done: true, value: undefined });
    return new Promise((resolve) => this.#waiters.push(resolve));
  }
}

export interface PiNativeServiceOptions {
  readonly store: RuntimeStore;
  readonly runtimeId: string;
  readonly dataRoot: string;
  readonly piAgentDirectory?: string;
  readonly piEnvironment?: Readonly<Record<string, string>>;
  readonly processSpawner?: RuntimeProcessSpawner;
  readonly authorizer: RuntimeAuthorizer;
  readonly now?: () => string;
  readonly idFactory?: () => string;
}

export class PiNativeService implements RuntimeNativeSessionService, NativeExecutionPortProvider {
  readonly #options: PiNativeServiceOptions;
  readonly #now: () => string;
  readonly #idFactory: () => string;

  constructor(options: PiNativeServiceOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#idFactory = options.idFactory ?? randomUUID;
  }

  async prepare(request: RuntimePreparationRequest): Promise<RuntimePreparation> {
    assertUuid(request.runtimeId, 'runtimeId');
    assertUuid(request.scopeId, 'scopeId');
    if (request.runtimeId !== this.#options.runtimeId) {
      throw new RuntimeModuleError('runtime_not_found', 'The preparation selected a different runtime.', 'runtime_id_mismatch');
    }
    if (request.settings.scopeId !== undefined && request.settings.scopeId !== request.scopeId) {
      throw new RuntimeModuleError('runtime_unavailable', 'The settings scope does not match the preparation.', 'scope_mismatch');
    }
    const model = request.settings.model;
    if (model === undefined) {
      throw new RuntimeModuleError('runtime_unavailable', 'An explicit model is required before Pi preparation.', 'missing_model');
    }
    if (request.settings.authSource !== 'native_current') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Pi native execution requires the native-current auth source.',
        'pi_workbench_credential_unsupported'
      );
    }
    if ((request.settings.credentialIds ?? []).length > 0) {
      throw new RuntimeModuleError('runtime_unavailable', 'Pi native preparation cannot use a Workbench credential.', 'auth_source_conflict');
    }
    if (request.settings.skills.length > 0 || request.settings.mcp.length > 0) {
      throw new RuntimeModuleError('runtime_unavailable', 'Pi resources are not implemented in this build.', 'pi_resources_unsupported');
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
    const installation = this.#installation();
    assertExecutionSupported(installation);
    const agentDir = this.#agentDir();
    await assertPiAgentDirectory(agentDir);
    await fs.mkdir(this.#options.dataRoot, { recursive: true, mode: 0o700 });
    const statusRoot = await fs.mkdtemp(path.join(this.#options.dataRoot, 'pi-prepare-'));
    let inspected: PiCatalogModel | undefined;
    let account;
    try {
      const env = this.#environment(agentDir, model.providerId);
      inspected = await inspectPiModel({
        executablePath: installation.executablePath,
        providerId: model.providerId,
        modelId: model.modelId,
        cwd: statusRoot,
        env,
        ...(this.#options.processSpawner === undefined ? {} : { spawner: this.#options.processSpawner })
      });
      account = await readPiAccount({
        executablePath: installation.executablePath,
        providerId: model.providerId,
        cwd: statusRoot,
        env,
        ...(this.#options.processSpawner === undefined ? {} : { spawner: this.#options.processSpawner })
      });
    } finally {
      await fs.rm(statusRoot, { recursive: true, force: true }).catch(() => undefined);
    }
    if (inspected === undefined) {
      throw new RuntimeModuleError('runtime_unavailable', 'The selected model is not in this Pi catalog.', 'pi_model_unavailable');
    }
    const effort = request.settings.thinking?.variant ?? model.variant;
    if (effort !== undefined && (inspected.efforts === undefined || !inspected.efforts.includes(effort))) {
      throw new RuntimeModuleError('runtime_unavailable', 'The selected effort is not supported by this Pi model.', 'pi_effort_unsupported');
    }
    if (account.status !== 'present') {
      throw new RuntimeModuleError('runtime_unavailable', 'The selected Pi installation has no usable native account.', 'pi_account_unavailable');
    }
    const preparationId = this.#idFactory();
    const agentId = agentIdFor(request.scopeId);
    const selectedModel = { ...model, ...(effort === undefined ? {} : { variant: effort }) };
    const snapshotHash = hash({
      runtimeId: request.runtimeId,
      runtimeVersion: installation.version,
      scopeId: request.scopeId,
      settings: request.settings,
      authSource: 'native_current',
      model: selectedModel,
      agentDir,
      agentId
    });
    const configPath = path.join(this.#options.dataRoot, 'pi-preparations', preparationId);
    await fs.mkdir(configPath, { recursive: true, mode: 0o700 });
    const instructions = request.settings.instructions.join('\n').trim();
    if (instructions !== '') {
      await fs.writeFile(path.join(configPath, 'instructions.txt'), instructions, { mode: 0o600 });
    }
    this.#options.store.addPreparation({
      preparationId,
      authSource: 'native_current',
      runtimeId: request.runtimeId,
      scopeId: request.scopeId,
      snapshotHash,
      processId: `pi:${preparationId}`,
      agentId,
      model: selectedModel,
      workspaceDirectory,
      configPath,
      createdAt: this.#now()
    });
    return {
      preparationId,
      authSource: 'native_current',
      runtimeId: request.runtimeId,
      scopeId: request.scopeId,
      snapshotHash,
      model: selectedModel,
      agentId,
      workspaceDirectory,
      status: 'ready'
    };
  }

  async createSession(input: { readonly preparationId: string; readonly title?: string }): Promise<RuntimeNativeSession> {
    const preparation = this.#preparation(input.preparationId);
    assertExecutionSupported(this.#installation());
    const nativeSessionId = this.#idFactory();
    if (!SAFE_SESSION_ID.test(nativeSessionId)) {
      throw new RuntimeModuleError('runtime_unavailable', 'Pi session id is not path-safe.', 'invalid_session_id');
    }
    const createdAt = this.#now();
    const title = input.title?.trim() || `workbench-${preparation.scopeId.slice(0, 8)}`;
    await fs.mkdir(piSessionDirectory(this.#options.dataRoot, nativeSessionId), {
      recursive: true,
      mode: 0o700
    });
    this.#options.store.addSession({
      nativeSessionId,
      authSource: 'native_current',
      runtimeId: preparation.runtimeId,
      scopeId: preparation.scopeId,
      snapshotHash: preparation.snapshotHash,
      preparationId: preparation.preparationId,
      directory: preparation.workspaceDirectory,
      model: preparation.model,
      agentId: preparation.agentId,
      title,
      state: 'unverified',
      createdAt,
      updatedAt: createdAt
    });
    return {
      nativeSessionId,
      authSource: 'native_current',
      runtimeId: preparation.runtimeId,
      scopeId: preparation.scopeId,
      snapshotHash: preparation.snapshotHash,
      directory: preparation.workspaceDirectory,
      model: preparation.model,
      agentId: preparation.agentId,
      title,
      createdAt,
      status: 'unverified'
    };
  }

  async getSession(reference: string | { readonly runtimeId: string; readonly sessionId: string }): Promise<RuntimeNativeSession> {
    const row = this.#sessionRow(reference);
    const recordValue = await readPiSessionRecord(piSessionDirectory(this.#options.dataRoot, row.nativeSessionId));
    if (recordValue === undefined) {
      if (row.state !== 'unverified') {
        throw new RuntimeModuleError('runtime_not_found', 'The Pi session was not found.', 'session_reconcile_not_found');
      }
      return this.#sessionFromRow(row);
    }
    if (
      recordValue.sessionId !== row.nativeSessionId ||
      !(await piSessionFileExists(recordValue))
    ) {
      throw new RuntimeModuleError('runtime_not_found', 'The Pi transcript was not found.', 'session_reconcile_not_found');
    }
    this.#options.store.updateSessionState(row.nativeSessionId, 'ready');
    return this.#sessionFromRow({ ...row, state: 'ready' });
  }

  async reconcileSession(reference: string | { readonly runtimeId: string; readonly sessionId: string }): Promise<RuntimeNativeSession> {
    try {
      return await this.getSession(reference);
    } catch (error) {
      if (error instanceof RuntimeModuleError) throw error;
      throw new RuntimeModuleError('runtime_unavailable', 'The Pi session could not be reconciled.', 'session_reconcile_failed');
    }
  }

  async moveSession(): Promise<RuntimeNativeSession> {
    throw new RuntimeModuleError('runtime_unavailable', 'Pi session moves are not supported in this build.', 'pi_session_move_unsupported');
  }

  async getPermissions(): Promise<RuntimeSessionPermissionPolicy> {
    throw new RuntimeModuleError('runtime_unavailable', 'Pi permissions are not implemented in this build.', 'pi_permissions_unsupported');
  }
  async updatePermissions(
    _reference: string | { readonly runtimeId: string; readonly sessionId: string },
    _request: RuntimeSessionPermissionUpdate
  ): Promise<RuntimeSessionPermissionReceipt> {
    throw new RuntimeModuleError('runtime_unavailable', 'Pi permissions are not implemented in this build.', 'pi_permissions_unsupported');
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
    const installation = this.#installation();
    this.#options.authorizer.authorize('model.inspect', {
      actor: 'local-owner',
      scopeId: request.scopeId,
      runtimeId: request.runtimeId,
      workspaceDirectory: accessibleWorkspace(request.workspaceDirectory),
      ...(request.providerId === undefined ? {} : { providerId: request.providerId })
    });
    const catalog = await listPiCatalog({
      executablePath: installation.executablePath,
      cwd: accessibleWorkspace(request.workspaceDirectory),
      env: this.#environment(this.#agentDir(), request.providerId),
      ...(this.#options.processSpawner === undefined ? {} : { spawner: this.#options.processSpawner })
    });
    const providers = [...new Set(catalog.models.map((model) => model.providerId))].map((providerId) => ({
      providerId,
      name: providerId,
      activation: 'native_current'
    }));
    const selected = request.modelId === undefined
      ? undefined
      : catalog.models.find(
          (model) => model.providerId === (request.providerId ?? model.providerId) && model.modelId === request.modelId
        );
    return {
      contractVersion: 'workbench.v1',
      runtimeId: request.runtimeId,
      checkedAt: this.#now(),
      status: catalog.source === 'live' ? 'observed' : 'unconfirmed',
      providers,
      models: catalog.models.map((model) => ({
        providerId: model.providerId,
        modelId: model.modelId,
        name: model.displayName ?? model.modelId,
        variants: model.efforts ?? [],
        enabled: true,
        nativeStatus: catalog.source
      })),
      ...(request.modelId === undefined
        ? {}
        : {
            selection: {
              requestedModel: {
                providerId: request.providerId ?? selected?.providerId ?? 'pi',
                modelId: request.modelId,
                ...(request.variant === undefined ? {} : { variant: request.variant })
              },
              status:
                selected === undefined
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
      throw new RuntimeModuleError('runtime_not_found', 'The owned Pi Session was not found.', 'session_not_found');
    }
    const preparation = this.#preparation(preparationId);
    if (row.runtimeId !== preparation.runtimeId || row.scopeId !== preparation.scopeId) {
      throw new RuntimeModuleError('runtime_unavailable', 'The preparation does not belong to the Session scope.', 'preparation_scope_mismatch');
    }
    const installation = this.#installation();
    assertExecutionSupported(installation);
    const instructions = await this.#readInstructions(preparation);
    return new PiExecutionPort({
      store: this.#options.store,
      row,
      preparation,
      executablePath: installation.executablePath,
      agentDir: this.#agentDir(),
      sessionDir: piSessionDirectory(this.#options.dataRoot, nativeSessionId),
      environment: this.#environment(this.#agentDir(), preparation.model.providerId),
      ...(instructions === undefined ? {} : { instructions }),
      ...(this.#options.processSpawner === undefined ? {} : { spawner: this.#options.processSpawner }),
      now: this.#now
    });
  }

  async openRecoveryPort(): Promise<NativeRecoveryPort> {
    assertExecutionSupported(this.#installation());
    throw new RuntimeModuleError('runtime_unavailable', 'Pi recovery is not implemented in this build.', 'pi_recovery_unsupported');
  }
  async dispose(): Promise<void> {
    // Each turn owns and closes its CLI process.
  }

  #agentDir(): string {
    const home = this.#options.piEnvironment?.HOME ?? process.env.HOME ?? os.homedir();
    const configured = this.#options.piAgentDirectory ?? process.env.PI_CODING_AGENT_DIR;
    return configured === undefined || configured.trim() === ''
      ? path.join(home, '.pi', 'agent')
      : resolvePiAgentDirectory(configured, home);
  }
  #environment(agentDir: string, providerId?: string): Record<string, string> {
    return piEnvironment({
      agentDir,
      ...(providerId === undefined ? {} : { providerId }),
      ...(this.#options.piEnvironment === undefined
        ? {}
        : { extra: this.#options.piEnvironment })
    });
  }
  #installation() {
    const installation = this.#options.store.getInstallation(this.#options.runtimeId);
    if (!installation) throw new RuntimeModuleError('runtime_not_found', 'The runtime installation is not registered.', 'runtime_not_registered');
    if (installation.kind !== 'pi') {
      throw new RuntimeModuleError('runtime_unavailable', `Runtime kind '${installation.kind}' is not Pi.`, 'unsupported_runtime_kind');
    }
    return installation;
  }
  #preparation(preparationId: string): RuntimePreparationRow {
    const preparation = this.#options.store.getPreparation(preparationId);
    if (preparation === undefined) throw new RuntimeModuleError('runtime_not_found', 'The preparation was not found.', 'preparation_not_found');
    if (preparation.runtimeId !== this.#options.runtimeId) {
      throw new RuntimeModuleError('runtime_unavailable', 'The preparation belongs to a different runtime.', 'preparation_runtime_mismatch');
    }
    return preparation;
  }
  #sessionRow(reference: string | { readonly runtimeId: string; readonly sessionId: string }): RuntimeSessionRow {
    const nativeSessionId = typeof reference === 'string' ? reference : reference.sessionId;
    if (!SAFE_SESSION_ID.test(nativeSessionId)) {
      throw new RuntimeModuleError('runtime_not_found', 'The Pi Session id is invalid.', 'session_not_found');
    }
    const row = this.#options.store.getSession(nativeSessionId);
    if (row === undefined) throw new RuntimeModuleError('runtime_not_found', 'The owned Pi Session was not found.', 'session_not_found');
    if (typeof reference !== 'string' && reference.runtimeId !== row.runtimeId) {
      throw new RuntimeModuleError('runtime_unavailable', 'The Pi Session belongs to a different runtime.', 'session_runtime_mismatch');
    }
    if (row.runtimeId !== this.#options.runtimeId) {
      throw new RuntimeModuleError('runtime_unavailable', 'The Pi Session belongs to a different runtime.', 'session_runtime_mismatch');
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
  async #readInstructions(preparation: RuntimePreparationRow): Promise<string | undefined> {
    try {
      const text = (await fs.readFile(path.join(preparation.configPath, 'instructions.txt'), 'utf8')).trim();
      return text === '' ? undefined : text;
    } catch {
      return undefined;
    }
  }
}

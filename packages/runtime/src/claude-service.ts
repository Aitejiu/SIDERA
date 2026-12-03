import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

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
  claudeAuthEnvironmentPresent,
  claudeEnvironment,
  claudeLoginGuidance,
  claudeTurnArgs,
  defaultClaudeConfigDir,
  findClaudeSession,
  listClaudeModels,
  readClaudeAccount,
  type ClaudeCatalogModel
} from './adapters/claude/client.js';
import type { RuntimeChildProcess, RuntimeProcessSpawner } from './process.js';
import { RuntimeStore, type RuntimePreparationRow, type RuntimeSessionRow } from './store.js';
import { accessibleWorkspace, agentIdFor, assertExecutionSupported, hash } from './native-service.js';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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
class ClaudeSessionNotFound extends Error {
  readonly status = 404;
}
class ClaudeMessageNotFound extends Error {
  readonly status = 404;
}

interface ClaudeSessionMetadata {
  readonly scopeId: string;
  readonly preparationId: string;
  readonly snapshotHash: string;
  readonly agentId: string;
  readonly title: string;
  readonly workspaceDirectory: string;
  readonly model: ModelSelection;
}
function sessionInfo(metadata: ClaudeSessionMetadata, row: RuntimeSessionRow): NativeSessionInfo {
  return {
    id: row.nativeSessionId,
    projectID: 'claude',
    title: metadata.title,
    agent: metadata.agentId,
    model: {
      providerID: 'anthropic',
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

interface ClaudePortOptions {
  readonly store: RuntimeStore;
  readonly row: RuntimeSessionRow;
  readonly preparation: RuntimePreparationRow;
  readonly executablePath: string;
  readonly configDir: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly instructions?: string;
  readonly spawner?: RuntimeProcessSpawner;
  readonly now: () => string;
}

class ClaudeExecutionPort implements NativeExecutionPort {
  readonly nativeSessionId: string;
  readonly runtimeId: string;
  readonly scopeId: string;
  readonly #options: ClaudePortOptions;
  #metadata: ClaudeSessionMetadata;
  #child: RuntimeChildProcess | undefined;
  #startedSeq: number | undefined;
  #closed = false;
  #queue: NativeEvent[] = [];
  #waiters: Array<(value: IteratorResult<NativeEvent>) => void> = [];
  #assistantText = new Map<string, string>();
  #assistantMessages = new Map<string, NativeSessionMessage>();
  #turns: NativeSessionMessage[] = [];
  #stdin: NodeJS.WritableStream | undefined;
  #interruptRequestId: string | undefined;
  #interruptAcknowledged = false;
  #interruptWaiter: ((confirmed: boolean) => void) | undefined;
  #interruptTimer: NodeJS.Timeout | undefined;
  #pendingTerminal:
    | { readonly state: 'succeeded' | 'failed' | 'interrupted'; readonly reason: string }
    | undefined;
  #exitTimer: NodeJS.Timeout | undefined;
  #lineReader: ReturnType<typeof createInterface> | undefined;

  constructor(options: ClaudePortOptions) {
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
      workspaceDirectory: options.row.directory,
      model: options.row.model
    };
  }

  async readSession(): Promise<NativeSessionInfo> {
    const file = await findClaudeSession(this.#options.configDir, this.nativeSessionId);
    if (file === undefined) {
      throw new ClaudeSessionNotFound(`Claude session '${this.nativeSessionId}' was not found.`);
    }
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

  async getMessage(messageId: string): Promise<NativeSessionMessage> {
    const cached = this.#assistantMessages.get(messageId);
    if (cached !== undefined) return cached;
    const found = this.#turns.find((message) => message.id === messageId);
    if (found === undefined) throw new ClaudeMessageNotFound(`Claude message '${messageId}' was not found.`);
    return found;
  }

  async prompt(input: {
    readonly messageId: string;
    readonly text: string;
    readonly delivery?: 'queue' | 'steer';
    readonly signal?: AbortSignal;
    readonly resume?: boolean;
  }): Promise<{ readonly id: string; readonly sessionID: string }> {
    if (this.#child !== undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The Claude turn is already running.',
        'claude_turn_busy'
      );
    }
    const preparation = this.#options.preparation;
    const found = await findClaudeSession(this.#options.configDir, this.nativeSessionId);
    const resumeIntent = input.resume === true || this.#resumeIntent();
    if (resumeIntent && found === undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The recorded Claude transcript is missing; no new session will be created.',
        'session_reconcile_not_found'
      );
    }
    const args = [
      ...claudeTurnArgs.common,
      '--model', preparation.model.modelId,
      ...(exactEffort(preparation) === undefined ? [] : ['--effort', exactEffort(preparation)!]),
      ...(this.#options.instructions === undefined
        ? []
        : ['--append-system-prompt', this.#options.instructions]),
      ...(resumeIntent
        ? ['--resume', this.nativeSessionId]
        : ['--session-id', this.nativeSessionId])
    ];
    const child = (this.#options.spawner ?? defaultSpawner()).spawn(
      this.#options.executablePath,
      args,
      { env: { ...this.#options.environment }, cwd: preparation.workspaceDirectory }
    );
    this.#child = child;
    const user: NativeSessionMessage = {
      id: input.messageId,
      type: 'user',
      text: input.text,
      content: [{ type: 'text', text: input.text }],
      time: { created: Date.now() }
    };
    this.#turns = [user];
    this.#ensureStarted();
    if (child.stdin === undefined) {
      this.#finish('failed', 'claude_stdin_unavailable');
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The Claude launcher did not provide an owned stdin lane.',
        'claude_stdin_unavailable'
      );
    }
    this.#stdin = child.stdin;
    this.#stdin.write(
      `${JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'text', text: input.text }]
        }
      })}\n`
    );
    this.#read(child);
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
      'Claude approvals are not implemented in this build.',
      'claude_approvals_unsupported'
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
      await this.#closeChild();
    }
  }

  async interrupt(): Promise<{ readonly interrupted: boolean }> {
    if (this.#child === undefined || this.#closed || this.#stdin === undefined) {
      return { interrupted: false };
    }
    if (this.#interruptRequestId !== undefined) {
      return { interrupted: this.#interruptAcknowledged };
    }
    const requestId = `workbench-interrupt-${randomUUID()}`;
    this.#interruptRequestId = requestId;
    let settle: (value: boolean) => void = () => undefined;
    const confirmed = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    this.#interruptWaiter = (value) => {
      this.#interruptWaiter = undefined;
      settle(value);
    };
    const timer = setTimeout(() => {
      if (this.#interruptWaiter !== undefined) {
        this.#interruptWaiter = undefined;
        this.#interruptRequestId = undefined;
        settle(false);
      }
    }, 5_000);
    timer.unref?.();
    this.#stdin.write(`${JSON.stringify({
      type: 'control_request',
      request_id: requestId,
      request: { subtype: 'interrupt' }
    })}\n`);
    const result = await confirmed;
    clearTimeout(timer);
    if (!result) {
      this.#interruptRequestId = undefined;
      return { interrupted: false };
    }
    return { interrupted: true };
  }

  async rebind(input: {
    readonly model: ModelSelection;
    readonly agentId: string;
    readonly preparationId: string;
    readonly snapshotHash: string;
    readonly directory: string;
  }): Promise<void> {
    const file = await findClaudeSession(this.#options.configDir, this.nativeSessionId);
    if (file === undefined) {
      throw new ClaudeSessionNotFound(`Claude session '${this.nativeSessionId}' was not found.`);
    }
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

  #read(child: RuntimeChildProcess): void {
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${String(chunk)}`.slice(-8 * 1024); });
    this.#lineReader = createInterface({ input: child.stdout });
    this.#lineReader.on('line', (line) => {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      this.#onMessage(parsed);
    });
    child.on('exit', (code, signal) => {
      if (this.#closed) return;
      if (this.#exitTimer !== undefined) {
        clearTimeout(this.#exitTimer);
        this.#exitTimer = undefined;
      }
      if (this.#pendingTerminal !== undefined) {
        const pending = this.#pendingTerminal;
        this.#pendingTerminal = undefined;
        this.#finish(pending.state, pending.reason);
        return;
      }
      if (this.#interruptAcknowledged) {
        this.#finish('failed', 'claude_interrupt_unconfirmed');
        return;
      }
      this.#finish('failed', stderr.trim() || `claude_exit_${code ?? signal ?? 'unknown'}`);
    });
    child.on('error', () => {
      if (!this.#closed) this.#finish('failed', 'claude_process_error');
    });
  }

  #onMessage(message: Record<string, unknown>): void {
    const type = optionalString(message.type);
    if (type === 'control_response') {
      const envelope = record(message.response);
      const requestId = optionalString(envelope?.request_id);
      if (requestId !== undefined && requestId === this.#interruptRequestId) {
        if (optionalString(envelope?.subtype) === 'success') {
          this.#interruptAcknowledged = true;
          this.#interruptWaiter?.(true);
          this.#interruptTimer = setTimeout(() => {
            if (!this.#closed) {
              this.#finish('failed', 'claude_interrupt_unconfirmed');
              void this.#closeChild(true);
            }
          }, 10_000);
          this.#interruptTimer.unref?.();
        } else {
          this.#interruptRequestId = undefined;
          this.#interruptWaiter?.(false);
        }
      }
      return;
    }
    if (this.#closed) return;
    if (type === 'system') {
      this.#ensureStarted();
      return;
    }
    if (type === 'assistant') {
      const payload = record(message.message);
      if (payload === undefined) return;
      const id = optionalString(message.uuid) ?? optionalString(payload.id) ?? `assistant_${Date.now()}`;
      const content = Array.isArray(payload.content) ? payload.content : [];
      let text = '';
      for (const raw of content) {
        const block = record(raw);
        if (block?.type === 'text' && typeof block.text === 'string') text += block.text;
      }
      if (text === '') return;
      if (payload.model === '<synthetic>') return;
      this.#ensureStarted();
      this.#assistantText.set(id, `${this.#assistantText.get(id) ?? ''}${text}`);
      const model = optionalString(payload.model);
      const reportedEffort = optionalString(payload.thinkingLevel);
      const assistant: NativeSessionMessage = {
        id,
        type: 'assistant',
        text: this.#assistantText.get(id) ?? '',
        content: [{ type: 'text', text: this.#assistantText.get(id) ?? '' }],
        model: {
          providerID: 'anthropic',
          id: model ?? this.#options.preparation.model.modelId,
          ...(reportedEffort === undefined ? {} : { variant: reportedEffort })
        },
        modelSource: model === undefined ? 'configured' : 'reported'
      };
      this.#assistantMessages.set(id, assistant);
      this.#turns.push(assistant);
      this.#push({
        type: 'session.text.delta',
        created: Date.now(),
        data: {
          sessionID: this.nativeSessionId,
          assistantMessageID: id,
          delta: text,
          ordinal: 0
        }
      });
      return;
    }
    if (type === 'result') {
      this.#closeStdin();
      if (this.#interruptTimer !== undefined) {
        clearTimeout(this.#interruptTimer);
        this.#interruptTimer = undefined;
      }
      const isError = message.is_error === true;
      const resultText = optionalString(message.result);
      const terminal = optionalString(message.terminal_reason);
      if (!isError && resultText !== undefined && this.#assistantMessages.size === 0) {
        this.#ensureStarted();
        const id = `result_${Date.now()}`;
        const assistant: NativeSessionMessage = {
          id,
          type: 'assistant',
          text: resultText,
          content: [{ type: 'text', text: resultText }],
          model: {
            providerID: 'anthropic',
            id: this.#options.preparation.model.modelId
          },
          modelSource: 'configured'
        };
        this.#assistantMessages.set(id, assistant);
        this.#turns.push(assistant);
        this.#push({
          type: 'session.text.delta',
          created: Date.now(),
          data: { sessionID: this.nativeSessionId, assistantMessageID: id, delta: resultText, ordinal: 0 }
        });
      }
      const pending = this.#interruptAcknowledged && isError
        ? { state: 'interrupted' as const, reason: 'user' }
        : isError || (terminal !== undefined && terminal !== 'completed')
          ? { state: 'failed' as const, reason: resultText ?? terminal ?? 'native_failed' }
          : { state: 'succeeded' as const, reason: 'native_succeeded' };
      this.#pendingTerminal = pending;
      this.#exitTimer = setTimeout(() => {
        if (this.#pendingTerminal === undefined || this.#closed) return;
        if (this.#pendingTerminal.state === 'interrupted') {
          this.#finish('failed', 'claude_interrupt_unconfirmed');
        } else {
          this.#finish(this.#pendingTerminal.state, this.#pendingTerminal.reason);
        }
        void this.#closeChild(true);
      }, 5_000);
      this.#exitTimer.unref?.();
      this.#closeStdin();
      return;
    }
  }

  #finish(state: 'succeeded' | 'failed' | 'interrupted', reason: string): void {
    if (this.#closed) return;
    this.#closeStdin();
    if (this.#interruptTimer !== undefined) {
      clearTimeout(this.#interruptTimer);
      this.#interruptTimer = undefined;
    }
    if (this.#exitTimer !== undefined) {
      clearTimeout(this.#exitTimer);
      this.#exitTimer = undefined;
    }
    this.#pendingTerminal = undefined;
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
    this.#closed = true;
    this.#wake();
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
  async #terminate(reason: string): Promise<void> {
    if (this.#closed) return;
    this.#finish('failed', reason);
    await this.#closeChild(true);
  }
  #closeStdin(): void {
    const stdin = this.#stdin;
    this.#stdin = undefined;
    try { stdin?.end(); } catch { /* already closed */ }
  }

  async #closeChild(force = false): Promise<void> {
    this.#closeStdin();
    this.#lineReader?.close();
    this.#lineReader = undefined;
    const child = this.#child;
    this.#child = undefined;
    if (child === undefined) return;
    try {
      child.stdin?.end();
    } catch { /* already closed */ }
    if (!force) {
      const exited = await Promise.race([
        new Promise<boolean>((resolve) => child.on('exit', () => resolve(true))),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2_000))
      ]);
      if (exited) return;
    }
    try { child.kill('SIGKILL'); } catch { /* gone */ }
  }
}

function defaultSpawner(): RuntimeProcessSpawner {
  return {
    spawn(command, args, options) {
      return spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ['pipe', 'pipe', 'pipe']
      });
    }
  };
}

export interface ClaudeNativeServiceOptions {
  readonly store: RuntimeStore;
  readonly runtimeId: string;
  readonly dataRoot: string;
  readonly claudeConfigDirectory?: string;
  readonly claudeEnvironment?: Readonly<Record<string, string>>;
  readonly processSpawner?: RuntimeProcessSpawner;
  readonly authorizer: RuntimeAuthorizer;
  readonly now?: () => string;
  readonly idFactory?: () => string;
}

export class ClaudeNativeService implements RuntimeNativeSessionService, NativeExecutionPortProvider {
  readonly #options: ClaudeNativeServiceOptions;
  readonly #now: () => string;
  readonly #idFactory: () => string;

  constructor(options: ClaudeNativeServiceOptions) {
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
      throw new RuntimeModuleError('runtime_unavailable', 'An explicit model is required before Claude preparation.', 'missing_model');
    }
    if (request.settings.authSource !== 'native_current') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Claude native execution requires the native-current auth source.',
        'claude_workbench_credential_unsupported'
      );
    }
    if ((request.settings.credentialIds ?? []).length > 0) {
      throw new RuntimeModuleError('runtime_unavailable', 'Claude native preparation cannot use a Workbench credential.', 'auth_source_conflict');
    }
    if (request.settings.skills.length > 0 || request.settings.mcp.length > 0) {
      throw new RuntimeModuleError('runtime_unavailable', 'Claude resources are not implemented in this build.', 'claude_resources_unsupported');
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
    const configDir = this.#configDir();
    await assertConfigDir(
      configDir,
      claudeAuthEnvironmentPresent(this.#options.claudeEnvironment)
    );
    await fs.mkdir(this.#options.dataRoot, { recursive: true, mode: 0o700 });
    const statusRoot = await fs.mkdtemp(path.join(this.#options.dataRoot, 'claude-prepare-'));
    let account;
    let catalog;
    try {
      const env = this.#environment(configDir);
      account = await readClaudeAccount({
        executablePath: installation.executablePath,
        cwd: statusRoot,
        env,
        ...(this.#options.processSpawner === undefined ? {} : { spawner: this.#options.processSpawner })
      });
      catalog = await listClaudeModels({
        executablePath: installation.executablePath,
        cwd: statusRoot,
        env,
        ...(this.#options.processSpawner === undefined ? {} : { spawner: this.#options.processSpawner })
      });
    } finally {
      await fs.rm(statusRoot, { recursive: true, force: true }).catch(() => undefined);
    }
    if (account.status !== 'present') {
      throw new RuntimeModuleError('runtime_unavailable', 'The selected Claude installation has no usable native account.', 'claude_account_unavailable');
    }
    const selected = catalog.models.find((entry) => entry.modelId === model.modelId);
    if (catalog.source !== 'live' || selected === undefined) {
      throw new RuntimeModuleError('runtime_unavailable', 'The selected model is not in this Claude installation catalog.', 'claude_model_unavailable');
    }
    const effort = request.settings.thinking?.variant ?? model.variant;
    if (effort !== undefined && (selected.efforts === undefined || !selected.efforts.includes(effort))) {
      throw new RuntimeModuleError('runtime_unavailable', 'The selected effort is not supported by this Claude model.', 'claude_effort_unsupported');
    }
    const preparationId = this.#idFactory();
    const agentId = agentIdFor(request.scopeId);
    const snapshotHash = hash({
      runtimeId: request.runtimeId,
      runtimeVersion: installation.version,
      scopeId: request.scopeId,
      settings: request.settings,
      authSource: 'native_current',
      model: { ...model, ...(effort === undefined ? {} : { variant: effort }) },
      configDir,
      agentId
    });
    const configPath = path.join(this.#options.dataRoot, 'claude-preparations', preparationId);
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
      processId: `claude:${preparationId}`,
      agentId,
      model: { ...model, ...(effort === undefined ? {} : { variant: effort }) },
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
      model: { ...model, ...(effort === undefined ? {} : { variant: effort }) },
      agentId,
      workspaceDirectory,
      status: 'ready'
    };
  }

  async createSession(input: { readonly preparationId: string; readonly title?: string }): Promise<RuntimeNativeSession> {
    const preparation = this.#preparation(input.preparationId);
    assertExecutionSupported(this.#installation());
    const nativeSessionId = this.#idFactory();
    const createdAt = this.#now();
    const title = input.title?.trim() || `workbench-${preparation.scopeId.slice(0, 8)}`;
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
    const file = await findClaudeSession(this.#configDir(), row.nativeSessionId);
    if (file === undefined) {
      if (row.state !== 'unverified') {
        throw new RuntimeModuleError('runtime_not_found', 'The Claude session was not found.', 'session_reconcile_not_found');
      }
      return this.#sessionFromRow(row);
    }
    this.#options.store.updateSessionState(row.nativeSessionId, 'ready');
    return this.#sessionFromRow({ ...row, state: 'ready' });
  }

  async reconcileSession(reference: string | { readonly runtimeId: string; readonly sessionId: string }): Promise<RuntimeNativeSession> {
    try {
      return await this.getSession(reference);
    } catch (error) {
      if (error instanceof RuntimeModuleError) throw error;
      throw new RuntimeModuleError('runtime_unavailable', 'The Claude session could not be reconciled.', 'session_reconcile_failed');
    }
  }

  async moveSession(): Promise<RuntimeNativeSession> {
    throw new RuntimeModuleError('runtime_unavailable', 'Claude session moves are not supported in this build.', 'claude_session_move_unsupported');
  }

  async getPermissions(): Promise<RuntimeSessionPermissionPolicy> {
    throw new RuntimeModuleError('runtime_unavailable', 'Claude permissions are not implemented in this build.', 'claude_permissions_unsupported');
  }
  async updatePermissions(
    _reference: string | { readonly runtimeId: string; readonly sessionId: string },
    _request: RuntimeSessionPermissionUpdate
  ): Promise<RuntimeSessionPermissionReceipt> {
    throw new RuntimeModuleError('runtime_unavailable', 'Claude permissions are not implemented in this build.', 'claude_permissions_unsupported');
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
    const catalog = await listClaudeModels({
      executablePath: installation.executablePath,
      cwd: accessibleWorkspace(request.workspaceDirectory),
      env: this.#environment(this.#configDir()),
      ...(this.#options.processSpawner === undefined ? {} : { spawner: this.#options.processSpawner })
    });
    const selected = request.modelId === undefined
      ? undefined
      : catalog.models.find((model) => model.modelId === request.modelId);
    const matchesProvider =
      request.providerId === undefined || request.providerId === 'anthropic' || request.providerId === '';
    return {
      contractVersion: 'workbench.v1',
      runtimeId: request.runtimeId,
      checkedAt: this.#now(),
      status: catalog.source === 'live' ? 'observed' : 'unconfirmed',
      providers: [{ providerId: 'anthropic', name: 'Anthropic', activation: 'native_current' }],
      models: catalog.models.map((model) => ({
        providerId: 'anthropic',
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
                providerId: request.providerId ?? 'anthropic',
                modelId: request.modelId,
                ...(request.variant === undefined ? {} : { variant: request.variant })
              },
              status:
                !matchesProvider || selected === undefined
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
      throw new RuntimeModuleError('runtime_not_found', 'The owned Claude Session was not found.', 'session_not_found');
    }
    const preparation = this.#preparation(preparationId);
    if (row.runtimeId !== preparation.runtimeId || row.scopeId !== preparation.scopeId) {
      throw new RuntimeModuleError('runtime_unavailable', 'The preparation does not belong to the Session scope.', 'preparation_scope_mismatch');
    }
    const installation = this.#installation();
    assertExecutionSupported(installation);
    const instructions = await this.#readInstructions(preparation);
    return new ClaudeExecutionPort({
      store: this.#options.store,
      row,
      preparation,
      executablePath: installation.executablePath,
      configDir: this.#configDir(),
      environment: this.#environment(this.#configDir()),
      ...(instructions === undefined ? {} : { instructions }),
      ...(this.#options.processSpawner === undefined ? {} : { spawner: this.#options.processSpawner }),
      now: this.#now
    });
  }

  async openRecoveryPort(): Promise<NativeRecoveryPort> {
    assertExecutionSupported(this.#installation());
    throw new RuntimeModuleError('runtime_unavailable', 'Claude recovery is not implemented in this build.', 'claude_recovery_unsupported');
  }
  async dispose(): Promise<void> {
    // Each turn owns and closes its CLI process.
  }

  #configDir(): string {
    const value = this.#options.claudeConfigDirectory ?? defaultClaudeConfigDir();
    if (!path.isAbsolute(value)) {
      throw new RuntimeModuleError('runtime_unavailable', 'CLAUDE_CONFIG_DIR must be absolute for native execution.', 'claude_config_dir_invalid');
    }
    return value;
  }
  #environment(configDir: string): Record<string, string> {
    const extra: Record<string, string> = { ...(this.#options.claudeEnvironment ?? {}) };
    for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'] as const) {
      if (extra[key] !== undefined) continue;
      const hostValue = process.env[key];
      if (hostValue !== undefined && hostValue !== '') extra[key] = hostValue;
    }
    return claudeEnvironment({ configDir, ...(Object.keys(extra).length === 0 ? {} : { extra }) });
  }
  #installation() {
    const installation = this.#options.store.getInstallation(this.#options.runtimeId);
    if (!installation) throw new RuntimeModuleError('runtime_not_found', 'The runtime installation is not registered.', 'runtime_not_registered');
    if (installation.kind !== 'claude') {
      throw new RuntimeModuleError('runtime_unavailable', `Runtime kind '${installation.kind}' is not Claude.`, 'unsupported_runtime_kind');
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
    const row = this.#options.store.getSession(nativeSessionId);
    if (row === undefined) throw new RuntimeModuleError('runtime_not_found', 'The owned Claude Session was not found.', 'session_not_found');
    if (typeof reference !== 'string' && reference.runtimeId !== row.runtimeId) {
      throw new RuntimeModuleError('runtime_unavailable', 'The Claude Session belongs to a different runtime.', 'session_runtime_mismatch');
    }
    if (row.runtimeId !== this.#options.runtimeId) {
      throw new RuntimeModuleError('runtime_unavailable', 'The Claude Session belongs to a different runtime.', 'session_runtime_mismatch');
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

async function assertConfigDir(configDir: string, allowCreate: boolean): Promise<void> {
  try {
    const info = await fs.stat(configDir);
    if (!info.isDirectory()) throw new Error('not a directory');
    await fs.access(configDir, fs.constants.R_OK | fs.constants.W_OK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' && allowCreate) {
      try {
        await fs.mkdir(configDir, { recursive: true, mode: 0o700 });
        return;
      } catch {
        /* fall through to the typed unavailable error */
      }
    }
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'The selected Claude native profile is unavailable.',
      'claude_config_unavailable'
    );
  }
}

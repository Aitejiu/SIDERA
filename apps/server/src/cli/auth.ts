import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { CatalogModule } from '@sidera/catalog';
import type {
  ChatCallerEnvironmentContext,
  ChatCallerEnvironmentInjection,
  ChatCallerEnvironmentProvider,
  ChatModule,
  ChatSummary
} from '@sidera/chat';
import type { ExecutionPermissionMode, NativeSessionRef, RuntimeModule } from '@sidera/runtime';

import {
  assertNoSymlinkAtPath,
  cliBinDirPath,
  cliWrapperPath,
  ensureSecureDirectory,
  isLoopbackHttpUrl
} from './endpoint.js';

const SHARED_SESSION_RUNTIME_KINDS: ReadonlySet<string> = new Set(['antigravity', 'opencode']);
const DEFAULT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const TOKEN_REUSE_MIN_REMAINING_MS = 60 * 60 * 1000;
const SHARED_LEASE_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_IDEMPOTENCY_ENTRIES = 512;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface CliCallerTokenPayload {
  readonly v: 1;
  readonly mode: 'local_owner' | 'agent_session';
  readonly chatId?: string;
  readonly roleId?: string;
  readonly parentChatId?: string;
  readonly nativeSessionId?: string;
  readonly workspaceDirectory?: string;
  readonly dispatchId?: string;
  readonly orchestrationDepth: number;
  readonly issuedAt: number;
  readonly expiresAt?: number;
}

export type AuthenticatedCliCaller =
  | {
      readonly mode: 'local_owner';
      readonly orchestrationDepth: 0;
    }
  | {
      readonly mode: 'agent_session';
      readonly chatId: string;
      readonly roleId?: string;
      readonly parentChatId?: string;
      readonly nativeSessionId?: string;
      readonly workspaceDirectory?: string;
      readonly dispatchId?: string;
      readonly orchestrationDepth: number;
      readonly issuedAt: number;
      readonly expiresAt?: number;
    };

export interface CliChatOrchestrationMeta {
  readonly dispatchId?: string;
  readonly orchestrationDepth: number;
}

export type CliChatOrchestrationResolver = (
  chatId: string
) => CliChatOrchestrationMeta | undefined;

export interface CliTurnInstructionsResult {
  readonly appendInstructions?: string;
  readonly sessionEnvironment?: Readonly<Record<string, string>>;
}

export type CliTurnInstructionsResolver = (
  context: ChatCallerEnvironmentContext & {
    readonly dispatchId?: string;
    readonly orchestrationDepth: number;
  }
) =>
  | string
  | CliTurnInstructionsResult
  | undefined
  | Promise<string | CliTurnInstructionsResult | undefined>;

export interface SharedCallerLeaseDocument {
  readonly v: 1;
  readonly baseUrl: string;
  readonly token: string;
  readonly chatId: string;
  readonly roleId: string;
  readonly parentChatId?: string;
  readonly workspaceDirectory: string;
  readonly nativeSessionId: string;
  readonly dispatchId?: string;
  readonly orchestrationDepth: number;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

export class CliHttpError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'CliHttpError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function stableHashPayload(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex');
}

function safeEqualUtf8(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function sharedLeaseFilename(nativeSessionId: string): string {
  const digest = createHash('sha256').update(nativeSessionId, 'utf8').digest('hex');
  return `${digest}.json`;
}

export function callerLeasesDirPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'caller-leases');
}

interface PendingChatTurnContext {
  readonly chatId: string;
  readonly roleId: string;
  readonly parentChatId?: string;
  readonly workspaceDirectory: string;
  readonly runtimeId: string;
  readonly runtimeKind?: string;
  readonly isShared: boolean;
  readonly dispatchId?: string;
  readonly orchestrationDepth: number;
}

interface StoredIdempotencyEntry {
  readonly requestHash: string;
  readonly statusCode: number;
  readonly body: unknown;
}

export interface CliAuthManagerOptions {
  readonly dataDir: string;
  readonly baseUrl?: string;
  readonly localCliToken?: string;
  readonly runtime?: RuntimeModule;
  readonly chat?: ChatModule;
  readonly catalog?: CatalogModule;
  readonly now?: () => number;
}

/**
 * Owns CLI caller identity minting/verification, Mode B `caller-leases`,
 * orchestration depth tracking, and bounded CLI idempotency caching.
 */
export class CliAuthManager {
  readonly #dataDir: string;
  readonly #hmacSecret: Buffer;
  readonly #localCliToken: string;
  readonly #now: () => number;
  #baseUrl: string;
  readonly #runtimeKindById = new Map<string, string>();
  readonly #pendingContextByChatId = new Map<string, PendingChatTurnContext>();
  readonly #modeATokensByChatId = new Map<
    string,
    {
      readonly key: string;
      readonly token: string;
      readonly issuedAt: number;
      readonly expiresAt: number;
    }
  >();
  readonly #leaseFilesByChatId = new Map<string, Set<string>>();
  readonly #revokedAtByChatId = new Map<string, number>();
  readonly #depthByChatId = new Map<string, number>();
  readonly #dispatchIdByChatId = new Map<string, string>();
  readonly #idempotency = new Map<string, StoredIdempotencyEntry>();
  readonly #callerEnvironmentProvider: ChatCallerEnvironmentProvider;
  #orchestrationResolver: CliChatOrchestrationResolver | undefined;
  #turnInstructionsResolver: CliTurnInstructionsResolver | undefined;
  #runtime: RuntimeModule | undefined;
  #chat: ChatModule | undefined;
  #catalog: CatalogModule | undefined;

  constructor(options: CliAuthManagerOptions) {
    this.#dataDir = path.resolve(options.dataDir);
    this.#hmacSecret = randomBytes(32);
    this.#localCliToken = options.localCliToken ?? randomBytes(32).toString('base64url');
    this.#runtime = options.runtime;
    this.#chat = options.chat;
    this.#catalog = options.catalog;
    this.#now = options.now ?? Date.now;
    this.#baseUrl = options.baseUrl ?? 'http://127.0.0.1:0';

    this.#callerEnvironmentProvider = {
      resolveTurnEnvironment: (ctx) => this.#resolveTurnEnvironment(ctx),
      bindNativeSession: (input) => this.#bindNativeSession(input),
      revokeChat: (chatId) => this.revokeChat(chatId)
    };
  }

  get localCliToken(): string {
    return this.#localCliToken;
  }

  get dataDir(): string {
    return this.#dataDir;
  }

  get baseUrl(): string {
    return this.#baseUrl;
  }

  get callerEnvironmentProvider(): ChatCallerEnvironmentProvider {
    return this.#callerEnvironmentProvider;
  }

  setBaseUrl(baseUrl: string): void {
    if (!isLoopbackHttpUrl(baseUrl)) {
      throw new Error(`Refusing non-loopback CLI baseUrl: ${baseUrl}`);
    }
    this.#baseUrl = baseUrl;
  }

  attachModules(modules: {
    readonly runtime?: RuntimeModule;
    readonly chat?: ChatModule;
    readonly catalog?: CatalogModule;
  }): void {
    if (modules.runtime !== undefined) this.#runtime = modules.runtime;
    if (modules.chat !== undefined) this.#chat = modules.chat;
    if (modules.catalog !== undefined) this.#catalog = modules.catalog;
  }

  attachOrchestrationResolver(resolver: CliChatOrchestrationResolver): void {
    this.#orchestrationResolver = resolver;
  }

  attachTurnInstructionsResolver(resolver: CliTurnInstructionsResolver): void {
    this.#turnInstructionsResolver = resolver;
  }

  setChatOrchestrationDepth(chatId: string, depth: number, dispatchId?: string): void {
    if (UUID_PATTERN.test(chatId) && Number.isInteger(depth) && depth >= 0) {
      this.#depthByChatId.set(chatId, depth);
      if (dispatchId !== undefined && dispatchId.trim() !== '') {
        this.#dispatchIdByChatId.set(chatId, dispatchId.trim());
      }
    }
  }

  getChatOrchestrationDepth(chatId: string): number {
    return (
      this.#depthByChatId.get(chatId) ??
      this.#orchestrationResolver?.(chatId)?.orchestrationDepth ??
      0
    );
  }

  getChatDispatchId(chatId: string): string | undefined {
    return (
      this.#dispatchIdByChatId.get(chatId) ??
      this.#orchestrationResolver?.(chatId)?.dispatchId
    );
  }

  mintAgentSessionToken(input: {
    readonly chatId: string;
    readonly roleId?: string;
    readonly parentChatId?: string;
    readonly nativeSessionId?: string;
    readonly workspaceDirectory?: string;
    readonly dispatchId?: string;
    readonly orchestrationDepth?: number;
    readonly ttlMs?: number;
  }): string {
    const issuedAt = this.#now();
    const ttlMs = input.ttlMs ?? DEFAULT_TOKEN_TTL_MS;
    const payload: CliCallerTokenPayload = {
      v: 1,
      mode: 'agent_session',
      chatId: input.chatId,
      ...(input.roleId === undefined ? {} : { roleId: input.roleId }),
      ...(input.parentChatId === undefined ? {} : { parentChatId: input.parentChatId }),
      ...(input.nativeSessionId === undefined ? {} : { nativeSessionId: input.nativeSessionId }),
      ...(input.workspaceDirectory === undefined
        ? {}
        : { workspaceDirectory: input.workspaceDirectory }),
      ...(input.dispatchId === undefined ? {} : { dispatchId: input.dispatchId }),
      orchestrationDepth: input.orchestrationDepth ?? this.getChatOrchestrationDepth(input.chatId),
      issuedAt,
      expiresAt: issuedAt + ttlMs
    };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = createHmac('sha256', this.#hmacSecret).update(encoded).digest('base64url');
    return `sidera-v1.${encoded}.${sig}`;
  }

  verifyAgentSessionToken(token: string): AuthenticatedCliCaller | undefined {
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'sidera-v1') return undefined;
    const [, encoded, sig] = parts;
    if (!encoded || !sig) return undefined;
    const expectedSig = createHmac('sha256', this.#hmacSecret).update(encoded).digest('base64url');
    if (!safeEqualUtf8(sig, expectedSig)) return undefined;

    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as unknown;
    } catch {
      return undefined;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    if (
      record.v !== 1 ||
      record.mode !== 'agent_session' ||
      typeof record.chatId !== 'string' ||
      !UUID_PATTERN.test(record.chatId) ||
      typeof record.orchestrationDepth !== 'number' ||
      !Number.isInteger(record.orchestrationDepth) ||
      record.orchestrationDepth < 0 ||
      typeof record.issuedAt !== 'number'
    ) {
      return undefined;
    }
    if (record.expiresAt !== undefined) {
      if (typeof record.expiresAt !== 'number' || this.#now() > record.expiresAt) {
        return undefined;
      }
    }
    const revokedAt = this.#revokedAtByChatId.get(record.chatId);
    if (revokedAt !== undefined && record.issuedAt <= revokedAt) {
      return undefined;
    }
    return {
      mode: 'agent_session',
      chatId: record.chatId,
      ...(typeof record.roleId === 'string' ? { roleId: record.roleId } : {}),
      ...(typeof record.parentChatId === 'string' ? { parentChatId: record.parentChatId } : {}),
      ...(typeof record.nativeSessionId === 'string'
        ? { nativeSessionId: record.nativeSessionId }
        : {}),
      ...(typeof record.workspaceDirectory === 'string'
        ? { workspaceDirectory: record.workspaceDirectory }
        : {}),
      ...(typeof record.dispatchId === 'string' ? { dispatchId: record.dispatchId } : {}),
      orchestrationDepth: record.orchestrationDepth,
      issuedAt: record.issuedAt,
      ...(typeof record.expiresAt === 'number' ? { expiresAt: record.expiresAt } : {})
    };
  }

  authenticateHeaderToken(rawHeader: string | string[] | undefined): AuthenticatedCliCaller {
    const token =
      typeof rawHeader === 'string'
        ? rawHeader.trim()
        : Array.isArray(rawHeader) && typeof rawHeader[0] === 'string'
          ? rawHeader[0].trim()
          : '';
    if (token === '') {
      throw new CliHttpError(401, 'cli_unauthorized', 'Missing x-sidera-cli-token header.');
    }
    if (safeEqualUtf8(token, this.#localCliToken)) {
      return { mode: 'local_owner', orchestrationDepth: 0 };
    }
    const agent = this.verifyAgentSessionToken(token);
    if (agent === undefined) {
      throw new CliHttpError(401, 'cli_unauthorized', 'Invalid or expired CLI caller token.');
    }
    return agent;
  }

  async resolveEffectivePermissionMode(
    caller: AuthenticatedCliCaller
  ): Promise<ExecutionPermissionMode | undefined> {
    if (caller.mode !== 'agent_session') return 'full-access';
    if (this.#chat === undefined || this.#catalog === undefined) return undefined;
    let chatSummary: ChatSummary;
    try {
      chatSummary = await this.#chat.service.read(caller.chatId);
    } catch {
      return undefined;
    }
    if (chatSummary.settings.permissionMode !== undefined) {
      return chatSummary.settings.permissionMode;
    }
    try {
      const role = await this.#catalog.service.getRole({ roleId: chatSummary.roleId });
      const resolved = await this.#catalog.service.resolveExecution({
        roleRef: { roleId: role.roleId, revision: role.revision },
        ...(Object.keys(chatSummary.settings).length === 0 ? {} : { overrides: chatSummary.settings })
      });
      return resolved.settings.permissionMode;
    } catch {
      return undefined;
    }
  }

  async assertCallerActiveAndPlanGate(
    caller: AuthenticatedCliCaller,
    planAllowed: boolean
  ): Promise<ExecutionPermissionMode | undefined> {
    if (caller.mode === 'local_owner') return 'full-access';
    if (this.#chat !== undefined) {
      let summary: ChatSummary;
      try {
        summary = await this.#chat.service.read(caller.chatId);
      } catch {
        throw new CliHttpError(401, 'cli_unauthorized', 'Caller chat no longer exists.');
      }
      if (summary.status === 'archived') {
        throw new CliHttpError(403, 'cli_caller_revoked', 'Archived caller chat cannot access CLI.');
      }
    }
    const mode = await this.resolveEffectivePermissionMode(caller);
    if (!planAllowed && mode === 'plan') {
      throw new CliHttpError(
        403,
        'cli_plan_mode_readonly',
        'Mutating CLI commands are forbidden while chat permissionMode is "plan".'
      );
    }
    return mode;
  }

  async assertChatScope(caller: AuthenticatedCliCaller, targetChatId: string): Promise<ChatSummary> {
    if (!UUID_PATTERN.test(targetChatId)) {
      throw new CliHttpError(400, 'invalid_request', "'chatId' must be a valid UUID.");
    }
    if (this.#chat === undefined) {
      throw new CliHttpError(503, 'chat_unavailable', 'Chat module is not available.');
    }
    if (caller.mode === 'agent_session' && targetChatId !== caller.chatId) {
      let target: ChatSummary;
      try {
        target = await this.#chat.service.read(targetChatId);
      } catch {
        throw new CliHttpError(
          403,
          'cli_caller_scope_denied',
          'Caller cannot access chats outside its own session or direct children.'
        );
      }
      if (target.parentChatId !== caller.chatId) {
        throw new CliHttpError(
          403,
          'cli_caller_scope_denied',
          'Caller cannot access chats outside its own session or direct children.'
        );
      }
      return target;
    }
    try {
      return await this.#chat.service.read(targetChatId);
    } catch {
      throw new CliHttpError(404, 'chat_not_found', `Chat '${targetChatId}' was not found.`);
    }
  }

  revokeChat(chatId: string): void {
    this.#revokedAtByChatId.set(chatId, this.#now());
    this.#pendingContextByChatId.delete(chatId);
    this.#modeATokensByChatId.delete(chatId);
    const paths = this.#leaseFilesByChatId.get(chatId);
    if (paths !== undefined) {
      for (const filePath of paths) {
        try {
          unlinkSync(filePath);
        } catch {
          // Ignore already removed lease files.
        }
      }
      this.#leaseFilesByChatId.delete(chatId);
    }
  }

  close(): void {
    for (const paths of this.#leaseFilesByChatId.values()) {
      for (const filePath of paths) {
        try {
          unlinkSync(filePath);
        } catch {
          // Ignore cleanup errors on shutdown.
        }
      }
    }
    this.#leaseFilesByChatId.clear();
    this.#pendingContextByChatId.clear();
    this.#modeATokensByChatId.clear();
  }

  lookupIdempotency(
    caller: AuthenticatedCliCaller,
    routeKey: string,
    operationId: string | undefined,
    payload: unknown
  ): { readonly statusCode: number; readonly body: unknown } | undefined {
    if (operationId === undefined) return undefined;
    const key = this.#idempotencyKey(caller, routeKey, operationId);
    const existing = this.#idempotency.get(key);
    if (existing === undefined) return undefined;
    const requestHash = stableHashPayload(payload);
    if (existing.requestHash !== requestHash) {
      throw new CliHttpError(
        409,
        'operation_conflict',
        'Idempotency operationId was reused with different parameters.'
      );
    }
    return { statusCode: existing.statusCode, body: existing.body };
  }

  saveIdempotency(
    caller: AuthenticatedCliCaller,
    routeKey: string,
    operationId: string | undefined,
    payload: unknown,
    statusCode: number,
    body: unknown
  ): void {
    if (operationId === undefined) return;
    if (this.#idempotency.size >= MAX_IDEMPOTENCY_ENTRIES) {
      const oldest = this.#idempotency.keys().next().value;
      if (oldest !== undefined) this.#idempotency.delete(oldest);
    }
    const key = this.#idempotencyKey(caller, routeKey, operationId);
    this.#idempotency.set(key, {
      requestHash: stableHashPayload(payload),
      statusCode,
      body
    });
  }

  #idempotencyKey(caller: AuthenticatedCliCaller, routeKey: string, operationId: string): string {
    const scope = caller.mode === 'local_owner' ? 'local' : `agent:${caller.chatId}`;
    return `${scope}:${routeKey}:${operationId}`;
  }

  async #resolveTurnEnvironment(
    ctx: ChatCallerEnvironmentContext
  ): Promise<ChatCallerEnvironmentInjection | undefined> {
    if (!isLoopbackHttpUrl(this.#baseUrl)) return undefined;
    let runtimeKind = this.#runtimeKindById.get(ctx.runtimeId);
    if (runtimeKind === undefined && this.#runtime !== undefined) {
      try {
        const described = await this.#runtime.installations.describe(ctx.runtimeId);
        runtimeKind = described.kind;
        this.#runtimeKindById.set(ctx.runtimeId, described.kind);
      } catch {
        runtimeKind = undefined;
      }
    }
    const isShared = runtimeKind !== undefined && SHARED_SESSION_RUNTIME_KINDS.has(runtimeKind);
    const resolvedMeta = this.#orchestrationResolver?.(ctx.chatId);
    const parentDepth =
      ctx.parentChatId === undefined ? undefined : this.getChatOrchestrationDepth(ctx.parentChatId);
    const existingDepth = this.#depthByChatId.get(ctx.chatId) ?? resolvedMeta?.orchestrationDepth;
    const orchestrationDepth =
      existingDepth ?? (parentDepth !== undefined ? parentDepth + 1 : ctx.parentChatId ? 1 : 0);
    const dispatchId = this.#dispatchIdByChatId.get(ctx.chatId) ?? resolvedMeta?.dispatchId;
    this.#depthByChatId.set(ctx.chatId, orchestrationDepth);
    if (dispatchId !== undefined) {
      this.#dispatchIdByChatId.set(ctx.chatId, dispatchId);
    }

    this.#pendingContextByChatId.set(ctx.chatId, {
      chatId: ctx.chatId,
      roleId: ctx.roleId,
      ...(ctx.parentChatId === undefined ? {} : { parentChatId: ctx.parentChatId }),
      workspaceDirectory: ctx.workspaceDirectory,
      runtimeId: ctx.runtimeId,
      ...(runtimeKind === undefined ? {} : { runtimeKind }),
      isShared,
      ...(dispatchId === undefined ? {} : { dispatchId }),
      orchestrationDepth
    });

    let extraAppendInstructions: string | undefined;
    let extraSessionEnv: Readonly<Record<string, string>> | undefined;
    if (this.#turnInstructionsResolver !== undefined) {
      try {
        const resolved = await this.#turnInstructionsResolver({
          ...ctx,
          ...(dispatchId === undefined ? {} : { dispatchId }),
          orchestrationDepth
        });
        if (typeof resolved === 'string') {
          const trimmed = resolved.trim();
          if (trimmed !== '') extraAppendInstructions = trimmed;
        } else if (resolved !== undefined) {
          const trimmed = resolved.appendInstructions?.trim();
          if (trimmed !== undefined && trimmed !== '') extraAppendInstructions = trimmed;
          if (resolved.sessionEnvironment !== undefined) {
            extraSessionEnv = resolved.sessionEnvironment;
          }
        }
      } catch {
        // Turn instruction resolver failures must never disrupt chat turn execution.
      }
    }

    const prependPath = [cliBinDirPath(this.#dataDir)];
    const sideraCli = cliWrapperPath(this.#dataDir);
    if (isShared) {
      let leasesDir: string;
      try {
        leasesDir = ensureSecureDirectory(
          callerLeasesDirPath(this.#dataDir),
          0o700,
          'caller-leases'
        );
      } catch {
        return undefined;
      }
      if (ctx.nativeSessionRef !== undefined) {
        this.#writeSharedLeaseFile({
          chatId: ctx.chatId,
          roleId: ctx.roleId,
          ...(ctx.parentChatId === undefined ? {} : { parentChatId: ctx.parentChatId }),
          workspaceDirectory: ctx.workspaceDirectory,
          ...(dispatchId === undefined ? {} : { dispatchId }),
          orchestrationDepth,
          nativeSessionId: ctx.nativeSessionRef.sessionId
        });
      }
      return {
        prependPath,
        sessionEnvironment: {
          ...(extraSessionEnv ?? {}),
          SIDERA_AGENT_MANAGED: '1',
          SIDERA_CLI: sideraCli,
          SIDERA_URL: this.#baseUrl,
          SIDERA_BASE_URL: this.#baseUrl,
          SIDERA_SHARED_CALLER_DIR: leasesDir
        },
        ...(extraAppendInstructions === undefined
          ? {}
          : { appendInstructions: extraAppendInstructions })
      };
    }

    const cacheKey = JSON.stringify([
      ctx.chatId,
      ctx.roleId,
      ctx.parentChatId ?? '',
      ctx.workspaceDirectory,
      dispatchId ?? '',
      orchestrationDepth,
      this.#baseUrl
    ]);
    const now = this.#now();
    const revokedAt = this.#revokedAtByChatId.get(ctx.chatId);
    const cached = this.#modeATokensByChatId.get(ctx.chatId);
    let token: string;
    if (
      cached !== undefined &&
      cached.key === cacheKey &&
      cached.expiresAt - now > TOKEN_REUSE_MIN_REMAINING_MS &&
      (revokedAt === undefined || cached.issuedAt > revokedAt)
    ) {
      token = cached.token;
    } else {
      token = this.mintAgentSessionToken({
        chatId: ctx.chatId,
        roleId: ctx.roleId,
        ...(ctx.parentChatId === undefined ? {} : { parentChatId: ctx.parentChatId }),
        workspaceDirectory: ctx.workspaceDirectory,
        ...(dispatchId === undefined ? {} : { dispatchId }),
        orchestrationDepth
      });
      this.#modeATokensByChatId.set(ctx.chatId, {
        key: cacheKey,
        token,
        issuedAt: now,
        expiresAt: now + DEFAULT_TOKEN_TTL_MS
      });
    }
    return {
      prependPath,
      sessionEnvironment: {
        ...(extraSessionEnv ?? {}),
        SIDERA_AGENT_MANAGED: '1',
        SIDERA_CLI: sideraCli,
        SIDERA_URL: this.#baseUrl,
        SIDERA_BASE_URL: this.#baseUrl,
        SIDERA_CHAT_ID: ctx.chatId,
        SIDERA_CALLER_CHAT_ID: ctx.chatId,
        SIDERA_ROLE_ID: ctx.roleId,
        SIDERA_CALLER_ROLE_ID: ctx.roleId,
        ...(dispatchId === undefined ? {} : { SIDERA_DISPATCH_ID: dispatchId }),
        SIDERA_ORCHESTRATION_DEPTH: String(orchestrationDepth),
        SIDERA_CALLER_TOKEN: token
      },
      ...(extraAppendInstructions === undefined
        ? {}
        : { appendInstructions: extraAppendInstructions })
    };
  }

  #bindNativeSession(input: {
    readonly chatId: string;
    readonly nativeSessionRef: NativeSessionRef;
  }): void {
    try {
      if (!isLoopbackHttpUrl(this.#baseUrl)) return;
      const pending = this.#pendingContextByChatId.get(input.chatId);
      const knownKind =
        pending?.runtimeKind ?? this.#runtimeKindById.get(input.nativeSessionRef.runtimeId);
      const isShared =
        pending?.isShared === true ||
        (knownKind !== undefined && SHARED_SESSION_RUNTIME_KINDS.has(knownKind));
      if (!isShared || pending === undefined) return;
      this.#writeSharedLeaseFile({
        chatId: pending.chatId,
        roleId: pending.roleId,
        ...(pending.parentChatId === undefined ? {} : { parentChatId: pending.parentChatId }),
        workspaceDirectory: pending.workspaceDirectory,
        ...(pending.dispatchId === undefined ? {} : { dispatchId: pending.dispatchId }),
        orchestrationDepth: pending.orchestrationDepth,
        nativeSessionId: input.nativeSessionRef.sessionId
      });
    } catch {
      // Shared caller lease failures must never disrupt chat turn state transitions.
    }
  }

  #writeSharedLeaseFile(input: {
    readonly chatId: string;
    readonly roleId: string;
    readonly parentChatId?: string;
    readonly workspaceDirectory: string;
    readonly dispatchId?: string;
    readonly orchestrationDepth: number;
    readonly nativeSessionId: string;
  }): void {
    let tmpPath: string | undefined;
    try {
      const leasesDir = ensureSecureDirectory(
        callerLeasesDirPath(this.#dataDir),
        0o700,
        'caller-leases'
      );
      const filename = sharedLeaseFilename(input.nativeSessionId);
      const leasePath = path.join(leasesDir, filename);
      assertNoSymlinkAtPath(leasePath, 'shared caller lease');

      const issuedAtMs = this.#now();
      const expiresAtMs = issuedAtMs + SHARED_LEASE_TTL_MS;
      const token = this.mintAgentSessionToken({
        chatId: input.chatId,
        roleId: input.roleId,
        ...(input.parentChatId === undefined ? {} : { parentChatId: input.parentChatId }),
        nativeSessionId: input.nativeSessionId,
        workspaceDirectory: input.workspaceDirectory,
        ...(input.dispatchId === undefined ? {} : { dispatchId: input.dispatchId }),
        orchestrationDepth: input.orchestrationDepth,
        ttlMs: SHARED_LEASE_TTL_MS
      });

      const doc: SharedCallerLeaseDocument = {
        v: 1,
        baseUrl: this.#baseUrl,
        token,
        chatId: input.chatId,
        roleId: input.roleId,
        ...(input.parentChatId === undefined ? {} : { parentChatId: input.parentChatId }),
        workspaceDirectory: input.workspaceDirectory,
        nativeSessionId: input.nativeSessionId,
        ...(input.dispatchId === undefined ? {} : { dispatchId: input.dispatchId }),
        orchestrationDepth: input.orchestrationDepth,
        issuedAt: new Date(issuedAtMs).toISOString(),
        expiresAt: new Date(expiresAtMs).toISOString()
      };

      tmpPath = path.join(
        leasesDir,
        `.${filename}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
      );
      mkdirSync(leasesDir, { recursive: true, mode: 0o700 });
      writeFileSync(tmpPath, `${JSON.stringify(doc, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx'
      });
      chmodSync(tmpPath, 0o600);
      assertNoSymlinkAtPath(leasePath, 'shared caller lease');
      renameSync(tmpPath, leasePath);
      chmodSync(leasePath, 0o600);
      let chatLeases = this.#leaseFilesByChatId.get(input.chatId);
      if (chatLeases === undefined) {
        chatLeases = new Set();
        this.#leaseFilesByChatId.set(input.chatId, chatLeases);
      }
      chatLeases.add(leasePath);
    } catch {
      if (tmpPath !== undefined) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // Ignore temp file cleanup failures.
        }
      }
    }
  }
}

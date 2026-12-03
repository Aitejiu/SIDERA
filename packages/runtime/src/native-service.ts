import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import type {
  IsoDateTime,
  NativeSessionRef,
  Uuid,
  RuntimeAuthSource,
  RuntimeAuthorizer,
  RuntimeInstallation,
  RuntimeNativeSession,
  RuntimeNativeSessionService,
  RuntimePermissionRule,
  RuntimePreparation,
  RuntimePreparationRequest,
  RuntimePreparationResource,
  RuntimePreparationResources,
  RuntimePreparationResourceSnapshot,
  RuntimeResourceReader,
  RuntimeSecretReadResult,
  RuntimeSecretReader,
  RuntimeSessionPermissionPolicy,
  RuntimeSessionPermissionReceipt,
  RuntimeSessionPermissionUpdate,
  RuntimeSessionMoveSubmission,
  RuntimeSessionMoveVerification,
  RuntimeSessionMoveVerificationRequest
} from './contracts.js';
import { RuntimeModuleError } from './errors.js';
import { openCodeAdapterVersionSupported } from './installations.js';
import {
  OpenCodeApiError,
  OpenCodeHttpClient,
  type FetchLike
} from './adapters/opencode/client.js';
import { OpenCodeProtocolError } from './adapters/opencode/protocol.js';
import type {
  NativeAgentInfo,
  NativeConfigEntry,
  NativeEvent,
  NativeIntegrationInfo,
  NativeModelInfo,
  NativeModelRef,
  NativeSessionInfo,
  NativeSessionMessage
} from './adapters/opencode/protocol.js';
import { descendingId } from './adapters/opencode/identifier.js';
import type {
  NativeExecutionPort,
  NativeExecutionPortProvider,
  NativeRecoveryPort
} from './execution-port.js';
import type { ManagedProcess, ManagedProcessLease } from './process.js';
import { OpenCodeProcessManager, type RuntimeProcessSpawner } from './process.js';
import {
  OarModelInspectionService,
  defaultNativeDataDirectory,
  nativeDatabasePath
} from './oar/index.js';
import { RuntimeStore, type RuntimeSessionRow } from './store.js';
import type { RuntimeNativeFacade } from './native-facade.js';
import { CodexNativeService } from './codex-service.js';
import { ClaudeNativeService } from './claude-service.js';
import { PiNativeService } from './pi-service.js';
import {
  nativeToPublicRules,
  permissionRevision,
  publicPolicy,
  publicToNativeRules,
  validatePermissionRules
} from './session-permissions.js';
import {
  RESOURCE_DELIVERY_VERSION,
  normalizePinnedResources,
  readMcpSecrets,
  readPinnedResources,
  writeResourceDelivery,
  type McpSecretRead,
  type ValidatedMcpResource,
  type ValidatedSkillResource
} from './resource-delivery.js';

const SECRET_ENV_NAME = 'WORKBENCH_OPENCODE_MODEL_KEY';
const MCP_LAUNCHER_PATH = fileURLToPath(
  new URL(
    import.meta.url.endsWith('.ts') ? './mcp-stdio-launcher.ts' : './mcp-stdio-launcher.js',
    import.meta.url
  )
);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const AUXILIARY_AGENT_IDS = ['title', 'summary', 'compaction'] as const;

function assertUuid(value: string, field: string): void {
  if (!UUID_PATTERN.test(value)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `'${field}' must be a UUID.`,
      'invalid_runtime_id'
    );
  }
}

function assertSwitchUuid(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `'${field}' must be a UUID.`,
      'invalid_operation_id'
    );
  }
}

/** The S2-B2-R first slice is pinned to the exact verified OpenCode version. */
function isExactSwitchVersion(value: string | undefined): boolean {
  return /^v?2\.2\.7$/.test((value ?? '').trim());
}

export function accessibleWorkspace(value: string): string {
  if (!path.isAbsolute(value)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'The workspace directory must be absolute.',
      'workspace_not_absolute'
    );
  }
  try {
    if (!statSync(value).isDirectory()) throw new Error('not a directory');
    return realpathSync(value);
  } catch {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'The workspace directory must exist and be accessible.',
      'workspace_unavailable'
    );
  }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function hash(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function providerAliasFor(snapshotHash: string): string {
  return `owned-${snapshotHash.slice(0, 12)}`;
}

export function agentIdFor(scopeId: string): string {
  return `owned-${scopeId.slice(0, 8)}`;
}

/** Internal retry signal for a cold location that has not materialized yet. */
class MetadataNotReady extends Error {
  readonly reasonCode: string;

  constructor(reasonCode: string) {
    super(reasonCode);
    this.name = 'MetadataNotReady';
    this.reasonCode = reasonCode;
  }
}

interface MetadataExpectation {
  readonly authSource: RuntimeAuthSource;
  readonly alias: string;
  readonly canonicalProviderId: string;
  readonly modelId: string;
  readonly variant: string | undefined;
  readonly agentId: string;
  readonly system: string;
  readonly directory: string;
  readonly configSkillsRoot?: string;
  readonly skillNames: readonly string[];
  readonly skillPaths: readonly string[];
  readonly mcp: readonly {
    readonly nativeName: string;
    readonly enabled: boolean;
  }[];
  readonly mcpConfig?: Readonly<Record<string, unknown>>;
  readonly mcpSecretEnv?: Readonly<Record<string, string>>;
}

function nativeVariantMatches(actual: string | undefined, expected: string | undefined): boolean {
  if (expected === undefined) return actual === undefined || actual === 'default';
  return actual === expected;
}

function mcpConfigMatches(
  expected: Record<string, unknown>,
  actual: Record<string, unknown>,
  secretEnv: Readonly<Record<string, string>> | undefined
): boolean {
  if (expected.type !== 'remote') return canonical(expected) === canonical(actual);
  if (actual.type !== 'remote' || actual.url !== expected.url || actual.oauth !== expected.oauth) {
    return false;
  }
  if ((actual.disabled === true) !== (expected.disabled === true)) return false;
  const expectedKeys = Object.keys(expected).sort();
  const actualKeys = Object.keys(actual).sort();
  if (expectedKeys.length !== actualKeys.length || expectedKeys.some((key, index) => key !== actualKeys[index])) {
    return false;
  }
  const expectedHeaders = isRecord(expected.headers) ? expected.headers : {};
  const actualHeaders = isRecord(actual.headers) ? actual.headers : {};
  const headerNames = Object.keys(expectedHeaders).sort();
  if (headerNames.length !== Object.keys(actualHeaders).length) return false;
  for (const name of headerNames) {
    const expectedValue = expectedHeaders[name];
    const actualValue = actualHeaders[name];
    if (typeof expectedValue !== 'string' || typeof actualValue !== 'string') return false;
    const placeholder = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(expectedValue);
    if (placeholder) {
      const slot = placeholder[1]!;
      if (actualValue !== expectedValue && secretEnv?.[slot] !== actualValue) return false;
    } else if (actualValue !== expectedValue) {
      return false;
    }
  }
  return true;
}

interface ResourceObservation {
  readonly skillNames: Set<string>;
  readonly mcpStatuses: Map<string, string>;
}

interface SessionExpectation {
  readonly nativeSessionId: string;
  readonly authSource?: string;
  readonly runtimeId: string;
  readonly scopeId: string;
  readonly snapshotHash: string;
  readonly preparationId: string;
  readonly directory: string;
  readonly model: { readonly modelId: string; readonly providerId?: string; readonly variant?: string };
  readonly agentId: string;
  readonly title: string;
}

export interface NativeServiceOptions {
  readonly store: RuntimeStore;
  readonly processManager: OpenCodeProcessManager;
  readonly runtimeId: string;
  readonly dataRoot: string;
  readonly nativeDataDirectory?: string;
  readonly nativeProviderDefinitions?: Readonly<Record<string, unknown>>;
  readonly codexHomeDirectory?: string;
  readonly codexEnvironment?: Readonly<Record<string, string>>;
  readonly claudeConfigDirectory?: string;
  readonly claudeEnvironment?: Readonly<Record<string, string>>;
  readonly piAgentDirectory?: string;
  readonly piEnvironment?: Readonly<Record<string, string>>;
  readonly secretReader: RuntimeSecretReader;
  readonly resourceReader?: RuntimeResourceReader;
  readonly authorizer: RuntimeAuthorizer;
  readonly now?: () => string;
  readonly idFactory?: () => string;
  readonly fetchImpl?: FetchLike;
  readonly metadataTimeoutMs?: number;
  readonly metadataPollIntervalMs?: number;
  readonly moveConfirmTimeoutMs?: number;
  readonly moveConfirmIntervalMs?: number;
  /** Bound for one full native quiescence read used by a Session switch fence. */
  readonly sessionSwitchTimeoutMs?: number;
}

/**
 * Internal Runtime-only request for holding an old Session against a role
 * switch. It is not part of the public workbench.v1 contract and has no host
 * authorization route yet; Chat remains on the S2-B1 refusal.
 */
export interface SessionSwitchRequest {
  readonly operationId: Uuid;
  readonly reference: NativeSessionRef;
  readonly expectedScopeId: Uuid;
}

export interface SessionSwitchFence {
  readonly fenceId: Uuid;
  readonly operationId: Uuid;
  readonly runtimeId: Uuid;
  readonly scopeId: Uuid;
  readonly nativeSessionId: string;
  readonly observedAt: IsoDateTime;
  readonly native: {
    readonly busyAt: number;
    readonly idleAt: number;
    readonly outcome: 'succeeded' | 'failed' | 'interrupted';
  };
}

export interface SessionSwitchReleaseRequest {
  readonly operationId: Uuid;
  /** Exact claim generation returned by beginSessionSwitch. */
  readonly fenceId: Uuid;
  readonly reference: NativeSessionRef;
}

export interface SessionSwitchRelease {
  readonly fenceId: Uuid;
  readonly released: boolean;
}

export function assertExecutionSupported(installation: RuntimeInstallation): void {
  const session = installation.capabilities.session;
  if (session?.status === 'unsupported') {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'The selected installation does not support native execution.',
      session.reasonCode ?? 'execution_unsupported'
    );
  }
  const execution = installation.capabilities.execution;
  if (execution?.status === 'unsupported') {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'The selected installation does not support native execution.',
      execution.reasonCode ?? 'execution_unsupported'
    );
  }
  if (
    installation.kind === 'opencode' &&
    !openCodeAdapterVersionSupported(installation.version)
  ) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'This OpenCode version does not declare the adapter protocol.',
      'opencode_version_unsupported'
    );
  }
}

class MovePhaseError extends RuntimeModuleError {
  readonly phase: 'refused' | 'unresolved';

  constructor(error: RuntimeModuleError, phase: 'refused' | 'unresolved') {
    super(error.code, error.message, error.reasonCode, error.nativeSessionRef);
    this.phase = phase;
  }
}

export class RuntimeNativeService implements RuntimeNativeSessionService {
  readonly #store: RuntimeStore;
  readonly #processManager: OpenCodeProcessManager;
  readonly #runtimeId: string;
  readonly #dataRoot: string;
  readonly #nativeDataDirectory: string | undefined;
  readonly #nativeProviderDefinitions: Readonly<Record<string, unknown>> | undefined;
  readonly #secretReader: RuntimeSecretReader;
  readonly #resourceReader: RuntimeResourceReader | undefined;
  readonly #authorizer: RuntimeAuthorizer;
  readonly #now: () => string;
  readonly #idFactory: () => string;
  readonly #fetchImpl: FetchLike | undefined;
  readonly #metadataTimeoutMs: number;
  readonly #metadataPollIntervalMs: number;
  readonly #moveConfirmTimeoutMs: number;
  readonly #moveConfirmIntervalMs: number;
  readonly #sessionSwitchTimeoutMs: number;
  readonly #modelInspection: OarModelInspectionService;
  readonly #inFlight = new Set<{ readonly promise: Promise<void>; readonly resolve: () => void }>();
  #closing = false;
  #disposePromise: Promise<void> | undefined;

  constructor(options: NativeServiceOptions) {
    this.#store = options.store;
    this.#processManager = options.processManager;
    this.#runtimeId = options.runtimeId;
    this.#dataRoot = options.dataRoot;
    this.#nativeDataDirectory = options.nativeDataDirectory;
    this.#nativeProviderDefinitions = options.nativeProviderDefinitions;
    this.#secretReader = options.secretReader;
    this.#resourceReader = options.resourceReader;
    this.#authorizer = options.authorizer;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#idFactory = options.idFactory ?? randomUUID;
    this.#fetchImpl = options.fetchImpl;
    this.#metadataTimeoutMs = options.metadataTimeoutMs ?? 10_000;
    this.#metadataPollIntervalMs = Math.max(1, options.metadataPollIntervalMs ?? 100);
    this.#moveConfirmTimeoutMs = options.moveConfirmTimeoutMs ?? 10_000;
    this.#moveConfirmIntervalMs = Math.max(1, options.moveConfirmIntervalMs ?? 100);
    this.#sessionSwitchTimeoutMs = Math.max(1, options.sessionSwitchTimeoutMs ?? 10_000);
    this.#modelInspection = new OarModelInspectionService({
      store: this.#store,
      authorizer: this.#authorizer,
      secretReader: this.#secretReader,
      ...(this.#nativeDataDirectory === undefined
        ? {}
        : { nativeDataDirectory: this.#nativeDataDirectory }),
      timeoutMs: this.#metadataTimeoutMs,
      now: this.#now
    });
  }

  #closedError(): RuntimeModuleError {
    return new RuntimeModuleError(
      'runtime_unavailable',
      'The native runtime facade is closing and does not accept new calls.',
      'runtime_closed'
    );
  }

  #assertOpen(): void {
    if (this.#closing) throw this.#closedError();
  }

  #enter(): () => void {
    this.#assertOpen();
    let resolve: () => void = () => undefined;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    const entry = { promise, resolve };
    this.#inFlight.add(entry);
    let left = false;
    return () => {
      if (left) return;
      left = true;
      this.#inFlight.delete(entry);
      resolve();
    };
  }

  async #track<T>(call: () => Promise<T>): Promise<T> {
    const leave = this.#enter();
    try {
      return await call();
    } finally {
      leave();
    }
  }

  async prepare(request: RuntimePreparationRequest): Promise<RuntimePreparation> {
    return this.#track(() => this.#prepare(request));
  }

  async createSession(input: {
    readonly preparationId: string;
    readonly title?: string;
  }): Promise<RuntimeNativeSession> {
    return this.#track(() => this.#createSession(input));
  }

  async getSession(reference: string | NativeSessionRef): Promise<RuntimeNativeSession> {
    return this.#track(() => this.#getSession(reference));
  }

  async reconcileSession(reference: string | NativeSessionRef): Promise<RuntimeNativeSession> {
    return this.#track(() => this.#reconcileSession(reference));
  }

  /**
   * Hold one used OpenCode Session against a role switch and prove current
   * quiescence before returning. This is an internal Runtime capability for
   * S2-B2-R validation; it is deliberately not exported through
   * RuntimeNativeSessionService or wired to Chat in this batch.
   */
  async beginSessionSwitch(request: SessionSwitchRequest): Promise<SessionSwitchFence> {
    return this.#track(() => this.#beginSessionSwitch(request));
  }

  /** Release only the exact switch claim; never clear a newer/foreign claim. */
  async releaseSessionSwitch(
    request: SessionSwitchReleaseRequest
  ): Promise<SessionSwitchRelease> {
    return this.#track(() => this.#releaseSessionSwitch(request));
  }

  async getPermissions(
    reference: string | NativeSessionRef
  ): Promise<RuntimeSessionPermissionPolicy> {
    return this.#track(() => this.#getPermissions(reference));
  }

  async updatePermissions(
    reference: string | NativeSessionRef,
    request: RuntimeSessionPermissionUpdate
  ): Promise<RuntimeSessionPermissionReceipt> {
    return this.#track(() => this.#updatePermissions(reference, request));
  }

  async moveSession(
    nativeSessionId: string,
    directory: string,
    attemptId?: string
  ): Promise<RuntimeNativeSession> {
    return this.#track(() => this.#moveSession(nativeSessionId, directory, attemptId));
  }

  async moveSessionForAttempt(
    nativeSessionId: string,
    directory: string,
    attemptId: string
  ): Promise<RuntimeSessionMoveSubmission> {
    try {
      const moved = await this.#track(() =>
        this.#moveSession(nativeSessionId, directory, attemptId)
      );
      return {
        status: 'confirmed',
        runtimeId: moved.runtimeId,
        sessionId: moved.nativeSessionId,
        directory: moved.directory
      };
    } catch (error) {
      if (error instanceof MovePhaseError) {
        return {
          status: error.phase,
          reasonCode: error.reasonCode ?? 'session_move_failed'
        };
      }
      if (error instanceof RuntimeModuleError) {
        return {
          status: 'refused',
          reasonCode: error.reasonCode ?? 'session_move_failed'
        };
      }
      return { status: 'unresolved', reasonCode: 'session_move_unknown' };
    }
  }

  async verifyMove(
    request: RuntimeSessionMoveVerificationRequest
  ): Promise<RuntimeSessionMoveVerification> {
    return this.#track(() => this.#verifyMove(request));
  }

  async getPreparationResources(preparationId: string): Promise<RuntimePreparationResources> {
    return this.#track(() => this.#getPreparationResources(preparationId));
  }

  async inspectModels(request: Parameters<OarModelInspectionService['inspect']>[0]) {
    return this.#track(() => this.#modelInspection.inspect(request));
  }

  async #prepare(request: RuntimePreparationRequest): Promise<RuntimePreparation> {
    assertUuid(request.runtimeId, 'runtimeId');
    assertUuid(request.scopeId, 'scopeId');
    if (request.runtimeId !== this.#runtimeId) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The preparation request selected a different runtime installation.',
        'runtime_id_mismatch'
      );
    }
    if (
      request.settings.scopeId !== undefined &&
      request.settings.scopeId !== request.scopeId
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The resolved settings scope does not match the preparation scope.',
        'scope_mismatch'
      );
    }
    const workspaceDirectory = accessibleWorkspace(request.workspaceDirectory);
    const hasResources =
      request.settings.skills.length > 0 || request.settings.mcp.length > 0;
    let pinned;
    try {
      pinned = hasResources
        ? normalizePinnedResources(
            request.settings.skills,
            request.settings.mcp,
            request.scopeId,
            request.settings.roleRevision
          )
        : { skills: [], mcp: [], refs: [] as const };
    } catch {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'A selected resource pin is missing required identity or digest data.',
        'resource_pin_invalid'
      );
    }
    this.#authorizer.authorize('prepare', {
      actor: 'local-owner',
      scopeId: request.scopeId,
      runtimeId: request.runtimeId,
      workspaceDirectory,
      roleRevision: request.settings.roleRevision,
      resourceRefs: pinned.refs
    });
    const installation = this.#store.getInstallation(this.#runtimeId);
    if (!installation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The runtime installation is not registered.',
        'runtime_not_registered'
      );
    }
    assertExecutionSupported(installation);
    const model = request.settings.model;
    if (!model) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'An explicit model is required before native preparation.',
        'missing_model'
      );
    }
    const authSource: RuntimeAuthSource =
      request.settings.authSource === 'native_current'
        ? 'native_current'
        : 'workbench_credential';
    const nativeAuth = authSource === 'native_current';
    const credentialIds = request.settings.credentialIds ?? [];
    if (nativeAuth) {
      if (credentialIds.length > 0) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'Native-current preparation cannot be combined with a Workbench model credential.',
          'auth_source_conflict'
        );
      }
    } else {
      if (credentialIds.length === 0) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'A model credential binding is required for this provider.',
          'credential_required'
        );
      }
      if (credentialIds.length > 1) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'A W04A provider accepts exactly one credential binding.',
          'credential_ambiguous'
        );
      }
      assertUuid(credentialIds[0]!, 'credentialId');
    }
    const selectedNativeDataRoot = nativeAuth
      ? this.#nativeDataDirectory ?? defaultNativeDataDirectory()
      : undefined;
    const selectedNativeDatabase =
      selectedNativeDataRoot === undefined
        ? undefined
        : nativeDatabasePath(selectedNativeDataRoot);
    if (nativeAuth && selectedNativeDatabase === undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'OPENCODE_DB overrides are not supported for native-current execution; refusing to use a different account store.',
        'native_db_override_unsupported'
      );
    }
    if (nativeAuth && !existsSync(selectedNativeDatabase!)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native account store selected for this runtime is unavailable; refusing to use a different database.',
        'native_account_unavailable'
      );
    }

    let selection: {
      readonly skills: readonly ValidatedSkillResource[];
      readonly mcp: readonly ValidatedMcpResource[];
    } = { skills: [], mcp: [] };
    if (hasResources) {
      if (!this.#resourceReader) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'Selected resources require a host resource reader.',
          'resource_reader_unavailable'
        );
      }
      try {
        selection = await readPinnedResources({
          reader: this.#resourceReader,
          runtimeId: request.runtimeId,
          scopeId: request.scopeId,
          roleRevision: request.settings.roleRevision,
          skills: pinned.skills,
          mcp: pinned.mcp
        });
      } catch {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'A selected resource could not be read with its exact pinned identity.',
          'resource_read_failed'
        );
      }
    }

    let secret: RuntimeSecretReadResult | undefined;
    if (!nativeAuth) {
      try {
        secret = await this.#secretReader.read(
          { actor: 'local-owner', purpose: 'model-provider', scopeId: request.scopeId },
          credentialIds[0]!
        );
      } catch {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The selected model credential could not be read.',
          'model_credential_unavailable'
        );
      }
      this.#assertOpen();
    }
    let mcpSecrets: McpSecretRead = {
      byResource: new Map(),
      facts: [],
      sourceEnv: {}
    };
    if (hasResources && selection.mcp.length > 0) {
      try {
        mcpSecrets = await readMcpSecrets({
          secretReader: this.#secretReader,
          scopeId: request.scopeId,
          roleRevision: request.settings.roleRevision,
          mcp: selection.mcp
        });
      } catch {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'A selected MCP credential could not be read.',
          'resource_secret_unavailable'
        );
      }
    }
    this.#assertOpen();
    const currentInstallation = this.#store.getInstallation(this.#runtimeId);
    if (!currentInstallation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The runtime installation is not registered.',
        'runtime_not_registered'
      );
    }
    if (
      currentInstallation.version !== installation.version ||
      currentInstallation.executablePath !== installation.executablePath
    ) {
      assertExecutionSupported(currentInstallation);
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The selected installation changed during preparation.',
        'runtime_installation_changed'
      );
    }
    const finalVariant = request.settings.thinking?.variant ?? model.variant;
    const resourceHash = hasResources
      ? {
          deliveryVersion: RESOURCE_DELIVERY_VERSION,
          workspaceDirectory,
          skills: selection.skills.map((resource) => ({
            resourceId: resource.pin.resourceId,
            revision: resource.pin.revision,
            sourceDigest: resource.pin.digest,
            nativeName: resource.nativeName
          })),
          mcp: selection.mcp.map((resource) => ({
            resourceId: resource.pin.resourceId,
            revision: resource.pin.revision,
            sourceDigest: resource.pin.digest,
            nativeName: resource.nativeName,
            transport: resource.definition.definition.transport,
            enabled: resource.definition.definition.enabled
          })),
          mcpCredentials: mcpSecrets.facts
        }
      : undefined;
    const snapshotHash = hash({
      runtimeId: this.#runtimeId,
      runtimeVersion: installation.version,
      scopeId: request.scopeId,
      settings: request.settings,
      authSource,
      ...(selectedNativeDatabase === undefined ? {} : { nativeDatabase: selectedNativeDatabase }),
      ...(secret === undefined
        ? {}
        : { credential: { credentialId: secret.credentialId, version: secret.version } }),
      variant: finalVariant ?? null,
      agentId: agentIdFor(request.scopeId),
      ...(resourceHash === undefined ? {} : { resourceDelivery: resourceHash })
    });
    const alias = providerAliasFor(snapshotHash);
    const providerAccessId = nativeAuth ? model.providerId : alias;
    const agentId = agentIdFor(request.scopeId);
    const system = request.settings.instructions.join('\n');
    const root = path.join(this.#dataRoot, 'runtime', this.#runtimeId);
    const configDir = path.join(root, 'scopes', request.scopeId, snapshotHash, 'config');
    const stateDir = path.join(root, 'scopes', request.scopeId, snapshotHash, 'state');
    const cacheDir = path.join(root, 'scopes', request.scopeId, snapshotHash, 'cache');
    const dataDir = nativeAuth
      ? selectedNativeDataRoot!
      : path.join(root, 'native-data');
    for (const dir of [configDir, stateDir, cacheDir, dataDir]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    let delivery;
    if (hasResources) {
      try {
        delivery = writeResourceDelivery({
          runtimeRoot: root,
          scopeId: request.scopeId,
          snapshotHash,
          workspaceDirectory,
          stateDir,
          nodePath: process.execPath,
          launcherPath: MCP_LAUNCHER_PATH,
          skills: selection.skills,
          mcp: selection.mcp,
          mcpSecrets
        });
      } catch {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The selected resource delivery could not be written safely.',
          'resource_delivery_failed'
        );
      }
    }
    const configPath = path.join(configDir, 'opencode', 'opencode.jsonc');
    mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
    const policies = [
      { action: 'provider.use', resource: '*', effect: 'deny' },
      { action: 'provider.use', resource: providerAccessId, effect: 'allow' },
      { action: 'skill.use', resource: '*', effect: 'deny' },
      ...(delivery?.allowSkills ?? []).map((name) => ({
        action: 'skill.use',
        resource: name,
        effect: 'allow'
      })),
      { action: 'mcp.use', resource: '*', effect: 'deny' },
      ...(delivery?.allowMcp ?? []).map((name) => ({
        action: 'mcp.use',
        resource: name,
        effect: 'allow'
      }))
    ];
    const config = {
      $schema: 'https://opencode.ai/config.json',
      ...(nativeAuth && this.#nativeProviderDefinitions !== undefined
        ? { provider: this.#nativeProviderDefinitions }
        : {}),
      ...(nativeAuth
        ? {}
        : {
            providers: {
              [alias]: {
                canonical: model.providerId,
                env: [SECRET_ENV_NAME],
                models: { [model.modelId]: {} }
              }
            }
          }),
      model: {
        providerID: providerAccessId,
        model: model.modelId,
        ...(finalVariant === undefined ? {} : { variant: finalVariant })
      },
      default_agent: agentId,
      agents: {
        [agentId]: {
          mode: 'primary',
          system,
          ...(nativeAuth
            ? { permissions: [{ action: 'execute', resource: '*', effect: 'deny' }] }
            : {}),
          model: {
            providerID: providerAccessId,
            model: model.modelId,
            ...(finalVariant === undefined ? {} : { variant: finalVariant })
          }
        }
      },
      ...(delivery?.configSkills === undefined ? {} : { skills: [...delivery.configSkills] }),
      ...(delivery?.configMcp === undefined
        ? {}
        : { mcp: { servers: delivery.configMcp } }),
      policies
    };
    const configBytes = Buffer.from(`${JSON.stringify(config, null, 2)}\n`, 'utf8');
    if (existsSync(configPath)) {
      if (!readFileSync(configPath).equals(configBytes)) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The same preparation snapshot has a different live Native config.',
          'preparation_config_conflict'
        );
      }
    } else {
      const temporary = `${configPath}.${randomUUID()}.tmp`;
      writeFileSync(temporary, configBytes, { mode: 0o600 });
      renameSync(temporary, configPath);
    }

    const lease = await this.#processManager.acquire({
      scopeId: request.scopeId,
      snapshotHash,
      configDir,
      dataDir,
      stateDir,
      cacheDir,
      ...(!nativeAuth && secret !== undefined
        ? { secretEnv: { [SECRET_ENV_NAME]: secret.value, ...(delivery?.sourceEnv ?? {}) } }
        : delivery?.sourceEnv === undefined
          ? {}
          : { secretEnv: delivery.sourceEnv })
    });
    if (this.#closing) {
      await this.#releaseFailedLease(lease);
      throw this.#closedError();
    }
    let resourceObservation: ResourceObservation = {
      skillNames: new Set<string>(),
      mcpStatuses: new Map<string, string>()
    };
    try {
      resourceObservation = await this.#verifyMetadata(lease.process, {
        authSource,
        alias: providerAccessId,
        canonicalProviderId: model.providerId,
        modelId: model.modelId,
        variant: finalVariant,
        agentId,
        system,
        directory: workspaceDirectory,
        ...(delivery?.configSkills?.[0] === undefined
          ? {}
          : { configSkillsRoot: delivery.configSkills[0] }),
        skillNames: delivery?.skillExpectations.map((item) => item.nativeName) ?? [],
        skillPaths: delivery?.skillExpectations.map((item) => item.path) ?? [],
        mcp: delivery?.mcpExpectations.map((item) => ({
          nativeName: item.nativeName,
          enabled: item.enabled
        })) ?? [],
        ...(delivery?.configMcp === undefined ? {} : { mcpConfig: delivery.configMcp }),
        ...(delivery?.sourceEnv === undefined ? {} : { mcpSecretEnv: delivery.sourceEnv })
      });
      if (this.#closing || this.#processManager.isClosing()) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'Native preparation was cancelled because the runtime is closing.',
          'manager_closing'
        );
      }
      if (!this.#processManager.getManaged(lease.process.processId)) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The owned native process exited before preparation became ready.',
          'process_not_available'
        );
      }
    } catch (error) {
      await this.#releaseFailedLease(lease);
      throw error;
    }

    const preparationId = this.#idFactory();
    const createdAt = this.#now();
    const observedAt = this.#now();
    const resources: RuntimePreparationResource[] | undefined = delivery
      ? [
          ...delivery.skillExpectations.map((item) => ({
            resourceId: item.resourceId,
            revision: item.revision,
            kind: 'skill' as const,
            name: selection.skills.find(
              (resource) => resource.nativeName === item.nativeName
            )?.pin.name ?? item.nativeName,
            nativeName: item.nativeName,
            sourceDigest: item.sourceDigest,
            deliveryDigest: item.deliveryDigest,
            status: 'available',
            observed: resourceObservation.skillNames.has(item.nativeName),
            verified: resourceObservation.skillNames.has(item.nativeName),
            observedAt
          })),
          ...delivery.mcpExpectations.map((item) => ({
            resourceId: item.resourceId,
            revision: item.revision,
            kind: 'mcp' as const,
            name: selection.mcp.find(
              (resource) => resource.nativeName === item.nativeName
            )?.pin.name ?? item.nativeName,
            nativeName: item.nativeName,
            sourceDigest:
              selection.mcp.find((resource) => resource.nativeName === item.nativeName)
                ?.pin.digest ?? '',
            transport: item.transport,
            enabled: item.enabled,
            status: item.enabled
              ? 'connected'
              : resourceObservation.mcpStatuses.has(item.nativeName)
                ? 'disabled'
                : 'not_reported',
            observed: resourceObservation.mcpStatuses.has(item.nativeName),
            verified: item.enabled
              ? resourceObservation.mcpStatuses.get(item.nativeName) === 'connected'
              : resourceObservation.mcpStatuses.get(item.nativeName) === 'disabled',
            observedAt,
            ...(item.enabled || resourceObservation.mcpStatuses.has(item.nativeName)
              ? {}
              : { reasonCode: 'native_inventory_omitted' })
          }))
        ]
      : undefined;
    const resourceSnapshot: RuntimePreparationResourceSnapshot | undefined = delivery
      ? {
          schema: 'workbench.runtime-preparation-resources-v1',
          deliveryVersion: RESOURCE_DELIVERY_VERSION,
          workspaceDirectory,
          authSource,
          ...(secret === undefined
            ? {}
            : {
                modelCredential: {
                  credentialId: secret.credentialId,
                  version: secret.version
                }
              }),
          mcpCredentials: mcpSecrets.facts,
          resources: delivery.snapshotResources
        }
      : undefined;
    const preparation: RuntimePreparation = {
      preparationId,
      authSource,
      runtimeId: this.#runtimeId,
      scopeId: request.scopeId,
      snapshotHash,
      model: { ...model, ...(finalVariant === undefined ? {} : { variant: finalVariant }) },
      agentId,
      workspaceDirectory,
      status: 'ready',
      ...(resources === undefined ? {} : { resources })
    };
    try {
      this.#store.addPreparation({
        preparationId,
        authSource,
        runtimeId: this.#runtimeId,
        scopeId: request.scopeId,
        snapshotHash,
        processId: lease.process.processId,
        agentId,
        model: preparation.model,
        workspaceDirectory,
        configPath,
        createdAt,
        ...(resourceSnapshot === undefined ? {} : { resourceSnapshot })
      });
    } catch {
      await this.#releaseFailedLease(lease);
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned native preparation state could not be stored.',
        'preparation_state_store_failed'
      );
    }
    return preparation;
  }

  async #releaseFailedLease(lease: ManagedProcessLease): Promise<void> {
    try {
      await lease.release();
    } catch {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The failed preparation could not confirm that its owned native process was released.',
        'preparation_release_unknown'
      );
    }
  }

  async #verifyMetadata(
    process: ManagedProcess,
    expected: MetadataExpectation
  ): Promise<ResourceObservation> {
    const deadline = Date.now() + this.#metadataTimeoutMs;
    let lastReason = 'preparation_metadata_unconfirmed';
    for (;;) {
      if (!this.#processManager.getManaged(process.processId)) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The owned native process exited during metadata verification.',
          'process_not_available'
        );
      }
      try {
        return await this.#verifyMetadataOnce(process, expected);
      } catch (error) {
        if (!(error instanceof MetadataNotReady)) throw error;
        lastReason = error.reasonCode;
      }
      if (Date.now() >= deadline) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The owned native metadata did not become confirmable before the deadline.',
          lastReason
        );
      }
      await delay(this.#metadataPollIntervalMs);
    }
  }

  async #verifyMetadataOnce(
    process: ManagedProcess,
    expected: MetadataExpectation
  ): Promise<ResourceObservation> {
    const client = this.#client(process);
    const directory = expected.directory;

    const models = await this.#metadataRequest(
      () => client.listModels(directory),
      'preparation_model_catalog_unavailable'
    );
    const model = models.find(
      (candidate) => candidate.providerID === expected.alias && candidate.id === expected.modelId
    );
    if (!model) {
      throw new MetadataNotReady('preparation_model_missing');
    }
    if (model.status !== 'active' || model.enabled !== true) {
      throw new MetadataNotReady('preparation_model_unavailable');
    }
    if (expected.variant !== undefined) {
      const variantInfo = model.variants.find((item) => item.id === expected.variant);
      if (!variantInfo || variantInfo.settings?.reasoningEffort !== expected.variant) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The requested model variant was not present with the expected reasoning setting.',
          'preparation_variant_mismatch'
        );
      }
    }
    const unexpectedModels =
      expected.authSource === 'native_current'
        ? []
        : models.filter(
            (candidate) =>
              candidate.enabled === true &&
              !(candidate.providerID === expected.alias && candidate.id === expected.modelId)
          );
    if (unexpectedModels.length > 0) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The target location exposes another enabled model outside the owned provider/model.',
        'preparation_unexpected_model'
      );
    }

    const defaultModel = await this.#metadataRequest(
      () => client.getDefaultModel(directory),
      'preparation_default_model_unavailable'
    );
    if (defaultModel === null) {
      throw new MetadataNotReady('preparation_default_model_missing');
    }
    if (defaultModel.providerID !== expected.alias || defaultModel.id !== expected.modelId) {
      throw new MetadataNotReady('preparation_default_model_mismatch');
    }

    const agents = await this.#metadataRequest(
      () => client.listAgents(directory),
      'preparation_agents_unavailable'
    );
    const ownedAgent = agents.find((agent) => agent.id === expected.agentId);
    if (!ownedAgent) {
      throw new MetadataNotReady('preparation_agent_missing');
    }
    this.#verifyAgent(ownedAgent, expected, true);
    for (const auxiliaryId of AUXILIARY_AGENT_IDS) {
      const auxiliary = agents.find((agent) => agent.id === auxiliaryId);
      if (auxiliary?.model !== undefined) this.#verifyAgent(auxiliary, expected, false);
    }

    const config = await this.#metadataRequest(
      () => client.listConfig(directory),
      'preparation_config_unavailable'
    );
    this.#verifyConfig(config, expected);

    if (expected.authSource !== 'native_current') {
      const integration = await this.#metadataRequest(
        () => client.getIntegration(expected.alias, directory),
        'preparation_integration_unavailable'
      );
      this.#verifyIntegration(integration, expected);
    }

    if (expected.skillNames.length > 0 || expected.mcp.length > 0) {
      return await this.#verifyResources(client, expected);
    }
    return { skillNames: new Set(), mcpStatuses: new Map() };
  }

  async #verifyResources(
    client: OpenCodeHttpClient,
    expected: MetadataExpectation
  ): Promise<ResourceObservation> {
    const observation: ResourceObservation = {
      skillNames: new Set<string>(),
      mcpStatuses: new Map<string, string>()
    };
    if (expected.skillNames.length > 0) {
      const skills = await this.#metadataRequest(
        () => client.listSkills(expected.directory),
        'preparation_skill_catalog_unavailable'
      );
      for (const name of expected.skillNames) {
        const skill = skills.find((item) => item.name === name);
        if (!skill) throw new MetadataNotReady('preparation_skill_missing');
        observation.skillNames.add(name);
        const expectedPath = expected.skillPaths[expected.skillNames.indexOf(name)];
        if (expectedPath !== undefined && path.resolve(skill.path) !== path.resolve(expectedPath)) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'The selected Skill was discovered from an unexpected owned path.',
            'preparation_skill_path_mismatch'
          );
        }
      }
    }
    if (expected.mcp.length > 0) {
      const servers = await this.#metadataRequest(
        () => client.listMcp(expected.directory),
        'preparation_mcp_catalog_unavailable'
      );
      const expectedNames = new Set(expected.mcp.map((item) => item.nativeName));
      const foreign = servers.filter((item) => !expectedNames.has(item.name));
      if (foreign.length > 0) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The Native inventory contains an MCP server outside the selected delivery.',
          'preparation_mcp_foreign_inventory'
        );
      }
      for (const item of expected.mcp) {
        const server = servers.find((candidate) => candidate.name === item.nativeName);
        if (!server) {
          if (!item.enabled) continue;
          throw new MetadataNotReady('preparation_mcp_missing');
        }
        const status =
          typeof server.status.status === 'string' ? server.status.status : 'unknown';
        observation.mcpStatuses.set(item.nativeName, status);
        if (item.enabled) {
          if (status === 'connected') continue;
          if (status === 'pending') throw new MetadataNotReady('preparation_mcp_pending');
          if (status === 'failed') {
            throw new RuntimeModuleError(
              'runtime_unavailable',
              'A selected MCP server failed to connect.',
              'preparation_mcp_failed'
            );
          }
          if (status === 'needs_auth') {
            throw new RuntimeModuleError(
              'runtime_unavailable',
              'A selected MCP server requires authentication.',
              'preparation_mcp_needs_auth'
            );
          }
          if (status === 'disabled') {
            throw new RuntimeModuleError(
              'runtime_unavailable',
              'An enabled selected MCP server was reported disabled.',
              'preparation_mcp_disabled'
            );
          }
          throw new MetadataNotReady('preparation_mcp_unconfirmed');
        }
        if (status === 'disabled') continue;
        if (status === 'failed' || status === 'needs_auth') {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'A disabled selected MCP server did not remain disabled.',
            'preparation_mcp_disabled_mismatch'
          );
        }
        throw new MetadataNotReady('preparation_mcp_disabled_unconfirmed');
      }
    }
    return observation;
  }

  async #metadataRequest<T>(request: () => Promise<T>, reasonCode: string): Promise<T> {
    try {
      return await request();
    } catch (error) {
      if (error instanceof OpenCodeApiError) {
        if (error.status === 401) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'The native server rejected the owned credentials.',
            'preparation_native_auth_failed'
          );
        }
        throw new MetadataNotReady(`${reasonCode}_http_${error.status}`);
      }
      if (error instanceof OpenCodeProtocolError) {
        throw new MetadataNotReady(`${reasonCode}_protocol_invalid`);
      }
      throw new MetadataNotReady(reasonCode);
    }
  }

  #verifyAgent(agent: NativeAgentInfo, expected: MetadataExpectation, ownedPrimary: boolean): void {
    if (ownedPrimary) {
      if (agent.mode !== 'primary') {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The owned agent is not a primary agent at the target location.',
          'preparation_agent_mode_mismatch'
        );
      }
      if (agent.hidden === true) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The owned agent is hidden at the target location.',
          'preparation_agent_hidden'
        );
      }
      if (agent.system !== expected.system) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The owned agent did not receive the current role instructions.',
          'preparation_agent_system_mismatch'
        );
      }
    }
    // Auxiliary agents may be hidden/subagent; only their explicit route must match.
    if (agent.model !== undefined && !this.#routeMatches(agent.model, expected)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'An owned agent explicit model does not match the selected route.',
        'preparation_agent_model_mismatch'
      );
    }
  }

  #routeMatches(model: NativeModelRef, expected: MetadataExpectation): boolean {
    return (
      model.providerID === expected.alias &&
      model.id === expected.modelId &&
      model.variant === expected.variant
    );
  }

  #verifyConfig(entries: readonly NativeConfigEntry[], expected: MetadataExpectation): void {
    let rootModel: unknown;
    let rootModelFound = false;
    let defaultAgent: string | undefined;
    let provider: Record<string, unknown> | undefined;
    let policies: readonly unknown[] | undefined;
    let agentConfig: Record<string, unknown> | undefined;
    let agentConfigFound = false;
    let effectiveSkills: unknown;
    let effectiveMcp: unknown;

    for (const document of entries) {
      if (document.type !== 'document' || !isRecord(document.info)) continue;
      const info = document.info;
      if ('model' in info) {
        // Configuration documents are returned lowest to highest priority.
        rootModel = info.model;
        rootModelFound = true;
      }
      if (typeof info.default_agent === 'string') defaultAgent = info.default_agent;
      const providers = isRecord(info.providers) ? info.providers : undefined;
      const ownedProvider = providers?.[expected.alias];
      if (isRecord(ownedProvider)) provider = ownedProvider;
      if (Array.isArray(info.policies)) {
        // Reject widening even in a lower-priority document. The effective
        // (last) policy list is validated again below.
        this.#verifyPolicies(
          info.policies,
          expected.alias,
          expected.skillNames,
          expected.mcp.filter((item) => item.enabled).map((item) => item.nativeName),
          false
        );
        policies = info.policies;
      }
      if ('skills' in info) effectiveSkills = info.skills;
      if (isRecord(info.mcp)) effectiveMcp = info.mcp;
      const agents = isRecord(info.agents) ? info.agents : undefined;
      const ownedAgentConfig = agents?.[expected.agentId];
      if (isRecord(ownedAgentConfig)) {
        agentConfigFound = true;
        // The latest document that defines this agent owns its projection;
        // lower-priority old system/model/disabled values must not leak in.
        agentConfig = ownedAgentConfig;
      }
    }

    if (!rootModelFound) throw new MetadataNotReady('preparation_config_model_missing');
    if (!this.#rootModelMatches(rootModel, expected)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The effective configuration root model does not match the owned route.',
        'preparation_config_model_mismatch'
      );
    }
    if (defaultAgent === undefined) throw new MetadataNotReady('preparation_config_agent_missing');
    if (defaultAgent !== expected.agentId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The effective default agent does not match the owned agent.',
        'preparation_config_agent_mismatch'
      );
    }
    if (expected.authSource !== 'native_current') {
      if (provider === undefined) throw new MetadataNotReady('preparation_config_provider_missing');
      if (provider.canonical !== expected.canonicalProviderId) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The owned provider canonical id does not match the selected provider.',
          'preparation_config_provider_mismatch'
        );
      }
      if (!Array.isArray(provider.env) || !provider.env.includes(SECRET_ENV_NAME)) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The owned provider does not deliver the dedicated model key variable.',
          'preparation_config_env_mismatch'
        );
      }
      const providerModels = provider.models;
      const providerModel = isRecord(providerModels) ? providerModels[expected.modelId] : undefined;
      if (!isRecord(providerModel)) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The owned provider does not expose the selected model.',
          'preparation_config_model_mismatch'
        );
      }
      if (providerModel.disabled === true) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The owned provider model is disabled in the effective configuration.',
          'preparation_config_model_unavailable'
        );
      }
    }

    if (policies === undefined) throw new MetadataNotReady('preparation_config_policy_missing');
    this.#verifyPolicies(
      policies,
      expected.alias,
      expected.skillNames,
      expected.mcp.filter((item) => item.enabled).map((item) => item.nativeName),
      true
    );
    this.#verifyConfigResources(effectiveSkills, effectiveMcp, expected);

    if (!agentConfigFound || agentConfig === undefined) {
      throw new MetadataNotReady('preparation_config_agent_definition_missing');
    }
    if (agentConfig.disabled === true) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned agent is disabled in the effective configuration.',
        'preparation_config_agent_disabled'
      );
    }
    if (agentConfig.mode !== 'primary') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned agent configuration is not primary.',
        'preparation_config_agent_mode_mismatch'
      );
    }
    if (agentConfig.system !== expected.system) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned agent configuration does not carry the current role instructions.',
        'preparation_config_agent_system_mismatch'
      );
    }
    if (agentConfig.model === undefined || !this.#rootModelMatches(agentConfig.model, expected)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned agent configuration model does not match the owned route.',
        'preparation_config_agent_model_mismatch'
      );
    }
  }

  #rootModelMatches(value: unknown, expected: MetadataExpectation): boolean {
    if (typeof value === 'string') {
      const [route, variant] = value.split('#');
      const [providerId, modelId] = (route ?? '').split('/');
      return (
        providerId === expected.alias &&
        modelId === expected.modelId &&
        (expected.variant === undefined ? variant === undefined : variant === expected.variant)
      );
    }
    if (!isRecord(value)) return false;
    return (
      value.providerID === expected.alias &&
      value.model === expected.modelId &&
      value.variant === expected.variant
    );
  }

  #verifyConfigResources(
    skills: unknown,
    mcp: unknown,
    expected: MetadataExpectation
  ): void {
    if (expected.skillNames.length > 0) {
      if (
        !Array.isArray(skills) ||
        skills.length !== 1 ||
        skills[0] !== expected.configSkillsRoot
      ) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The effective configuration does not point only at the owned Skill delivery root.',
          'preparation_config_skill_mismatch'
        );
      }
    }
    if (expected.mcp.length > 0) {
      const servers = isRecord(mcp) && isRecord(mcp.servers) ? mcp.servers : undefined;
      if (!servers) throw new MetadataNotReady('preparation_config_mcp_missing');
      const expectedNames = expected.mcp.map((item) => item.nativeName).sort();
      const actualNames = Object.keys(servers).sort();
      if (
        expectedNames.length !== actualNames.length ||
        expectedNames.some((name, index) => name !== actualNames[index])
      ) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The effective configuration contains a foreign MCP server.',
          'preparation_config_mcp_foreign'
        );
      }
      for (const item of expected.mcp) {
        const server = servers[item.nativeName];
        if (!isRecord(server)) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'The effective configuration does not describe the selected MCP server.',
            'preparation_config_mcp_missing'
          );
        }
        const disabled = server.disabled === true;
        if (disabled === item.enabled) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'The effective configuration does not match the selected MCP enabled state.',
            'preparation_config_mcp_state_mismatch'
          );
        }
        const expectedConfig = expected.mcpConfig?.[item.nativeName];
        if (!isRecord(expectedConfig)) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'The selected MCP server has no expected delivery mapping.',
            'preparation_config_mcp_missing'
          );
        }
        if (!mcpConfigMatches(expectedConfig, server, expected.mcpSecretEnv)) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'The effective MCP server mapping does not match the selected delivery.',
            'preparation_config_mcp_mapping_mismatch'
          );
        }
      }
    }
  }

  #verifyPolicies(
    policies: readonly unknown[],
    alias: string,
    expectedSkills: readonly string[],
    expectedMcp: readonly string[],
    requireDenials: boolean
  ): void {
    let providerDenyAll = false;
    let providerAllowOwned = false;
    let skillDenyAll = false;
    let mcpDenyAll = false;
    let widened = false;
    const skillAllowed = new Set<string>();
    const mcpAllowed = new Set<string>();
    for (const item of policies) {
      if (!isRecord(item) || typeof item.action !== 'string' || typeof item.resource !== 'string') {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The effective configuration contains an unreadable policy entry.',
          'preparation_config_policy_mismatch'
        );
      }
      const effect = item.effect;
      if (item.action === 'provider.use') {
        if (effect === 'deny' && item.resource === '*') providerDenyAll = true;
        if (effect === 'allow' && item.resource === alias) providerAllowOwned = true;
        if (effect === 'allow' && item.resource !== alias) widened = true;
      }
      if (item.action === 'skill.use') {
        if (effect === 'deny' && item.resource === '*') skillDenyAll = true;
        if (effect === 'allow') {
          if (!expectedSkills.includes(item.resource)) widened = true;
          else skillAllowed.add(item.resource);
        }
      }
      if (item.action === 'mcp.use') {
        if (effect === 'deny' && item.resource === '*') mcpDenyAll = true;
        if (effect === 'allow') {
          if (!expectedMcp.includes(item.resource)) widened = true;
          else mcpAllowed.add(item.resource);
        }
      }
    }
    const complete =
      providerDenyAll &&
      providerAllowOwned &&
      skillDenyAll &&
      mcpDenyAll &&
      expectedSkills.every((name) => skillAllowed.has(name)) &&
      expectedMcp.every((name) => mcpAllowed.has(name));
    if (widened || (requireDenials && !complete)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The effective configuration policies do not contain the expected owned-only selections.',
        'preparation_config_policy_mismatch'
      );
    }
  }

  #verifyIntegration(integration: NativeIntegrationInfo, expected: MetadataExpectation): void {
    if (integration.id !== expected.alias) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned integration id does not match the selected alias.',
        'preparation_integration_mismatch'
      );
    }
    const envMethod = integration.methods.some(
      (method) => method.type === 'env' && method.names?.includes(SECRET_ENV_NAME) === true
    );
    if (!envMethod) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned integration does not expose the dedicated environment method.',
        'preparation_integration_method_mismatch'
      );
    }
    const envConnection = integration.connections.find(
      (connection) => connection.type === 'env' && connection.name === SECRET_ENV_NAME
    );
    if (!envConnection) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned integration does not bind the dedicated environment variable.',
        'preparation_integration_connection_mismatch'
      );
    }
    if (envConnection.status?.status === 'needs_auth') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned integration reporting source still needs authentication.',
        'preparation_integration_needs_auth'
      );
    }
  }

  async #getPreparationResources(preparationId: string): Promise<RuntimePreparationResources> {
    assertUuid(preparationId, 'preparationId');
    const preparation = this.#store.getPreparation(preparationId);
    if (!preparation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The preparation was not found.',
        'preparation_not_found'
      );
    }
    const snapshot = preparation.resourceSnapshot;
    this.#authorizer.authorize('preparation.resources.get', {
      actor: 'local-owner',
      scopeId: preparation.scopeId,
      runtimeId: preparation.runtimeId,
      preparationId: preparation.preparationId,
      resourceRefs: (snapshot?.resources ?? []).map((resource) => ({
        resourceId: resource.resourceId,
        revision: resource.revision,
        digest: resource.sourceDigest,
        kind: resource.kind
      }))
    });
    const observedAt = this.#now();
    const process = this.#processManager.getManaged(preparation.processId);
    if (!snapshot || snapshot.resources.length === 0) {
      return {
        preparationId: preparation.preparationId,
        runtimeId: preparation.runtimeId,
        scopeId: preparation.scopeId,
        snapshotHash: preparation.snapshotHash,
        status: process === undefined ? 'unavailable' : 'ready',
        verified: process !== undefined,
        observedAt,
        resources: []
      };
    }
    const unavailable = (reasonCode: string): RuntimePreparationResources => ({
      preparationId: preparation.preparationId,
      runtimeId: preparation.runtimeId,
      scopeId: preparation.scopeId,
      snapshotHash: preparation.snapshotHash,
      status: 'unavailable',
      verified: false,
      observedAt,
      resources: snapshot.resources.map((resource) => ({
        resourceId: resource.resourceId,
        revision: resource.revision,
        kind: resource.kind,
        name: resource.name,
        nativeName: resource.nativeName,
        sourceDigest: resource.sourceDigest,
        ...(resource.deliveryDigest === undefined
          ? {}
          : { deliveryDigest: resource.deliveryDigest }),
        ...(resource.transport === undefined ? {} : { transport: resource.transport }),
        ...(resource.enabled === undefined ? {} : { enabled: resource.enabled }),
        status: 'unavailable',
        observed: false,
        verified: false,
        observedAt,
        reasonCode
      }))
    });
    if (!process) return unavailable('preparation_process_unavailable');
    const client = this.#client(process);
    let skills: readonly { readonly name: string; readonly path: string }[];
    let servers: readonly { readonly name: string; readonly status: Readonly<Record<string, unknown>> }[];
    try {
      skills = await client.listSkills(preparation.workspaceDirectory);
      servers = await client.listMcp(preparation.workspaceDirectory);
    } catch {
      return {
        preparationId: preparation.preparationId,
        runtimeId: preparation.runtimeId,
        scopeId: preparation.scopeId,
        snapshotHash: preparation.snapshotHash,
        status: 'unverified',
        verified: false,
        observedAt,
        resources: snapshot.resources.map((resource) => ({
          resourceId: resource.resourceId,
          revision: resource.revision,
          kind: resource.kind,
          name: resource.name,
          nativeName: resource.nativeName,
          sourceDigest: resource.sourceDigest,
          ...(resource.deliveryDigest === undefined
            ? {}
            : { deliveryDigest: resource.deliveryDigest }),
          ...(resource.transport === undefined ? {} : { transport: resource.transport }),
          ...(resource.enabled === undefined ? {} : { enabled: resource.enabled }),
          status: 'unverified',
          observed: false,
          verified: false,
          observedAt,
          reasonCode: 'preparation_resources_unconfirmed'
        }))
      };
    }
    if (this.#closing || !this.#processManager.getManaged(preparation.processId)) {
      return unavailable('preparation_process_unavailable');
    }
    const skillRoot = path.join(
      this.#dataRoot,
      'runtime',
      this.#runtimeId,
      'scopes',
      preparation.scopeId,
      preparation.snapshotHash,
      'resources',
      'skills'
    );
    const resources: RuntimePreparationResource[] = snapshot.resources.map((resource) => {
      if (resource.kind === 'skill') {
        const skill = skills.find((item) => item.name === resource.nativeName);
        const expectedPath = path.join(skillRoot, resource.nativeName, 'SKILL.md');
        const verified =
          skill !== undefined && path.resolve(skill.path) === path.resolve(expectedPath);
        return {
          resourceId: resource.resourceId,
          revision: resource.revision,
          kind: 'skill',
          name: resource.name,
          nativeName: resource.nativeName,
          sourceDigest: resource.sourceDigest,
          ...(resource.deliveryDigest === undefined
            ? {}
            : { deliveryDigest: resource.deliveryDigest }),
          status: verified ? 'available' : skill === undefined ? 'missing' : 'path_mismatch',
          observed: skill !== undefined,
          verified,
          observedAt,
          ...(verified ? {} : { reasonCode: 'preparation_skill_unconfirmed' })
        };
      }
      const server = servers.find((item) => item.name === resource.nativeName);
      const status =
        server === undefined
          ? resource.enabled === false
            ? 'not_reported'
            : 'missing'
          : typeof server.status.status === 'string'
            ? server.status.status
            : 'unknown';
      const observed = server !== undefined;
      const verified =
        resource.enabled === true
          ? observed && status === 'connected'
          : observed && status === 'disabled';
      return {
        resourceId: resource.resourceId,
        revision: resource.revision,
        kind: 'mcp',
        name: resource.name,
        nativeName: resource.nativeName,
        sourceDigest: resource.sourceDigest,
        ...(resource.transport === undefined ? {} : { transport: resource.transport }),
        ...(resource.enabled === undefined ? {} : { enabled: resource.enabled }),
        status,
        observed,
        verified,
        observedAt,
        ...(verified
          ? {}
          : {
              reasonCode:
                !observed && resource.enabled === false
                  ? 'native_inventory_omitted'
                  : 'preparation_mcp_unconfirmed'
            })
      };
    });
    const verified = resources.every((resource) => resource.verified);
    return {
      preparationId: preparation.preparationId,
      runtimeId: preparation.runtimeId,
      scopeId: preparation.scopeId,
      snapshotHash: preparation.snapshotHash,
      status: verified ? 'ready' : 'unverified',
      verified,
      observedAt,
      resources
    };
  }

  async #createSession(input: {
    readonly preparationId: string;
    readonly title?: string;
  }): Promise<RuntimeNativeSession> {
    assertUuid(input.preparationId, 'preparationId');
    const preparation = this.#store.getPreparation(input.preparationId);
    if (!preparation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The preparation was not found.',
        'preparation_not_found'
      );
    }
    this.#authorizer.authorize('session.create', {
      actor: 'local-owner',
      scopeId: preparation.scopeId,
      runtimeId: this.#runtimeId,
      preparationId: preparation.preparationId,
      workspaceDirectory: preparation.workspaceDirectory
    });
    const installation = this.#store.getInstallation(this.#runtimeId);
    if (!installation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The runtime installation is not registered.',
        'runtime_not_registered'
      );
    }
    assertExecutionSupported(installation);
    const process = this.#processManager.getManaged(preparation.processId);
    if (!process) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned native process is no longer available.',
        'process_not_available'
      );
    }
    const nativeSessionId = `ses_${descendingId()}`;
    const title = input.title ?? `workbench-${preparation.scopeId.slice(0, 8)}`;
    const createdAt = this.#now();
    const model = preparation.model;
    const row: RuntimeSessionRow = {
      nativeSessionId,
      authSource: preparation.authSource,
      runtimeId: this.#runtimeId,
      scopeId: preparation.scopeId,
      snapshotHash: preparation.snapshotHash,
      preparationId: preparation.preparationId,
      directory: preparation.workspaceDirectory,
      model,
      agentId: preparation.agentId,
      title,
      state: 'provisioning',
      createdAt,
      updatedAt: createdAt
    };
    this.#store.addSession(row);

    const client = this.#client(process);
    try {
      await client.createSession({
        id: nativeSessionId,
        title,
        directory: preparation.workspaceDirectory,
        model: {
          providerID:
            preparation.authSource === 'native_current'
              ? model.providerId
              : providerAliasFor(preparation.snapshotHash),
          id: model.modelId,
          ...(model.variant === undefined ? {} : { variant: model.variant })
        },
        agent: preparation.agentId,
        metadata: {
          owner: 'workbench',
          scopeId: preparation.scopeId,
          snapshotHash: preparation.snapshotHash,
          preparationId: preparation.preparationId
        }
      });
    } catch {
      const recovered = await this.#tryConfirmSession(row, client);
      if (recovered) return recovered;
      this.#store.updateSessionState(nativeSessionId, 'unverified');
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Native Session create outcome is unconfirmed for owned id '${nativeSessionId}'.`,
        'session_create_unconfirmed',
        { runtimeId: this.#runtimeId, sessionId: nativeSessionId }
      );
    }

    const confirmed = await this.#tryConfirmSession(row, client);
    if (confirmed) return confirmed;
    this.#store.updateSessionState(nativeSessionId, 'unverified');
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `Native Session '${nativeSessionId}' did not read back the owned identity. Query the same id to reconcile it.`,
      'session_readback_unconfirmed',
      { runtimeId: this.#runtimeId, sessionId: nativeSessionId }
    );
  }

  async #tryConfirmSession(
    row: RuntimeSessionRow,
    client: OpenCodeHttpClient
  ): Promise<RuntimeNativeSession | undefined> {
    let native: NativeSessionInfo;
    try {
      native = await client.getSession(row.nativeSessionId);
    } catch {
      return undefined;
    }
    if (!this.#sessionIdentityMatches(row, native)) return undefined;
    if (native.location.directory !== row.directory) return undefined;
    this.#store.updateSessionState(row.nativeSessionId, 'ready');
    return this.#publicSession(row.nativeSessionId);
  }

  async openExecutionPort(
    nativeSessionId: string,
    preparationId: string
  ): Promise<NativeExecutionPort> {
    return this.#track(() => this.#openExecutionPort(nativeSessionId, preparationId, false));
  }

  async openExistingExecutionPort(
    nativeSessionId: string,
    preparationId: string
  ): Promise<NativeExecutionPort | undefined> {
    return this.#track(async () => {
      const row = this.#store.getSession(nativeSessionId);
      const preparation = this.#store.getPreparation(preparationId);
      if (
        row === undefined ||
        preparation === undefined ||
        preparation.runtimeId !== row.runtimeId ||
        preparation.scopeId !== row.scopeId ||
        this.#processManager.getManaged(preparation.processId) === undefined
      ) {
        return undefined;
      }
      return this.#openExecutionPort(nativeSessionId, preparationId, false, true);
    });
  }

  async openRecoveryPort(
    nativeSessionId: string,
    preparationId: string
  ): Promise<NativeRecoveryPort> {
    return this.#track(() => this.#openExecutionPort(nativeSessionId, preparationId, true));
  }

  async #openExecutionPort(
    nativeSessionId: string,
    preparationId: string,
    recovery: boolean,
    originalOnly = false
  ): Promise<NativeRecoveryPort> {
    const row = this.#store.getSession(nativeSessionId);
    if (!row) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The owned native Session was not found.',
        'session_not_found'
      );
    }
    if (row.runtimeId !== this.#runtimeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session belongs to a different runtime installation.',
        'session_runtime_mismatch'
      );
    }
    const preparation = this.#store.getPreparation(preparationId);
    if (!preparation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The preparation was not found.',
        'preparation_not_found'
      );
    }
    if (preparation.runtimeId !== row.runtimeId || preparation.scopeId !== row.scopeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The preparation does not belong to the owned Session scope.',
        'preparation_scope_mismatch'
      );
    }
    if (!originalOnly) {
      const installation = this.#store.getInstallation(this.#runtimeId);
      if (!installation) {
        throw new RuntimeModuleError(
          'runtime_not_found',
          'The runtime installation is not registered.',
          'runtime_not_registered'
        );
      }
      assertExecutionSupported(installation);
    }
    const process = this.#processManager.getManaged(preparation.processId);
    if (originalOnly && process === undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The original native process for this Session is no longer available.',
        'process_not_available',
        { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
      );
    }
    const fallback = process === undefined;
    const client = process === undefined ? this.#clientForOwnedContext(row) : this.#client(process);
    const requireOriginalProcess = (): void => {
      if (!fallback) return;
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The original native process for this execution is no longer available.',
        'process_not_available',
        { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
      );
    };
    return {
      nativeSessionId,
      runtimeId: row.runtimeId,
      scopeId: row.scopeId,
      originalProcessAvailable: !fallback,
      originalProcessState: process !== undefined
        ? 'managed'
        : this.#store.getProcess(preparation.processId)?.state === 'closed'
          ? 'closed'
          : 'unknown',
      readSession: () =>
        this.#track(async () => {
          const current = this.#store.getSession(nativeSessionId);
          if (!current) {
            throw new RuntimeModuleError(
              'runtime_not_found',
              'The owned native Session was not found.',
              'session_not_found',
              { runtimeId: row.runtimeId, sessionId: nativeSessionId }
            );
          }
          const native = await client.getSession(nativeSessionId);
          if (recovery) {
            // Recovery never rebinds the route. It can therefore require the
            // complete currently recorded identity, not only stable fields.
            if (
              !this.#sessionIdentityMatches(current, native) ||
              native.location.directory !== current.directory
            ) {
              throw new RuntimeModuleError(
                'runtime_unavailable',
                'The owned native Session did not match its recorded identity or directory.',
                'session_identity_mismatch',
                { runtimeId: current.runtimeId, sessionId: nativeSessionId }
              );
            }
            return native;
          }
          const metadata = native.metadata ?? {};
          // This read is also used immediately before and after a legitimate
          // route rebind. Keep the execution read independent of the route;
          // ExecutionService verifies the old binding and the rebound route.
          if (
            native.id !== current.nativeSessionId ||
            native.title !== current.title ||
            metadata.owner !== 'workbench' ||
            metadata.scopeId !== current.scopeId ||
            native.location.directory !== current.directory
          ) {
            throw new RuntimeModuleError(
              'runtime_unavailable',
              'The owned native Session did not match its recorded identity or directory.',
              'session_identity_mismatch',
              { runtimeId: current.runtimeId, sessionId: nativeSessionId }
            );
          }
          return native;
        }),
      originalProcessCurrent: () =>
        process !== undefined &&
        this.#processManager.getManaged(preparation.processId) === process,
      info: () =>
        this.#track(async () => {
          if (!process) {
            throw new RuntimeModuleError(
              'runtime_unavailable',
              'The original native process for this Session is no longer available.',
              'process_not_available',
              { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
            );
          }
          if (this.#processManager.getManaged(preparation.processId) !== process) {
            throw new RuntimeModuleError(
              'runtime_unavailable',
              'The original native process generation is no longer managed.',
              'native_process_changed',
              { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
            );
          }
          const info = await client.info();
          if (
            this.#processManager.getManaged(preparation.processId) !== process ||
            info.pid !== process.pid
          ) {
            throw new RuntimeModuleError(
              'runtime_unavailable',
              'The native process identity changed while reading the Session.',
              'native_process_changed',
              { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
            );
          }
          return info;
        }),
      turnSnapshot: (input) =>
        this.#track(async () => {
          if (!process) {
            throw new RuntimeModuleError(
              'runtime_unavailable',
              'The original native process for this Session is no longer available.',
              'process_not_available',
              { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
            );
          }
          return client.sessionDiff(nativeSessionId, input.fromMessageId);
        }),
      listMessages: (order: 'asc' | 'desc' = 'asc') =>
        this.#track(() => client.listMessages(nativeSessionId, order)),
      listMessagesPage: (options = {}) =>
        this.#track(() => client.listMessagesPage(nativeSessionId, options)),
      getMessage: (messageId: string) =>
        this.#track(() => client.getSessionMessage(nativeSessionId, messageId)),
      prompt: (input) => {
        if (!recovery) requireOriginalProcess();
        return this.#track(() =>
          client.promptSession(nativeSessionId, {
            id: input.messageId,
            text: input.text,
            ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
            ...(input.signal === undefined ? {} : { signal: input.signal }),
            ...(input.resume === undefined ? {} : { resume: input.resume })
          })
        );
      },
      listInbox: () => this.#track(() => client.listInbox(nativeSessionId)),
      listPermissionRequests: () =>
        this.#track(() => client.listPermissionRequests(nativeSessionId)),
      replyPermission: (requestId, decision, message) =>
        this.#track(() =>
          message === undefined
            ? client.replyPermission(nativeSessionId, requestId, decision)
            : client.replyPermission(nativeSessionId, requestId, decision, message)
        ),
      interrupt: (options) =>
        this.#track(() =>
          options?.resume === undefined
            ? client.interrupt(nativeSessionId)
            : client.interrupt(nativeSessionId, { resume: options.resume })
        ),
      subscribe: (options = {}) =>
        client.subscribeEvents({
          types: [
            'session.execution.started',
            'session.execution.succeeded',
            'session.execution.failed',
            'session.execution.interrupted',
            'session.text.started',
            'session.text.delta',
            'session.text.ended',
            'session.reasoning.started',
            'session.reasoning.delta',
            'session.reasoning.ended',
            'session.tool.input.started',
            'session.tool.called',
            'session.tool.progress',
            'session.tool.success',
            'session.tool.failed',
            'session.idle',
            'permission.asked',
            'permission.replied'
          ],
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(options.onOpen === undefined ? {} : { onOpen: options.onOpen }),
          ...(options.onConnected === undefined ? {} : { onConnected: options.onConnected })
        }),
      rebind: (input) => {
        requireOriginalProcess();
        return this.#track(async () => {
          await client.switchModel(nativeSessionId, {
            providerID:
              preparation.authSource === 'native_current'
                ? input.model.providerId
                : providerAliasFor(preparation.snapshotHash),
            id: input.model.modelId,
            ...(input.model.variant === undefined ? {} : { variant: input.model.variant })
          });
          await client.switchAgent(nativeSessionId, input.agentId);
          await client.patchSession(nativeSessionId, {
            metadata: {
              owner: 'workbench',
              scopeId: row.scopeId,
              snapshotHash: input.snapshotHash,
              preparationId: input.preparationId
            }
          });
        });
      }
    };
  }

  async #getSession(reference: string | NativeSessionRef): Promise<RuntimeNativeSession> {
    return this.#readOwnedSession(this.#sessionId(reference));
  }

  async #reconcileSession(reference: string | NativeSessionRef): Promise<RuntimeNativeSession> {
    return this.#readOwnedSession(this.#sessionId(reference));
  }

  #sessionId(reference: string | NativeSessionRef): string {
    if (typeof reference === 'string') return reference;
    if (reference.runtimeId !== this.#runtimeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session reference belongs to a different runtime installation.',
        'session_runtime_mismatch'
      );
    }
    return reference.sessionId;
  }

  #sessionSwitchRef(sessionId: string): NativeSessionRef {
    return { runtimeId: this.#runtimeId, sessionId };
  }

  async #beginSessionSwitch(request: SessionSwitchRequest): Promise<SessionSwitchFence> {
    assertSwitchUuid(request.operationId, 'switch.operationId');
    assertSwitchUuid(request.expectedScopeId, 'switch.expectedScopeId');
    const row = this.#sessionSwitchRow(request.reference);
    if (row.scopeId !== request.expectedScopeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session does not belong to the expected role scope.',
        'session_switch_scope_mismatch',
        this.#sessionSwitchRef(row.nativeSessionId)
      );
    }
    const installation = this.#switchInstallation(row);

    // A fresh generation per acquisition prevents a late completion from
    // aliasing a newer holder that reused the caller's operation id.
    const fenceId = this.#idFactory();
    assertSwitchUuid(fenceId, 'switch.fenceId');
    const claim = this.#store.tryClaimSessionSwitch({
      nativeSessionId: row.nativeSessionId,
      claimId: fenceId,
      runtimeId: this.#runtimeId,
      scopeId: request.expectedScopeId,
      now: this.#now()
    });
    if (claim.status !== 'claimed') {
      throw this.#sessionSwitchClaimError(row, claim);
    }

    try {
      // The claim is held before any native await. The read itself must not
      // create a Session, prepare, prompt, wait, or read a credential.
      const context = this.#ownedContext(row);
      const initialInfo = await this.#readSwitchInfo(row, context);
      const first = await this.#withSwitchDeadline(row.nativeSessionId, () =>
        this.#readSessionSwitchFacts(row, context.client)
      );
      const second = await this.#withSwitchDeadline(row.nativeSessionId, () =>
        this.#readSessionSwitchFacts(row, context.client)
      );
      if (
        first.busyAt !== second.busyAt ||
        first.idleAt !== second.idleAt ||
        first.outcome !== second.outcome
      ) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The native Session changed while the switch fence was being verified.',
          'session_switch_changed',
          this.#sessionSwitchRef(row.nativeSessionId)
        );
      }
      if (this.#closing || this.#processManager.isClosing()) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The native runtime closed while the switch fence was being verified.',
          'session_switch_closed',
          this.#sessionSwitchRef(row.nativeSessionId)
        );
      }
      const currentContext = this.#ownedContext(row);
      if (
        currentContext.processId !== context.processId ||
        currentContext.process.pid !== context.process.pid ||
        currentContext.process.port !== context.process.port ||
        currentContext.process.runtimeId !== context.process.runtimeId ||
        currentContext.process.scopeId !== context.process.scopeId ||
        currentContext.process.snapshotHash !== context.process.snapshotHash
      ) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The managed native process changed while the switch fence was being verified.',
          'session_switch_process_changed',
          this.#sessionSwitchRef(row.nativeSessionId)
        );
      }
      const finalInfo = await this.#readSwitchInfo(row, currentContext);
      // The final /api/info is the last await. Recheck close and the live
      // process generation after it so a close during that await cannot leave
      // a stale valid response as a successful fence.
      if (this.#closing || this.#processManager.isClosing()) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The native runtime closed during the final switch fence read.',
          'session_switch_closed',
          this.#sessionSwitchRef(row.nativeSessionId)
        );
      }
      const finalContext = this.#ownedContext(row);
      if (
        finalContext.processId !== context.processId ||
        finalContext.process.pid !== context.process.pid ||
        finalContext.process.port !== context.process.port ||
        finalContext.process.runtimeId !== context.process.runtimeId ||
        finalContext.process.scopeId !== context.process.scopeId ||
        finalContext.process.snapshotHash !== context.process.snapshotHash
      ) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The managed native process changed during the final switch fence read.',
          'session_switch_process_changed',
          this.#sessionSwitchRef(row.nativeSessionId)
        );
      }
      if (finalInfo.version !== initialInfo.version || finalInfo.pid !== initialInfo.pid) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The native installation version changed during the switch fence.',
          'session_switch_version_changed',
          this.#sessionSwitchRef(row.nativeSessionId)
        );
      }
      const currentInstallation = this.#store.getInstallation(row.runtimeId);
      if (
        !currentInstallation ||
        currentInstallation.version !== installation.version ||
        currentInstallation.executablePath !== installation.executablePath
      ) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The registered native installation changed during the switch fence.',
          'session_switch_installation_changed',
          this.#sessionSwitchRef(row.nativeSessionId)
        );
      }
      if (!this.#store.getSessionSwitchClaim(row.nativeSessionId, fenceId)) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The switch claim is no longer held by this acquisition.',
          'session_switch_claim_lost',
          this.#sessionSwitchRef(row.nativeSessionId)
        );
      }
      const currentRow = this.#store.getSession(row.nativeSessionId);
      if (!currentRow || !this.#sameSessionSwitchRow(row, currentRow)) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The owned native Session changed while the switch fence was being verified.',
          'session_switch_changed',
          this.#sessionSwitchRef(row.nativeSessionId)
        );
      }
      return {
        fenceId,
        operationId: request.operationId,
        runtimeId: row.runtimeId,
        scopeId: row.scopeId,
        nativeSessionId: row.nativeSessionId,
        observedAt: this.#now(),
        native: {
          busyAt: second.busyAt,
          idleAt: second.idleAt,
          outcome: second.outcome
        }
      };
    } catch (error) {
      // Only this exact acquisition's claim may be cleared. A late completion
      // never releases a newer generation even when the caller reused its
      // operation id.
      try {
        this.#store.releaseSessionSwitchClaim(row.nativeSessionId, fenceId);
      } catch {
        // Preserve the original refusal/unknown result.
      }
      throw this.#sessionSwitchFailure(error, row);
    }
  }

  async #releaseSessionSwitch(
    request: SessionSwitchReleaseRequest
  ): Promise<SessionSwitchRelease> {
    assertSwitchUuid(request.operationId, 'switch.operationId');
    assertSwitchUuid(request.fenceId, 'switch.fenceId');
    const row = this.#sessionSwitchRow(request.reference);
    return {
      fenceId: request.fenceId,
      released: this.#store.releaseSessionSwitchClaim(row.nativeSessionId, request.fenceId)
    };
  }

  #sessionSwitchRow(reference: NativeSessionRef): RuntimeSessionRow {
    if (typeof reference !== 'object' || reference === null) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'switch.reference' must be an owned native Session reference.",
        'invalid_native_session_ref'
      );
    }
    assertSwitchUuid(reference.runtimeId, 'switch.reference.runtimeId');
    if (typeof reference.sessionId !== 'string' || reference.sessionId.trim() === '') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'switch.reference.sessionId' must be a non-empty string.",
        'invalid_native_session_ref'
      );
    }
    if (reference.runtimeId !== this.#runtimeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session reference belongs to a different runtime installation.',
        'session_runtime_mismatch'
      );
    }
    const row = this.#store.getSession(reference.sessionId);
    if (!row) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The owned native Session was not found.',
        'session_not_found',
        this.#sessionSwitchRef(reference.sessionId)
      );
    }
    if (row.runtimeId !== this.#runtimeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session belongs to a different runtime installation.',
        'session_runtime_mismatch',
        this.#sessionSwitchRef(row.nativeSessionId)
      );
    }
    return row;
  }

  #switchInstallation(row: RuntimeSessionRow): RuntimeInstallation {
    const installation = this.#store.getInstallation(row.runtimeId);
    if (
      !installation ||
      installation.runtimeId !== row.runtimeId ||
      installation.kind !== 'opencode'
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The registered native installation is not available for the switch fence.',
        'session_switch_installation_unavailable',
        this.#sessionSwitchRef(row.nativeSessionId)
      );
    }
    if (!isExactSwitchVersion(installation.version)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The switch fence requires the exact verified OpenCode 2.2.7 installation.',
        'session_switch_version_unsupported',
        this.#sessionSwitchRef(row.nativeSessionId)
      );
    }
    return installation;
  }

  async #readSwitchInfo(
    row: RuntimeSessionRow,
    context: { readonly client: OpenCodeHttpClient; readonly process: ManagedProcess }
  ): Promise<{ readonly version: string; readonly pid: number }> {
    let info: { readonly version: string; readonly pid: number };
    try {
      info = await context.client.info();
    } catch (error) {
      if (error instanceof OpenCodeApiError && error.status !== 401 && error.status !== 403) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The native installation version could not be read for the switch fence.',
          'session_switch_version_unavailable',
          this.#sessionSwitchRef(row.nativeSessionId)
        );
      }
      throw error;
    }
    if (!isExactSwitchVersion(info.version)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The selected native process is not the exact verified OpenCode 2.2.7 version.',
        'session_switch_version_unsupported',
        this.#sessionSwitchRef(row.nativeSessionId)
      );
    }
    if (info.pid !== context.process.pid) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native process identity did not match the managed process.',
        'session_switch_process_changed',
        this.#sessionSwitchRef(row.nativeSessionId)
      );
    }
    return { version: info.version, pid: info.pid };
  }

  async #readSessionSwitchFacts(
    row: RuntimeSessionRow,
    client: OpenCodeHttpClient
  ): Promise<{
    readonly busyAt: number;
    readonly idleAt: number;
    readonly outcome: 'succeeded' | 'failed' | 'interrupted';
  }> {
    const active = await this.#readSwitchNative(row, 'active', () =>
      client.listActiveSessions()
    );
    if (active.has(row.nativeSessionId)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session still has a foreground drain.',
        'session_switch_foreground_active',
        this.#sessionSwitchRef(row.nativeSessionId)
      );
    }

    const jobs = await this.#readSwitchNative(row, 'background', () =>
      client.listBackgroundJobs(row.nativeSessionId)
    );
    if (jobs.length > 0) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session still has background or subagent work.',
        'session_switch_background_jobs',
        this.#sessionSwitchRef(row.nativeSessionId)
      );
    }

    const inbox = await this.#readSwitchNative(row, 'inbox', () =>
      client.listInbox(row.nativeSessionId)
    );
    if (inbox.length > 0) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session still has undelivered inbox work.',
        'session_switch_inbox_pending',
        this.#sessionSwitchRef(row.nativeSessionId)
      );
    }

    const permissions = await this.#readSwitchNative(row, 'approval', () =>
      client.listPermissionRequests(row.nativeSessionId)
    );
    if (permissions.length > 0) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session still has a pending permission request.',
        'session_switch_approval_pending',
        this.#sessionSwitchRef(row.nativeSessionId)
      );
    }

    const forms = await this.#readSwitchNative(row, 'form', () =>
      client.listForms(row.nativeSessionId)
    );
    if (forms.length > 0) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session still has a pending form.',
        'session_switch_form_pending',
        this.#sessionSwitchRef(row.nativeSessionId)
      );
    }

    const compactions = await this.#readSwitchNative(row, 'tail', () =>
      client.listMessagesPage(row.nativeSessionId, {
        order: 'desc',
        limit: 20,
        type: 'compaction'
      })
    );
    if (
      compactions.messages.some(
        (message) => message.type === 'compaction' && message.status === 'running'
      )
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session still has a running compaction.',
        'session_switch_compaction_running',
        this.#sessionSwitchRef(row.nativeSessionId)
      );
    }

    const shells = await this.#readSwitchNative(row, 'tail', () =>
      client.listMessagesPage(row.nativeSessionId, {
        order: 'desc',
        limit: 20,
        type: 'shell'
      })
    );
    if (
      shells.messages.some(
        (message) => message.type === 'shell' && message.status === 'running'
      )
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session still has a running shell.',
        'session_switch_shell_running',
        this.#sessionSwitchRef(row.nativeSessionId)
      );
    }

    const assistants = await this.#readSwitchNative(row, 'tail', () =>
      client.listMessagesPage(row.nativeSessionId, {
        order: 'desc',
        limit: 20,
        type: 'assistant'
      })
    );
    if (assistants.messages[0]?.retry !== undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session still has a scheduled retry.',
        'session_switch_retry_pending',
        this.#sessionSwitchRef(row.nativeSessionId)
      );
    }

    // Read the lifecycle watermark last so each pass brackets the other
    // inventories rather than sampling before them.
    const native = await client.getSession(row.nativeSessionId);
    if (
      !this.#sessionIdentityMatches(row, native) ||
      native.location.directory !== row.directory
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned native Session did not match its recorded identity or directory.',
        'session_switch_identity_mismatch',
        this.#sessionSwitchRef(row.nativeSessionId)
      );
    }
    if (native.revert !== undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session still has a staged revert.',
        'session_switch_revert_pending',
        this.#sessionSwitchRef(row.nativeSessionId)
      );
    }
    if (
      native.outcome === undefined ||
      native.time.busy === undefined ||
      native.time.idle === undefined
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session has no complete terminal idle watermark.',
        'session_switch_idle_unverified',
        this.#sessionSwitchRef(row.nativeSessionId)
      );
    }
    // A new execution can start within the same millisecond as the previous
    // terminal. Equality is therefore not a safe idle fact.
    if (native.time.idle <= native.time.busy) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session is busy or its idle watermark is not strictly newer than its last start.',
        'session_switch_native_busy',
        this.#sessionSwitchRef(row.nativeSessionId)
      );
    }

    return {
      busyAt: native.time.busy,
      idleAt: native.time.idle,
      outcome: native.outcome
    };
  }

  async #readSwitchNative<T>(
    row: RuntimeSessionRow,
    operation: 'active' | 'background' | 'inbox' | 'approval' | 'form' | 'tail',
    read: () => Promise<T>
  ): Promise<T> {
    try {
      return await read();
    } catch (error) {
      if (error instanceof OpenCodeApiError && error.status !== 401 && error.status !== 403) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `The native Session could not verify its ${operation} facts.`,
          `session_switch_${operation}_unavailable`,
          this.#sessionSwitchRef(row.nativeSessionId)
        );
      }
      throw error;
    }
  }

  async #withSwitchDeadline<T>(sessionId: string, read: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        read(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(
              new RuntimeModuleError(
                'runtime_unavailable',
                'The native Session did not answer the switch fence read in time.',
                'session_switch_timeout',
                this.#sessionSwitchRef(sessionId)
              )
            );
          }, this.#sessionSwitchTimeoutMs);
        })
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  #sessionSwitchClaimError(
    row: RuntimeSessionRow,
    claim:
      | { readonly status: 'not_owned' }
      | { readonly status: 'scope_mismatch' }
      | { readonly status: 'not_ready' }
      | { readonly status: 'active_execution'; readonly executionId: string }
      | { readonly status: 'unresolved_execution'; readonly executionId: string }
      | {
          readonly status: 'session_claim';
          readonly claimId: string;
          readonly kind: string;
        }
      | { readonly status: 'pending_move'; readonly reservationId: string }
  ): RuntimeModuleError {
    const nativeSessionRef = this.#sessionSwitchRef(row.nativeSessionId);
    switch (claim.status) {
      case 'not_owned':
        return new RuntimeModuleError(
          'runtime_not_found',
          'The owned native Session was not found.',
          'session_not_found',
          nativeSessionRef
        );
      case 'scope_mismatch':
        return new RuntimeModuleError(
          'runtime_unavailable',
          'The native Session does not belong to the expected role scope.',
          'session_switch_scope_mismatch',
          nativeSessionRef
        );
      case 'not_ready':
        return new RuntimeModuleError(
          'runtime_unavailable',
          'The native Session is not ready for a switch fence.',
          'session_switch_session_unready',
          nativeSessionRef
        );
      case 'active_execution':
        return new RuntimeModuleError(
          'runtime_unavailable',
          'The native Session still has an active execution.',
          'session_switch_active_execution',
          nativeSessionRef
        );
      case 'unresolved_execution':
        return new RuntimeModuleError(
          'runtime_unavailable',
          'The native Session still has an unresolved execution.',
          'session_switch_unresolved_execution',
          nativeSessionRef
        );
      case 'session_claim':
        return new RuntimeModuleError(
          'runtime_unavailable',
          'The native Session already has an execution, move, permission, recovery or switch claim.',
          'session_switch_claim_busy',
          nativeSessionRef
        );
      case 'pending_move':
        return new RuntimeModuleError(
          'runtime_unavailable',
          'The native Session has a pending move reservation.',
          'session_switch_pending_move',
          nativeSessionRef
        );
    }
  }

  #sessionSwitchFailure(error: unknown, row: RuntimeSessionRow): RuntimeModuleError {
    if (error instanceof RuntimeModuleError) {
      if (error.reasonCode?.startsWith('session_switch_')) return error;
      if (error.reasonCode === 'process_not_available') {
        return new RuntimeModuleError(
          'runtime_unavailable',
          'The owned native process is no longer available for the switch fence.',
          'session_switch_no_live_process',
          this.#sessionSwitchRef(row.nativeSessionId)
        );
      }
      if (
        error.reasonCode === 'runtime_closed' ||
        error.reasonCode === 'runtime_module_closed'
      ) {
        return new RuntimeModuleError(
          'runtime_unavailable',
          'The native runtime closed during the switch fence.',
          'session_switch_closed',
          this.#sessionSwitchRef(row.nativeSessionId)
        );
      }
      return new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session could not be verified for a switch fence.',
        'session_switch_native_unverified',
        this.#sessionSwitchRef(row.nativeSessionId)
      );
    }
    if (error instanceof OpenCodeApiError) {
      if (error.status === 404) {
        return new RuntimeModuleError(
          'runtime_unavailable',
          'The owned native Session was not found by the native runtime.',
          'session_switch_not_found',
          this.#sessionSwitchRef(row.nativeSessionId)
        );
      }
      if (error.status === 401 || error.status === 403) {
        return new RuntimeModuleError(
          'runtime_unavailable',
          'The native runtime did not authorize the switch fence read.',
          'session_switch_permission_mismatch',
          this.#sessionSwitchRef(row.nativeSessionId)
        );
      }
      return new RuntimeModuleError(
        'runtime_unavailable',
        'The native runtime did not answer the switch fence read.',
        'session_switch_native_unavailable',
        this.#sessionSwitchRef(row.nativeSessionId)
      );
    }
    if (error instanceof OpenCodeProtocolError) {
      return new RuntimeModuleError(
        'runtime_unavailable',
        'The native switch fence response was not usable.',
        'session_switch_native_unverified',
        this.#sessionSwitchRef(row.nativeSessionId)
      );
    }
    return new RuntimeModuleError(
      'runtime_unavailable',
      'The switch fence did not reach a proved result.',
      'session_switch_unknown',
      this.#sessionSwitchRef(row.nativeSessionId)
    );
  }

  #sameSessionSwitchRow(left: RuntimeSessionRow, right: RuntimeSessionRow): boolean {
    return (
      left.runtimeId === right.runtimeId &&
      left.scopeId === right.scopeId &&
      left.authSource === right.authSource &&
      left.snapshotHash === right.snapshotHash &&
      left.preparationId === right.preparationId &&
      left.directory === right.directory &&
      left.agentId === right.agentId &&
      left.title === right.title &&
      left.state === right.state &&
      left.model.providerId === right.model.providerId &&
      left.model.modelId === right.model.modelId &&
      left.model.variant === right.model.variant
    );
  }

  #invalidPermissions(message: string): RuntimeModuleError {
    return new RuntimeModuleError('runtime_unavailable', message, 'invalid_permissions');
  }

  #permissionRow(reference: string | NativeSessionRef): RuntimeSessionRow {
    const nativeSessionId = this.#sessionId(reference);
    const row = this.#store.getSession(nativeSessionId);
    if (!row) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The owned native Session was not found.',
        'session_not_found'
      );
    }
    if (row.runtimeId !== this.#runtimeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session belongs to a different runtime installation.',
        'session_runtime_mismatch'
      );
    }
    return row;
  }

  #permissionRules(native: NativeSessionInfo): readonly RuntimePermissionRule[] | null {
    try {
      return nativeToPublicRules(native.permissions) ?? null;
    } catch {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session permission policy is outside the supported public bounds.',
        'permissions_unsupported'
      );
    }
  }

  #permissionIdentityValid(row: RuntimeSessionRow, native: NativeSessionInfo): boolean {
    return this.#sessionIdentityMatches(row, native) && native.location.directory === row.directory;
  }

  async #readPermissionsNative(
    row: RuntimeSessionRow,
    client: OpenCodeHttpClient
  ): Promise<NativeSessionInfo> {
    let native: NativeSessionInfo;
    try {
      native = await client.getSession(row.nativeSessionId);
    } catch (error) {
      const notFound = error instanceof OpenCodeApiError && error.status === 404;
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `The owned native Session '${row.nativeSessionId}' could not be read for permissions.`,
        notFound ? 'session_permissions_not_found' : 'session_permissions_unavailable',
        { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
      );
    }
    if (!this.#permissionIdentityValid(row, native)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `The owned native Session '${row.nativeSessionId}' did not match its recorded identity.`,
        'session_identity_mismatch',
        { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
      );
    }
    return native;
  }

  async #getPermissions(
    reference: string | NativeSessionRef
  ): Promise<RuntimeSessionPermissionPolicy> {
    const row = this.#permissionRow(reference);
    this.#authorizer.authorize('session.permissions.get', {
      actor: 'local-owner',
      scopeId: row.scopeId,
      runtimeId: row.runtimeId,
      nativeSessionId: row.nativeSessionId,
      workspaceDirectory: row.directory
    });
    const client = this.#clientForOwnedContext(row);
    const native = await this.#readPermissionsNative(row, client);
    const rules = this.#permissionRules(native);
    return publicPolicy(row.nativeSessionId, row.runtimeId, rules, this.#now());
  }

  #permissionReceipt(
    operationId: string,
    row: RuntimeSessionRow,
    status: RuntimeSessionPermissionReceipt['status'],
    extra: {
      readonly policy?: RuntimeSessionPermissionPolicy;
      readonly reasonCode?: string;
    } = {}
  ): RuntimeSessionPermissionReceipt {
    return {
      contractVersion: 'workbench.v1',
      operationId,
      nativeSessionRef: { runtimeId: row.runtimeId, sessionId: row.nativeSessionId },
      status,
      ...(extra.policy === undefined ? {} : { policy: extra.policy }),
      ...(extra.reasonCode === undefined ? {} : { reasonCode: extra.reasonCode })
    };
  }

  #storedPermissionReceipt(operationId: string): RuntimeSessionPermissionReceipt | undefined {
    const operation = this.#store.getPermissionOperation(operationId);
    if (operation?.receiptJson === undefined) return undefined;
    try {
      const parsed = JSON.parse(operation.receiptJson) as RuntimeSessionPermissionReceipt;
      if (parsed && parsed.operationId === operationId) return parsed;
    } catch {
      // A malformed stored receipt is reported as unconfirmed below.
    }
    return undefined;
  }

  async #replayPermissionOperation(
    row: RuntimeSessionRow,
    request: RuntimeSessionPermissionUpdate,
    rules: readonly RuntimePermissionRule[] | null,
    stored: RuntimeSessionPermissionReceipt | undefined
  ): Promise<RuntimeSessionPermissionReceipt | undefined> {
    let policy: RuntimeSessionPermissionPolicy;
    try {
      const client = this.#clientForOwnedContext(row);
      const native = await this.#readPermissionsNative(row, client);
      const observed = this.#permissionRules(native);
      policy = publicPolicy(row.nativeSessionId, row.runtimeId, observed, this.#now());
    } catch {
      return undefined;
    }
    if (policy.revision !== permissionRevision(row.nativeSessionId, rules)) {
      return undefined;
    }
    const receipt = this.#permissionReceipt(request.operationId, row, 'applied', { policy });
    this.#store.setPermissionOperationReceipt(
      request.operationId,
      'applied',
      JSON.stringify(receipt),
      this.#now()
    );
    this.#store.releasePermissionClaim(row.nativeSessionId, request.operationId);
    return this.#storedPermissionReceipt(request.operationId) ?? receipt;
  }

  async #legacyNullNoopConvergence(
    row: RuntimeSessionRow,
    request: RuntimeSessionPermissionUpdate,
    rules: readonly RuntimePermissionRule[] | null,
    operation: import('./store.js').RuntimePermissionOperationRow,
    stored: RuntimeSessionPermissionReceipt | undefined
  ): Promise<RuntimeSessionPermissionReceipt | undefined> {
    if (
      rules !== null ||
      stored?.status !== 'unknown' ||
      stored.reasonCode !== 'permission_readback_mismatch' ||
      operation.phase !== 'acknowledged' ||
      operation.expectedRevision === undefined
    ) {
      return undefined;
    }
    // The old implementation only wrote permission_readback_mismatch after the
    // PATCH promise resolved successfully. This branch is therefore limited to
    // that acknowledged legacy shape, not a generic stable-read release.
    const legacyProcesses = this.#store
      .listProcessesForContext(row.runtimeId, row.scopeId, row.snapshotHash)
      .filter((process) => process.createdAt <= operation.createdAt);
    if (legacyProcesses.length === 0) return undefined;
    for (const process of legacyProcesses) {
      if (process.state !== 'closed') return undefined;
      if (this.#processManager.getManaged(process.processId) !== undefined) return undefined;
    }
    let client: OpenCodeHttpClient;
    let native: NativeSessionInfo;
    try {
      client = this.#clientForOwnedContext(row);
      native = await this.#readPermissionsNative(row, client);
    } catch {
      return undefined;
    }
    const observed = this.#permissionRules(native);
    if (permissionRevision(row.nativeSessionId, observed) !== operation.expectedRevision) {
      return undefined;
    }
    const receipt = this.#permissionReceipt(request.operationId, row, 'rejected', {
      reasonCode: 'permission_clear_unsupported'
    });
    const updated = this.#store.setPermissionOperationReceipt(
      request.operationId,
      'rejected',
      JSON.stringify(receipt),
      this.#now()
    );
    if (!updated) return this.#storedPermissionReceipt(request.operationId);
    this.#store.releasePermissionClaim(row.nativeSessionId, request.operationId);
    return receipt;
  }

  async #updatePermissions(
    reference: string | NativeSessionRef,
    request: RuntimeSessionPermissionUpdate
  ): Promise<RuntimeSessionPermissionReceipt> {
    assertUuid(request.operationId, 'permissions.operationId');
    if (typeof request.expectedRevision !== 'string' || request.expectedRevision.length === 0) {
      throw this.#invalidPermissions("'permissions.expectedRevision' must be a non-empty string.");
    }
    if (request.expectedRevision.length > 512) {
      throw this.#invalidPermissions("'permissions.expectedRevision' is too long.");
    }
    let rules: readonly RuntimePermissionRule[] | null;
    try {
      rules = validatePermissionRules(request.rules);
    } catch {
      throw this.#invalidPermissions('The requested permission rules are not supported.');
    }
    const row = this.#permissionRow(reference);
    this.#authorizer.authorize('session.permissions.update', {
      actor: 'local-owner',
      scopeId: row.scopeId,
      runtimeId: row.runtimeId,
      nativeSessionId: row.nativeSessionId,
      workspaceDirectory: row.directory,
      operationId: request.operationId,
      expectedRevision: request.expectedRevision,
      permissionRules: rules
    });
    const requestHash = createHash('sha256')
      .update(canonical({ session: row.nativeSessionId, expectedRevision: request.expectedRevision, rules }))
      .digest('hex');

    // Existing operations are queried before the new-null compatibility check
    // so an old acknowledged null operation can still be inspected.
    const existing = this.#store.getPermissionOperation(request.operationId);
    if (existing !== undefined) {
      if (
        existing.requestHash !== requestHash ||
        existing.nativeSessionId !== row.nativeSessionId ||
        existing.expectedRevision !== request.expectedRevision
      ) {
        return this.#permissionReceipt(request.operationId, row, 'rejected', {
          reasonCode: 'operation_conflict'
        });
      }
      const stored = this.#storedPermissionReceipt(request.operationId);
      if (stored !== undefined && stored.status !== 'unknown') return stored;
      const legacy = await this.#legacyNullNoopConvergence(
        row,
        request,
        rules,
        existing,
        stored
      );
      if (legacy !== undefined) return legacy;
      if (existing.phase === 'acknowledged' && stored?.status === 'unknown') {
        const converged = await this.#replayPermissionOperation(row, request, rules, stored);
        if (converged !== undefined) return converged;
      }
      return (
        stored ??
        this.#permissionReceipt(request.operationId, row, 'unknown', {
          reasonCode: 'permission_operation_in_progress'
        })
      );
    }

    if (rules === null) {
      return this.#permissionReceipt(request.operationId, row, 'rejected', {
        reasonCode: 'permission_clear_unsupported'
      });
    }

    let context: { readonly client: OpenCodeHttpClient; readonly processId: string; readonly process: ManagedProcess };
    try {
      context = this.#ownedContext(row);
    } catch {
      return this.#permissionReceipt(request.operationId, row, 'rejected', {
        reasonCode: 'session_permissions_unavailable'
      });
    }
    const begun = this.#store.tryBeginPermissionOperation({
      operationId: request.operationId,
      requestHash,
      nativeSessionId: row.nativeSessionId,
      runtimeId: row.runtimeId,
      expectedRevision: request.expectedRevision,
      targetRules: rules,
      now: this.#now()
    });
    if (begun.status === 'session_busy') {
      const receipt = this.#permissionReceipt(request.operationId, row, 'busy', {
        reasonCode: 'session_busy'
      });
      this.#store.recordPermissionOperation({
        operationId: request.operationId,
        requestHash,
        nativeSessionId: row.nativeSessionId,
        runtimeId: row.runtimeId,
        expectedRevision: request.expectedRevision,
        receiptJson: JSON.stringify(receipt),
        now: this.#now()
      });
      return receipt;
    }
    if (begun.status === 'operation_exists') {
      const stored = this.#storedPermissionReceipt(request.operationId);
      return (
        stored ??
        this.#permissionReceipt(request.operationId, row, 'unknown', {
          reasonCode: 'permission_operation_in_progress'
        })
      );
    }

    const finish = (
      status: 'applied' | 'busy' | 'rejected' | 'unknown',
      reasonCode?: string,
      policy?: RuntimeSessionPermissionPolicy
    ): RuntimeSessionPermissionReceipt => {
      const receipt = this.#permissionReceipt(request.operationId, row, status, {
        ...(reasonCode === undefined ? {} : { reasonCode }),
        ...(policy === undefined ? {} : { policy })
      });
      const updated = this.#store.setPermissionOperationReceipt(
        request.operationId,
        status,
        JSON.stringify(receipt),
        this.#now()
      );
      if (!updated) {
        return this.#storedPermissionReceipt(request.operationId) ?? receipt;
      }
      if (status !== 'unknown') {
        this.#store.releasePermissionClaim(row.nativeSessionId, request.operationId);
      }
      return receipt;
    };

    let native: NativeSessionInfo;
    try {
      native = await this.#readPermissionsNative(row, context.client);
    } catch {
      return finish('rejected', 'session_permissions_unavailable');
    }

    const busy = native.time.busy;
    const idle = native.time.idle;
    if (busy !== undefined && (idle === undefined || idle < busy)) {
      return finish('busy', 'session_busy');
    }
    try {
      const inbox = await context.client.listInbox(row.nativeSessionId);
      if (inbox.length > 0) return finish('busy', 'session_inbox_pending');
    } catch {
      return finish('rejected', 'session_permissions_precondition_unconfirmed');
    }
    try {
      const approvals = await context.client.listPermissionRequests(row.nativeSessionId);
      if (approvals.length > 0) return finish('busy', 'session_approval_pending');
    } catch {
      return finish('rejected', 'session_permissions_precondition_unconfirmed');
    }

    const currentRules = this.#permissionRules(native);
    const currentRevision = permissionRevision(row.nativeSessionId, currentRules);
    if (currentRevision !== request.expectedRevision) {
      return finish('rejected', 'permission_revision_conflict');
    }

    // Fence the single dispatch after all preconditions. A late/failed dispatch
    // can never inherit a newer claim or target.
    if (
      !this.#store.beginPermissionDispatch({
        operationId: request.operationId,
        nativeSessionId: row.nativeSessionId,
        senderProcessId: context.processId,
        targetRulesJson: JSON.stringify(rules),
        now: this.#now()
      })
    ) {
      return (
        this.#storedPermissionReceipt(request.operationId) ??
        this.#permissionReceipt(request.operationId, row, 'unknown', {
          reasonCode: 'permission_dispatch_fenced'
        })
      );
    }

    try {
      await context.client.patchSession(row.nativeSessionId, {
        permissions: publicToNativeRules(rules)
      });
      this.#store.markPermissionAcknowledged(request.operationId, this.#now());
    } catch (error) {
      const explicitRejection =
        error instanceof OpenCodeApiError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408 &&
        error.status !== 429;
      return explicitRejection
        ? finish('rejected', 'permission_update_rejected')
        : finish('unknown', 'permission_update_unknown');
    }

    let readback: NativeSessionInfo;
    try {
      readback = await this.#readPermissionsNative(row, context.client);
    } catch {
      return finish('unknown', 'permission_readback_unconfirmed');
    }
    let readbackRules: readonly RuntimePermissionRule[] | null;
    try {
      readbackRules = this.#permissionRules(readback);
    } catch {
      return finish('unknown', 'permission_readback_unconfirmed');
    }
    const appliedRevision = permissionRevision(row.nativeSessionId, readbackRules);
    if (appliedRevision !== permissionRevision(row.nativeSessionId, rules)) {
      return finish('unknown', 'permission_readback_mismatch');
    }
    const policy = publicPolicy(row.nativeSessionId, row.runtimeId, readbackRules, this.#now());
    return finish('applied', undefined, policy);
  }

  #moveReceipt(
    reservationId: string,
    fromDirectory: string,
    targetDirectory: string,
    attemptId: string | undefined
  ) {
    return attemptId === undefined
      ? undefined
      : {
          attemptId,
          reservationId,
          fromDirectory,
          targetDirectory,
          completedAt: this.#now()
        };
  }

  #moveUnconfirmed(row: SessionExpectation, message: string): RuntimeModuleError {
    return new RuntimeModuleError(
      'runtime_unavailable',
      message,
      'session_move_unconfirmed',
      { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
    );
  }

  async #readOwnedSession(nativeSessionId: string): Promise<RuntimeNativeSession> {
    const row = this.#store.getSession(nativeSessionId);
    if (!row) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The owned native Session was not found.',
        'session_not_found'
      );
    }
    if (row.state !== 'ready' && row.state !== 'unverified') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned native Session is not ready for confirmation.',
        'session_not_ready'
      );
    }
    const storedMove = this.#store.getPendingMove(row.nativeSessionId);
    const pendingMove = storedMove?.state === 'pending' ? storedMove : undefined;
    this.#authorizer.authorize('session.get', {
      actor: 'local-owner',
      scopeId: row.scopeId,
      runtimeId: row.runtimeId,
      nativeSessionId: row.nativeSessionId,
      workspaceDirectory: row.directory,
      ...(pendingMove === undefined ? {} : { targetDirectory: pendingMove.targetDirectory })
    });
    const client = this.#clientForOwnedContext(row);
    let native: NativeSessionInfo;
    try {
      native = await client.getSession(row.nativeSessionId);
    } catch (error) {
      const notFound = error instanceof OpenCodeApiError && error.status === 404;
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `The owned native Session '${row.nativeSessionId}' could not be confirmed.`,
        notFound ? 'session_reconcile_not_found' : 'session_reconcile_failed',
        { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
      );
    }
    if (!this.#sessionIdentityMatches(row, native)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `The owned native Session '${row.nativeSessionId}' did not match its recorded identity.`,
        'session_identity_mismatch',
        { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
      );
    }
    const currentMove = this.#store.getPendingMove(row.nativeSessionId);
    if (pendingMove !== undefined) {
      if (native.location.directory !== pendingMove.targetDirectory) {
        throw this.#moveUnconfirmed(
          row,
          `Move for native Session '${row.nativeSessionId}' is still awaiting its target location.`
        );
      }
      const completed = this.#store.completeMove(
        row.nativeSessionId,
        pendingMove.reservationId,
        row.directory,
        pendingMove.targetDirectory,
        this.#moveReceipt(
          pendingMove.reservationId,
          row.directory,
          pendingMove.targetDirectory,
          pendingMove.attemptId
        )
      );
      if (!completed) {
        throw this.#moveUnconfirmed(
          row,
          `The observed move reservation for native Session '${row.nativeSessionId}' is no longer current.`
        );
      }
    } else if (currentMove?.state === 'pending') {
      throw this.#moveUnconfirmed(
        row,
        `A newer move reservation for native Session '${row.nativeSessionId}' started while this read was in flight.`
      );
    } else if (native.location.directory !== row.directory) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `The owned native Session '${row.nativeSessionId}' did not match its recorded location.`,
        'session_identity_mismatch',
        { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
      );
    }
    if (row.state !== 'ready') this.#store.updateSessionState(row.nativeSessionId, 'ready');
    return this.#publicSession(row.nativeSessionId);
  }

  #ensureMoveClaim(row: RuntimeSessionRow, reservationId: string): void {
    const existing = this.#store.getSessionClaim(row.nativeSessionId);
    if (existing !== undefined) {
      if (existing.claimId === reservationId && existing.kind === 'move') return;
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session is held by another execution or move.',
        'session_busy',
        { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
      );
    }
    if (!this.#store.tryClaimSession(row.nativeSessionId, reservationId, 'move', this.#now())) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session is held by another execution or move.',
        'session_busy',
        { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
      );
    }
  }

  async #verifyMove(
    request: RuntimeSessionMoveVerificationRequest
  ): Promise<RuntimeSessionMoveVerification> {
    const reference = request.reference;
    const attemptId = request.attemptId;
    if (typeof attemptId !== 'string' || attemptId.trim() === '') {
      return { status: 'unresolved', reasonCode: 'session_move_attempt_required' };
    }
    let target: string;
    let from: string;
    try {
      target = accessibleWorkspace(request.targetDirectory);
      from = accessibleWorkspace(request.fromDirectory);
    } catch {
      return { status: 'unresolved', reasonCode: 'session_move_unverified' };
    }
    const row = this.#store.getSession(reference.sessionId);
    if (!row) return { status: 'rejected', reasonCode: 'session_not_found' };
    if (row.runtimeId !== reference.runtimeId) {
      return { status: 'rejected', reasonCode: 'session_runtime_mismatch' };
    }
    // No positive fact leaves this method before the exact owned read action
    // is authorized, including a cached completion receipt.
    try {
      this.#authorizer.authorize('session.get', {
        actor: 'local-owner',
        scopeId: row.scopeId,
        runtimeId: row.runtimeId,
        nativeSessionId: row.nativeSessionId,
        workspaceDirectory: from,
        targetDirectory: target
      });
    } catch (error) {
      return {
        status: 'unresolved',
        reasonCode:
          error instanceof RuntimeModuleError
            ? error.reasonCode ?? 'session_read_denied'
            : 'session_read_denied'
      };
    }

    const storedMove = this.#store.getPendingMove(row.nativeSessionId);
    const pendingMove = storedMove?.state === 'pending' ? storedMove : undefined;
    if (pendingMove !== undefined) {
      if (
        pendingMove.attemptId !== attemptId ||
        pendingMove.fromDirectory !== from ||
        pendingMove.targetDirectory !== target
      ) {
        return { status: 'unresolved', reasonCode: 'session_move_attempt_mismatch' };
      }
      let client: OpenCodeHttpClient;
      try {
        client = this.#sessionClient(row);
      } catch {
        // No managed context is available. A lost ACK may already have mutated
        // the original Session, so this is unresolved, never a rejection.
        return { status: 'unresolved', reasonCode: 'process_not_available' };
      }
      let native: NativeSessionInfo;
      try {
        native = await client.getSession(row.nativeSessionId);
      } catch {
        return { status: 'unresolved', reasonCode: 'session_reconcile_failed' };
      }
      if (!this.#sessionIdentityMatches(row, native)) {
        return { status: 'unresolved', reasonCode: 'session_move_identity_mismatch' };
      }
      if (native.location.directory !== target) {
        return { status: 'unresolved', reasonCode: 'session_move_unconfirmed' };
      }
      const completed = this.#store.completeMove(
        row.nativeSessionId,
        pendingMove.reservationId,
        from,
        target,
        this.#moveReceipt(pendingMove.reservationId, from, target, attemptId)
      );
      if (!completed) {
        return { status: 'unresolved', reasonCode: 'session_move_unconfirmed' };
      }
      return {
        status: 'confirmed',
        runtimeId: row.runtimeId,
        sessionId: row.nativeSessionId,
        directory: target
      };
    }

    if (
      storedMove?.state === 'rejected' &&
      storedMove.attemptId === attemptId &&
      storedMove.fromDirectory === from &&
      storedMove.targetDirectory === target &&
      row.directory === from
    ) {
      return { status: 'rejected', reasonCode: 'session_move_rejected' };
    }
    const receipt = this.#store.getMoveReceipt(row.nativeSessionId);
    if (
      receipt !== undefined &&
      receipt.attemptId === attemptId &&
      receipt.fromDirectory === from &&
      receipt.targetDirectory === target &&
      row.directory === target
    ) {
      return {
        status: 'confirmed',
        runtimeId: row.runtimeId,
        sessionId: row.nativeSessionId,
        directory: target
      };
    }
    return { status: 'unresolved', reasonCode: 'session_move_not_pending' };
  }

  async #moveSession(
    nativeSessionId: string,
    directory: string,
    attemptId?: string
  ): Promise<RuntimeNativeSession> {
    const target = accessibleWorkspace(directory);
    const row = this.#store.getSession(nativeSessionId);
    if (!row) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The owned native Session was not found.',
        'session_not_found'
      );
    }
    if (row.state !== 'ready') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned native Session is not confirmed ready.',
        'session_not_ready'
      );
    }
    const storedMove = this.#store.getPendingMove(row.nativeSessionId);
    const pendingMove = storedMove?.state === 'pending' ? storedMove : undefined;

    if (pendingMove !== undefined && target !== pendingMove.targetDirectory) {
      this.#authorizer.authorize('session.move', {
        actor: 'local-owner',
        scopeId: row.scopeId,
        runtimeId: row.runtimeId,
        nativeSessionId: row.nativeSessionId,
        workspaceDirectory: target,
        targetDirectory: pendingMove.targetDirectory
      });
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Native Session '${row.nativeSessionId}' already has an unconfirmed move to another target.`,
        'session_move_pending_conflict',
        { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
      );
    }

    this.#authorizer.authorize('session.move', {
      actor: 'local-owner',
      scopeId: row.scopeId,
      runtimeId: row.runtimeId,
      nativeSessionId: row.nativeSessionId,
      workspaceDirectory: target,
      targetDirectory: pendingMove?.targetDirectory ?? target
    });

    if (pendingMove !== undefined) {
      if (attemptId !== undefined && pendingMove.attemptId !== attemptId) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Native Session '${row.nativeSessionId}' already has a different move attempt.`,
          'session_move_attempt_mismatch',
          { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
        );
      }
      // Never post another move while one is unconfirmed. Only read the
      // original owned id against the observed reservation identity.
      this.#ensureMoveClaim(row, pendingMove.reservationId);
      return this.#confirmExistingMove(
        row,
        this.#sessionClient(row),
        target,
        pendingMove.reservationId,
        pendingMove.attemptId ?? attemptId
      );
    }

    const reservationId = randomUUID();
    const now = this.#now();
    this.#ensureMoveClaim(row, reservationId);
    const reserved = this.#store.tryReserveMove({
      nativeSessionId: row.nativeSessionId,
      runtimeId: row.runtimeId,
      scopeId: row.scopeId,
      fromDirectory: row.directory,
      targetDirectory: target,
      reservationId,
      ...(attemptId === undefined ? {} : { attemptId }),
      state: 'pending',
      requestedAt: now,
      updatedAt: now
    });
    if (!reserved) {
      this.#store.releaseSessionClaim(row.nativeSessionId, reservationId);
      const current = this.#store.getPendingMove(row.nativeSessionId);
      if (current?.state === 'pending' && target !== current.targetDirectory) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Native Session '${row.nativeSessionId}' already has an unconfirmed move to another target.`,
          'session_move_pending_conflict',
          { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
        );
      }
      if (current?.state === 'pending') {
        if (attemptId !== undefined && current.attemptId !== attemptId) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            `Native Session '${row.nativeSessionId}' already has a different move attempt.`,
            'session_move_attempt_mismatch',
            { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
          );
        }
        this.#ensureMoveClaim(row, current.reservationId);
        return this.#confirmExistingMove(
          row,
          this.#sessionClient(row),
          target,
          current.reservationId,
          current.attemptId ?? attemptId
        );
      }
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Native Session '${row.nativeSessionId}' could not acquire its move reservation.`,
        'session_move_reservation_conflict',
        { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
      );
    }

    let mutationSent = false;
    try {
      const client = this.#sessionClient(row);
      let before: NativeSessionInfo;
      try {
        before = await client.getSession(row.nativeSessionId);
      } catch {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Move for native Session '${row.nativeSessionId}' was not attempted because its identity could not be read.`,
          'session_move_precheck_failed',
          { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
        );
      }
      if (!this.#sessionIdentityMatches(row, before)) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Move for native Session '${row.nativeSessionId}' was rejected because its identity did not match.`,
          'session_move_precheck_identity_mismatch',
          { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
        );
      }
      if (before.location.directory === target) {
        const completed = this.#store.completeMove(
          row.nativeSessionId,
          reservationId,
          row.directory,
          target,
          this.#moveReceipt(reservationId, row.directory, target, attemptId)
        );
        if (!completed) {
          throw this.#moveUnconfirmed(
            row,
            `Move for native Session '${row.nativeSessionId}' found its target already recorded by another reservation. The recorded directory was kept.`
          );
        }
        return this.#publicSession(row.nativeSessionId);
      }
      if (before.location.directory !== row.directory) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Move for native Session '${row.nativeSessionId}' found an unexpected recorded location.`,
          'session_move_location_mismatch',
          { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
        );
      }
      const current = this.#store.getPendingMove(row.nativeSessionId);
      if (
        current?.state !== 'pending' ||
        current.reservationId !== reservationId ||
        current.targetDirectory !== target
      ) {
        // The reservation was replaced or confirmed while the precheck was in
        // flight. This call never adopts a newer reservation or sends a POST.
        throw this.#moveUnconfirmed(
          row,
          `Move reservation for native Session '${row.nativeSessionId}' is no longer current; no POST was sent.`
        );
      }
      if (this.#closing) throw this.#closedError();

      mutationSent = true;
      try {
        await client.moveSession(row.nativeSessionId, target);
      } catch (error) {
        if (error instanceof OpenCodeApiError && error.status >= 400 && error.status < 500) {
          const rejected = this.#store.updatePendingMoveState(
            row.nativeSessionId,
            reservationId,
            'rejected'
          );
          if (!rejected) {
            throw this.#moveUnconfirmed(
              row,
              `Move for native Session '${row.nativeSessionId}' was rejected for a reservation that is no longer current.`
            );
          }
          this.#store.releaseSessionClaim(row.nativeSessionId, reservationId);
          throw new MovePhaseError(
            new RuntimeModuleError(
              'runtime_unavailable',
              `Move for native Session '${row.nativeSessionId}' was rejected. The recorded directory was kept.`,
              'session_move_rejected',
              { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
            ),
            'refused'
          );
        }
        // The request may have been accepted before its response was lost. The
        // persisted reservation ensures a retry only reads the original id.
        return await this.#confirmMoveTarget(
          row,
          client,
          target,
          reservationId,
          'unconfirmed',
          attemptId
        );
      }

      return await this.#confirmMoveTarget(
        row,
        client,
        target,
        reservationId,
        'accepted',
        attemptId
      );
    } catch (error) {
      if (error instanceof MovePhaseError) {
        throw error;
      }
      if (!mutationSent) {
        try {
          const abandoned = this.#abandonMoveReservation(row.nativeSessionId, reservationId);
          const current = this.#store.getPendingMove(row.nativeSessionId);
          if (!abandoned && current?.reservationId !== reservationId) {
            throw this.#moveUnconfirmed(
              row,
              `Move reservation for native Session '${row.nativeSessionId}' was replaced; the newer reservation was kept.`
            );
          }
          this.#store.releaseSessionClaim(row.nativeSessionId, reservationId);
        } catch (cleanupError) {
          if (cleanupError instanceof RuntimeModuleError) {
            throw new MovePhaseError(cleanupError, 'unresolved');
          }
          throw cleanupError;
        }
      }
      if (error instanceof RuntimeModuleError) {
        throw new MovePhaseError(error, mutationSent ? 'unresolved' : 'refused');
      }
      throw error;
    }
  }

  /**
   * Select a real managed process that can transport requests for this owned
   * Session. An exact snapshot/scope/agent/model/preparation-derived context is
   * accepted only when its process is actually alive; old PIDs are never
   * treated as running and no new process is spawned here.
   */
  #ownedContext(row: RuntimeSessionRow | SessionExpectation): {
    readonly client: OpenCodeHttpClient;
    readonly processId: string;
    readonly process: ManagedProcess;
  } {
    const preparation = this.#store.getPreparation(row.preparationId);
    const primary = preparation && this.#processManager.getManaged(preparation.processId);
    if (primary && preparation) {
      return { client: this.#client(primary), processId: preparation.processId, process: primary };
    }
    const candidates = this.#store.listPreparationsForContext({
      runtimeId: row.runtimeId,
      scopeId: row.scopeId,
      snapshotHash: row.snapshotHash,
      agentId: row.agentId,
      workspaceDirectory: row.directory
    });
    for (const candidate of candidates) {
      if (
        candidate.model.modelId !== row.model.modelId ||
        candidate.model.variant !== row.model.variant
      ) {
        continue;
      }
      const process = this.#processManager.getManaged(candidate.processId);
      if (process) {
        return { client: this.#client(process), processId: candidate.processId, process };
      }
    }
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'The owned native process is no longer available.',
      'process_not_available',
      { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
    );
  }

  #clientForOwnedContext(row: RuntimeSessionRow | SessionExpectation): OpenCodeHttpClient {
    return this.#ownedContext(row).client;
  }

  #sessionClient(row: SessionExpectation): OpenCodeHttpClient {
    return this.#clientForOwnedContext(row);
  }

  #abandonMoveReservation(nativeSessionId: string, reservationId: string): boolean {
    try {
      return this.#store.clearPendingMove(nativeSessionId, reservationId);
    } catch {
      // A failed conditional clear keeps the reservation untouched; the
      // original caller still receives its own error/ref.
      return false;
    }
  }

  async #confirmExistingMove(
    row: SessionExpectation,
    client: OpenCodeHttpClient,
    target: string,
    reservationId: string,
    attemptId: string | undefined
  ): Promise<RuntimeNativeSession> {
    try {
      return await this.#confirmMoveTarget(
        row,
        client,
        target,
        reservationId,
        'unconfirmed',
        attemptId
      );
    } catch (error) {
      if (error instanceof RuntimeModuleError) {
        throw new MovePhaseError(error, 'unresolved');
      }
      throw error;
    }
  }

  async #confirmMoveTarget(
    row: SessionExpectation,
    client: OpenCodeHttpClient,
    target: string,
    reservationId: string,
    outcome: 'accepted' | 'unconfirmed',
    attemptId?: string
  ): Promise<RuntimeNativeSession> {
    const deadline = Date.now() + this.#moveConfirmTimeoutMs;
    for (;;) {
      let native: NativeSessionInfo | undefined;
      try {
        native = await client.getSession(row.nativeSessionId);
      } catch {
        native = undefined;
      }
      if (native !== undefined) {
        if (!this.#sessionIdentityMatches(row, native)) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            `Move for native Session '${row.nativeSessionId}' read back a different identity. The observed reservation was not changed.`,
            'session_move_identity_mismatch',
            { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
          );
        }
        if (native.location.directory === target) {
          const completed = this.#store.completeMove(
            row.nativeSessionId,
            reservationId,
            row.directory,
            target,
            this.#moveReceipt(reservationId, row.directory, target, attemptId)
          );
          if (!completed) {
            throw this.#moveUnconfirmed(
              row,
              `The observed move reservation for native Session '${row.nativeSessionId}' is no longer current; the recorded directory and newer reservation were kept.`
            );
          }
          return this.#publicSession(row.nativeSessionId);
        }
      }
      if (Date.now() >= deadline) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          outcome === 'accepted'
            ? `Move for native Session '${row.nativeSessionId}' was accepted but the target location was not confirmed. The observed reservation was not changed.`
            : `Native Session move outcome is unconfirmed for owned id '${row.nativeSessionId}'. The observed reservation was not changed.`,
          'session_move_unconfirmed',
          { runtimeId: row.runtimeId, sessionId: row.nativeSessionId }
        );
      }
      await delay(this.#moveConfirmIntervalMs);
    }
  }

  #sessionIdentityMatches(row: SessionExpectation, native: NativeSessionInfo): boolean {
    return (
      native.id === row.nativeSessionId &&
      native.title === row.title &&
      native.agent === row.agentId &&
      native.model?.providerID ===
        (row.authSource === 'native_current'
          ? row.model.providerId
          : providerAliasFor(row.snapshotHash)) &&
      native.model?.id === row.model.modelId &&
      nativeVariantMatches(native.model?.variant, row.model.variant) &&
      native.metadata?.owner === 'workbench' &&
      native.metadata?.scopeId === row.scopeId &&
      native.metadata?.snapshotHash === row.snapshotHash &&
      native.metadata?.preparationId === row.preparationId
    );
  }

  #client(process: ManagedProcess): OpenCodeHttpClient {
    return new OpenCodeHttpClient({
      baseUrl: `http://127.0.0.1:${process.port}`,
      password: process.password,
      timeoutMs: 10_000,
      ...(this.#fetchImpl === undefined ? {} : { fetchImpl: this.#fetchImpl })
    });
  }

  #publicSession(nativeSessionId: string): RuntimeNativeSession {
    const row = this.#store.getSession(nativeSessionId);
    if (!row) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The owned native Session was not found.',
        'session_not_found'
      );
    }
    return {
      nativeSessionId: row.nativeSessionId,
      authSource:
        row.authSource === 'native_current' ? 'native_current' : 'workbench_credential',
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

  dispose(): Promise<void> {
    if (this.#disposePromise !== undefined) return this.#disposePromise;
    this.#closing = true;
    this.#disposePromise = this.#dispose();
    return this.#disposePromise;
  }

  async #dispose(): Promise<void> {
    const calls = [...this.#inFlight].map((entry) => entry.promise);
    const managerDisposal = this.#processManager.dispose();
    const results = await Promise.allSettled([managerDisposal, ...calls]);
    const managerResult = results[0];
    if (managerResult?.status === 'rejected') throw managerResult.reason;
  }
}

export interface NativeDispatcherOptions {
  readonly store: RuntimeStore;
  readonly dataRoot: string;
  readonly nativeDataDirectory?: string;
  readonly nativeProviderDefinitions?: Readonly<Record<string, unknown>>;
  readonly codexHomeDirectory?: string;
  readonly codexEnvironment?: Readonly<Record<string, string>>;
  readonly claudeConfigDirectory?: string;
  readonly claudeEnvironment?: Readonly<Record<string, string>>;
  readonly piAgentDirectory?: string;
  readonly piEnvironment?: Readonly<Record<string, string>>;
  readonly secretReader: RuntimeSecretReader;
  readonly resourceReader?: RuntimeResourceReader;
  readonly authorizer: RuntimeAuthorizer;
  readonly processSpawner?: RuntimeProcessSpawner;
  readonly fetchImpl?: FetchLike;
  readonly now?: () => string;
  readonly idFactory?: () => string;
  readonly findFreePort?: () => Promise<number>;
  readonly metadataTimeoutMs?: number;
  readonly metadataPollIntervalMs?: number;
  readonly moveConfirmTimeoutMs?: number;
  readonly moveConfirmIntervalMs?: number;
  readonly startupTimeoutMs?: number;
  readonly terminationGraceMs?: number;
  readonly terminationTimeoutMs?: number;
}

/**
 * Lazily creates one native facade per registered installation. A module is not
 * pinned to a single runtime id; preparation and Session lookup use the owned
 * persisted runtime binding.
 */
export class RuntimeNativeSessionDispatcher
  implements RuntimeNativeSessionService, NativeExecutionPortProvider
{
  readonly #options: NativeDispatcherOptions;
  readonly #facades = new Map<string, RuntimeNativeFacade>();
  #closing = false;
  #disposePromise: Promise<void> | undefined;

  constructor(options: NativeDispatcherOptions) {
    this.#options = options;
  }

  #facade(runtimeId: string): RuntimeNativeFacade {
    if (this.#closing) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native runtime module is closing.',
        'runtime_module_closed'
      );
    }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(runtimeId)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'runtimeId' must be a UUID.",
        'invalid_runtime_id'
      );
    }
    const existing = this.#facades.get(runtimeId);
    if (existing) return existing;
    const installation = this.#options.store.getInstallation(runtimeId);
    if (!installation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The selected runtime installation is not registered.',
        'runtime_not_registered'
      );
    }
    if (installation.kind === 'pi') {
      const pi = new PiNativeService({
        store: this.#options.store,
        runtimeId,
        dataRoot: this.#options.dataRoot,
        ...(this.#options.piAgentDirectory === undefined
          ? {}
          : { piAgentDirectory: this.#options.piAgentDirectory }),
        ...(this.#options.piEnvironment === undefined
          ? {}
          : { piEnvironment: this.#options.piEnvironment }),
        ...(this.#options.processSpawner === undefined
          ? {}
          : { processSpawner: this.#options.processSpawner }),
        authorizer: this.#options.authorizer,
        ...(this.#options.now === undefined ? {} : { now: this.#options.now }),
        ...(this.#options.idFactory === undefined ? {} : { idFactory: this.#options.idFactory })
      });
      this.#facades.set(runtimeId, pi);
      return pi;
    }
    if (installation.kind === 'claude') {
      const claude = new ClaudeNativeService({
        store: this.#options.store,
        runtimeId,
        dataRoot: this.#options.dataRoot,
        ...(this.#options.claudeConfigDirectory === undefined
          ? {}
          : { claudeConfigDirectory: this.#options.claudeConfigDirectory }),
        ...(this.#options.claudeEnvironment === undefined
          ? {}
          : { claudeEnvironment: this.#options.claudeEnvironment }),
        ...(this.#options.processSpawner === undefined
          ? {}
          : { processSpawner: this.#options.processSpawner }),
        authorizer: this.#options.authorizer,
        ...(this.#options.now === undefined ? {} : { now: this.#options.now }),
        ...(this.#options.idFactory === undefined ? {} : { idFactory: this.#options.idFactory })
      });
      this.#facades.set(runtimeId, claude);
      return claude;
    }
    if (installation.kind === 'codex') {
      const codex = new CodexNativeService({
        store: this.#options.store,
        runtimeId,
        dataRoot: this.#options.dataRoot,
        ...(this.#options.codexHomeDirectory === undefined
          ? {}
          : { codexHomeDirectory: this.#options.codexHomeDirectory }),
        ...(this.#options.codexEnvironment === undefined
          ? {}
          : { codexEnvironment: this.#options.codexEnvironment }),
        ...(this.#options.processSpawner === undefined
          ? {}
          : { processSpawner: this.#options.processSpawner }),
        authorizer: this.#options.authorizer,
        ...(this.#options.now === undefined ? {} : { now: this.#options.now }),
        ...(this.#options.idFactory === undefined ? {} : { idFactory: this.#options.idFactory })
      });
      this.#facades.set(runtimeId, codex);
      return codex;
    }
    if (installation.kind !== 'opencode') {
      assertExecutionSupported(installation);
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime kind '${installation.kind}' is not supported by this build.`,
        'unsupported_runtime_kind'
      );
    }
    const processManager = new OpenCodeProcessManager({
      store: this.#options.store,
      runtimeId,
      dataRoot: this.#options.dataRoot,
      ...(this.#options.processSpawner === undefined
        ? {}
        : { spawner: this.#options.processSpawner }),
      ...(this.#options.fetchImpl === undefined ? {} : { fetchImpl: this.#options.fetchImpl }),
      ...(this.#options.now === undefined ? {} : { now: this.#options.now }),
      ...(this.#options.idFactory === undefined
        ? {}
        : { idFactory: this.#options.idFactory }),
      ...(this.#options.findFreePort === undefined
        ? {}
        : { findFreePort: this.#options.findFreePort }),
      ...(this.#options.startupTimeoutMs === undefined
        ? {}
        : { startupTimeoutMs: this.#options.startupTimeoutMs }),
      ...(this.#options.terminationGraceMs === undefined
        ? {}
        : { terminationGraceMs: this.#options.terminationGraceMs }),
      ...(this.#options.terminationTimeoutMs === undefined
        ? {}
        : { terminationTimeoutMs: this.#options.terminationTimeoutMs })
    });
    const facade = new RuntimeNativeService({
      store: this.#options.store,
      processManager,
      runtimeId,
      dataRoot: this.#options.dataRoot,
      ...(this.#options.nativeDataDirectory === undefined
        ? {}
        : { nativeDataDirectory: this.#options.nativeDataDirectory }),
      ...(this.#options.nativeProviderDefinitions === undefined
        ? {}
        : { nativeProviderDefinitions: this.#options.nativeProviderDefinitions }),
      secretReader: this.#options.secretReader,
      ...(this.#options.resourceReader === undefined
        ? {}
        : { resourceReader: this.#options.resourceReader }),
      authorizer: this.#options.authorizer,
      ...(this.#options.fetchImpl === undefined ? {} : { fetchImpl: this.#options.fetchImpl }),
      ...(this.#options.now === undefined ? {} : { now: this.#options.now }),
      ...(this.#options.idFactory === undefined
        ? {}
        : { idFactory: this.#options.idFactory }),
      ...(this.#options.metadataTimeoutMs === undefined
        ? {}
        : { metadataTimeoutMs: this.#options.metadataTimeoutMs }),
      ...(this.#options.metadataPollIntervalMs === undefined
        ? {}
        : { metadataPollIntervalMs: this.#options.metadataPollIntervalMs }),
      ...(this.#options.moveConfirmTimeoutMs === undefined
        ? {}
        : { moveConfirmTimeoutMs: this.#options.moveConfirmTimeoutMs }),
      ...(this.#options.moveConfirmIntervalMs === undefined
        ? {}
        : { moveConfirmIntervalMs: this.#options.moveConfirmIntervalMs })
    });
    this.#facades.set(runtimeId, facade);
    return facade;
  }

  #assertOpen(): void {
    if (this.#closing) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native runtime module is closing.',
        'runtime_module_closed'
      );
    }
  }

  async prepare(request: RuntimePreparationRequest): Promise<RuntimePreparation> {
    this.#assertOpen();
    return this.#facade(request.runtimeId).prepare(request);
  }

  async createSession(input: {
    readonly preparationId: string;
    readonly title?: string;
  }): Promise<RuntimeNativeSession> {
    this.#assertOpen();
    const preparation = this.#options.store.getPreparation(input.preparationId);
    if (!preparation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The preparation was not found.',
        'preparation_not_found'
      );
    }
    return this.#facade(preparation.runtimeId).createSession(input);
  }

  async getSession(reference: string | NativeSessionRef): Promise<RuntimeNativeSession> {
    this.#assertOpen();
    const nativeSessionId = this.#referenceSessionId(reference);
    const row = this.#options.store.getSession(nativeSessionId);
    if (!row) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The owned native Session was not found.',
        'session_not_found'
      );
    }
    if (typeof reference !== 'string' && reference.runtimeId !== row.runtimeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session reference belongs to a different runtime installation.',
        'session_runtime_mismatch'
      );
    }
    return this.#facade(row.runtimeId).getSession(nativeSessionId);
  }

  async reconcileSession(reference: string | NativeSessionRef): Promise<RuntimeNativeSession> {
    this.#assertOpen();
    const nativeSessionId = this.#referenceSessionId(reference);
    const row = this.#options.store.getSession(nativeSessionId);
    if (!row) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The owned native Session was not found.',
        'session_not_found'
      );
    }
    if (typeof reference !== 'string' && reference.runtimeId !== row.runtimeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session reference belongs to a different runtime installation.',
        'session_runtime_mismatch'
      );
    }
    return this.#facade(row.runtimeId).reconcileSession(nativeSessionId);
  }

  async getPermissions(
    reference: string | NativeSessionRef
  ): Promise<RuntimeSessionPermissionPolicy> {
    this.#assertOpen();
    const row = this.#referenceRow(reference);
    return this.#facade(row.runtimeId).getPermissions(reference);
  }

  async updatePermissions(
    reference: string | NativeSessionRef,
    request: RuntimeSessionPermissionUpdate
  ): Promise<RuntimeSessionPermissionReceipt> {
    this.#assertOpen();
    const row = this.#referenceRow(reference);
    return this.#facade(row.runtimeId).updatePermissions(reference, request);
  }

  #referenceRow(reference: string | NativeSessionRef): {
    readonly nativeSessionId: string;
    readonly runtimeId: string;
  } {
    const nativeSessionId = this.#referenceSessionId(reference);
    const row = this.#options.store.getSession(nativeSessionId);
    if (!row) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The owned native Session was not found.',
        'session_not_found'
      );
    }
    if (typeof reference !== 'string' && reference.runtimeId !== row.runtimeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session reference belongs to a different runtime installation.',
        'session_runtime_mismatch'
      );
    }
    return row;
  }

  #referenceSessionId(reference: string | NativeSessionRef): string {
    return typeof reference === 'string' ? reference : reference.sessionId;
  }

  async openExecutionPort(
    nativeSessionId: string,
    preparationId: string
  ): Promise<NativeExecutionPort> {
    this.#assertOpen();
    const row = this.#options.store.getSession(nativeSessionId);
    if (!row) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The owned native Session was not found.',
        'session_not_found'
      );
    }
    const preparation = this.#options.store.getPreparation(preparationId);
    if (!preparation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The preparation was not found.',
        'preparation_not_found'
      );
    }
    if (row.runtimeId !== preparation.runtimeId || row.scopeId !== preparation.scopeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The preparation does not belong to the owned Session scope.',
        'preparation_scope_mismatch'
      );
    }
    return this.#facade(row.runtimeId).openExecutionPort(nativeSessionId, preparationId);
  }

  async openExistingExecutionPort(
    nativeSessionId: string,
    preparationId: string
  ): Promise<NativeExecutionPort | undefined> {
    this.#assertOpen();
    const row = this.#options.store.getSession(nativeSessionId);
    if (!row) return undefined;
    const facade = this.#facades.get(row.runtimeId);
    if (facade === undefined || facade.openExistingExecutionPort === undefined) {
      return undefined;
    }
    return facade.openExistingExecutionPort(nativeSessionId, preparationId);
  }

  async openRecoveryPort(
    nativeSessionId: string,
    preparationId: string
  ): Promise<NativeRecoveryPort> {
    this.#assertOpen();
    const row = this.#options.store.getSession(nativeSessionId);
    if (!row) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The owned native Session was not found.',
        'session_not_found'
      );
    }
    const preparation = this.#options.store.getPreparation(preparationId);
    if (!preparation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The preparation was not found.',
        'preparation_not_found'
      );
    }
    if (row.runtimeId !== preparation.runtimeId || row.scopeId !== preparation.scopeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The preparation does not belong to the owned Session scope.',
        'preparation_scope_mismatch'
      );
    }
    return this.#facade(row.runtimeId).openRecoveryPort(nativeSessionId, preparationId);
  }

  async moveSession(
    nativeSessionId: string,
    directory: string,
    attemptId?: string
  ): Promise<RuntimeNativeSession> {
    this.#assertOpen();
    const row = this.#options.store.getSession(nativeSessionId);
    if (!row) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The owned native Session was not found.',
        'session_not_found'
      );
    }
    return this.#facade(row.runtimeId).moveSession(nativeSessionId, directory, attemptId);
  }

  async moveSessionForAttempt(
    nativeSessionId: string,
    directory: string,
    attemptId: string
  ): Promise<RuntimeSessionMoveSubmission> {
    this.#assertOpen();
    const row = this.#options.store.getSession(nativeSessionId);
    if (!row) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The owned native Session was not found.',
        'session_not_found'
      );
    }
    const facade = this.#facade(row.runtimeId);
    if (facade.moveSessionForAttempt === undefined) {
      return { status: 'refused', reasonCode: 'session_move_unsupported' };
    }
    return facade.moveSessionForAttempt(nativeSessionId, directory, attemptId);
  }

  async verifyMove(
    request: RuntimeSessionMoveVerificationRequest
  ): Promise<RuntimeSessionMoveVerification> {
    this.#assertOpen();
    const reference = request.reference;
    const row = this.#options.store.getSession(reference.sessionId);
    if (!row) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The owned native Session was not found.',
        'session_not_found'
      );
    }
    if (row.runtimeId !== reference.runtimeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session reference belongs to a different runtime installation.',
        'session_runtime_mismatch'
      );
    }
    const facade = this.#facade(row.runtimeId);
    if (facade.verifyMove === undefined) {
      return { status: 'rejected', reasonCode: 'session_move_unsupported' };
    }
    return facade.verifyMove(request);
  }

  async getPreparationResources(preparationId: string): Promise<RuntimePreparationResources> {
    this.#assertOpen();
    const preparation = this.#options.store.getPreparation(preparationId);
    if (!preparation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The preparation was not found.',
        'preparation_not_found'
      );
    }
    return this.#facade(preparation.runtimeId).getPreparationResources(preparationId);
  }

  async inspectModels(request: Parameters<OarModelInspectionService['inspect']>[0]) {
    this.#assertOpen();
    const installation = this.#options.store.getInstallation(request.runtimeId);
    if (installation !== undefined) assertExecutionSupported(installation);
    return this.#facade(request.runtimeId).inspectModels(request);
  }

  dispose(): Promise<void> {
    this.#disposePromise ??= this.#dispose();
    return this.#disposePromise;
  }

  async #dispose(): Promise<void> {
    this.#closing = true;
    const facades = [...this.#facades.values()];
    const results = await Promise.allSettled(facades.map((facade) => facade.dispose()));
    this.#facades.clear();
    const failures = results.filter((result) => result.status === 'rejected');
    if (failures.length > 0) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Failed to release ${failures.length} native runtime installation(s).`,
        'runtime_release_incomplete'
      );
    }
  }
}

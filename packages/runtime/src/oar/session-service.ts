import { createHash, randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import type {
  AvailableInstallation,
  McpServer,
  RefusedSessionOptions,
  ServedMcpTools,
  Session,
  SessionCapabilityDeclaration,
  SessionOptions
} from '@botiverse/oar';

import {
  SIDERA_CONTRACT_VERSION,
  isExecutionPermissionMode,
  type CreateSessionInput,
  type ExecutionPermissionMode,
  type ExecutionPermissionProfile,
  type McpPin,
  type ModelSelection,
  type NativeSessionRef,
  type RuntimeAuthSource,
  type RuntimeAuthorizer,
  type RuntimeCompactionReceipt,
  type RuntimeCompactionRequest,
  type RuntimeHandoffTurn,
  type RuntimeInstallation,
  type RuntimeNativeSession,
  type RuntimeNativeSessionService,
  type RuntimePreparation,
  type RuntimePreparationRequest,
  type RuntimePreparationResource,
  type RuntimePreparationResourceSnapshot,
  type RuntimePreparationResources,
  type RuntimeResourceReader,
  type RuntimeSecretReader,
  type RuntimeSessionMoveSubmission,
  type RuntimeSessionMoveVerification,
  type RuntimeSessionMoveVerificationRequest,
  type RuntimeSessionPermissionPolicy,
  type RuntimeSessionPermissionReceipt,
  type RuntimeSessionPermissionUpdate,
  type SkillPin
} from '../contracts.js';
import { RuntimeModuleError } from '../errors.js';
import type { OarExecutionPortProvider } from '../execution-port.js';
import {
  BUILDER_READONLY_KINDS,
  manualCompactionForOar,
  permissionModesForOar,
  readSessionContextUsage,
  upgradeTransitionalOarCapabilities
} from '../installations.js';
import {
  validateMcpDefinition,
  validateSkillPackage,
  type McpDefinition,
  type ValidatedMcpDefinition,
  type ValidatedSkillPackage
} from '../resource-content.js';
import type {
  RuntimePendingMoveRow,
  RuntimePreparationRow,
  RuntimeSessionRow,
  RuntimeStore
} from '../store.js';
import {
  DefaultOarRuntimeAdapter,
  classifyOarError,
  createDefaultOarRuntimeAdapter,
  formatOarModelSelection,
  type OarRuntimeAdapter
} from './adapter.js';
import { prepareIsolatedAgentHome } from './isolated-agent-home.js';
import {
  optionsHasMcpCredentials,
  probeStrictFifoAvailable
} from './fifo-mcp-handoff.js';
import {
  evaluateOarVersionFloor,
  getOarRuntimeCatalogEntry,
  isOarRuntimeKind,
  stripLeadingV,
  type OarRuntimeKind
} from './catalog.js';
import {
  resolveOarRuntimeEnvironment,
  type OarRuntimeEnvironmentOptions,
  type ResolvedOarRuntimeEnvironment
} from './environment.js';
import { selectCredentialEnvName } from './model-inspection-service.js';
import {
  SIDERA_SKILLS_MCP_SERVER_NAME,
  buildInlineRoleSkillSystemPrompt,
  buildRoleSkillSystemPrompt,
  canInlineRoleSkills,
  extractSkillFrontmatterMetadata,
  startRoleSkillMcpServer,
  type PreparedRoleSkill
} from './skill-mcp-server.js';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OAR_DELIVERY_VERSION = 'oar-mcp-skills-v1';
const MAX_CACHED_PREPARATIONS = 64;
const DEFAULT_DISPOSE_TIMEOUT_MS = 15_000;
const FIFO_MCP_RUNTIMES = new Set<OarRuntimeKind>(['claude', 'qoder']);
const STORE_FINGERPRINT_ENV_KEYS = [
  'HOME',
  'XDG_DATA_HOME',
  'XDG_CONFIG_HOME',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'PI_CODING_AGENT_DIR',
  'GEMINI_HOME',
  'KIMI_CODE_HOME',
  'GROK_HOME',
  'QWEN_HOME',
  'DSH_HOME',
  'FACTORY_HOME_OVERRIDE',
  'QODER_HOME',
  'CODEBUDDY_CONFIG_DIR',
  'BOTTEGA_HOME'
] as const;
const RESERVED_MCP_NAMES = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString'
]);
const MCP_SERVER_KEY_PATTERN = /^[A-Za-z0-9_-]+$/;

function mcpServerKeySlug(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[^\x00-\x7F]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

function safeMcpServerKeys(
  items: readonly { readonly pin: McpPin }[],
  reserveSkillsName: boolean
): ReadonlyMap<string, string> {
  const ordered = [...items].sort((left, right) =>
    `${left.pin.resourceId ?? ''}@${left.pin.revision ?? ''}`.localeCompare(
      `${right.pin.resourceId ?? ''}@${right.pin.revision ?? ''}`
    )
  );
  const keys = new Map<string, string>();
  const used = new Set<string>();
  const forbidden = (key: string): boolean =>
    RESERVED_MCP_NAMES.has(key) ||
    (reserveSkillsName && key === SIDERA_SKILLS_MCP_SERVER_NAME);
  const keyOf = (pin: McpPin): string => `${pin.resourceId ?? ''}@${pin.revision ?? ''}`;

  // Keep every already-safe original name verbatim so existing sessions and
  // tests remain byte-for-byte compatible.
  for (const item of ordered) {
    const original = item.pin.name.trim();
    if (
      MCP_SERVER_KEY_PATTERN.test(original) &&
      !forbidden(original) &&
      !used.has(original)
    ) {
      keys.set(keyOf(item.pin), original);
      used.add(original);
    }
  }

  for (const item of ordered) {
    const key = keyOf(item.pin);
    if (keys.has(key)) continue;
    const original = item.pin.name.trim();
    const base = mcpServerKeySlug(original);
    const hash = createHash('sha256')
      .update(item.pin.resourceId ?? original)
      .digest('hex')
      .slice(0, 8);
    let candidate = `mcp_${base === '' ? 'server' : base}_${hash}`;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `mcp_${base === '' ? 'server' : base}_${hash}_${suffix}`;
      suffix += 1;
    }
    keys.set(key, candidate);
    used.add(candidate);
  }

  return keys;
}

const INTERNAL_PORTS_SYMBOL = Symbol('sidera.oar.internalPorts');

function assertUuid(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `'${field}' must be a UUID.`,
      'invalid_runtime_id'
    );
  }
}

export function accessibleWorkspace(directory: string): string {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'The workspace directory must be an absolute path.',
      'workspace_not_absolute'
    );
  }
  try {
    if (!statSync(directory).isDirectory()) throw new Error('not a directory');
    return realpathSync(directory);
  } catch {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'The workspace directory must exist and be accessible.',
      'workspace_unavailable'
    );
  }
}

export function agentIdFor(scopeId: string): string {
  return `sidera-${scopeId}`;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => left.localeCompare(right, 'en'));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`).join(',')}}`;
}

export function stableHash(value: unknown): string {
  return createHash('sha256').update(stableJson(value)).digest('hex');
}

/**
 * Computes a deterministic, non-secret fingerprint of the runtime's effective
 * authSource + native account/session store directory (`R1-08`).
 */
export function computeStoreLocationFingerprint(
  kind: OarRuntimeKind,
  authSource: RuntimeAuthSource,
  resolvedEnv: ResolvedOarRuntimeEnvironment
): string {
  const storeLocations: Record<string, string> = {};
  for (const key of STORE_FINGERPRINT_ENV_KEYS) {
    const val = resolvedEnv.env[key];
    if (typeof val === 'string' && val.trim() !== '') {
      storeLocations[key] = val;
    }
  }
  const digest = stableHash({
    kind,
    authSource,
    storeDir: resolvedEnv.storeDirectory ?? null,
    storeLocations
  });
  return `oar-store:v1:${digest}`;
}

/**
 * Shared fail-closed capability gate enforced before any FS/DB/secret/spawn
 * side effects on prepare, createSession, or live session open/resume.
 * Automatically upgrades persisted OAR-1 `oar_session_pending_cutover` markers
 * while preserving version floors and `pi_sdk_dependency_missing` (`R1-17`).
 */
export function assertExecutionSupported(rawInstallation: RuntimeInstallation): void {
  const installation = upgradeTransitionalOarCapabilities(rawInstallation);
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
  if (!isOarRuntimeKind(installation.kind)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `Runtime kind '${installation.kind}' is not supported by this build.`,
      'unsupported_runtime_kind'
    );
  }
  const versionFailure = evaluateOarVersionFloor(installation.kind, installation.version);
  if (versionFailure !== null) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      versionFailure.reason,
      versionFailure.reasonCode
    );
  }
}

/**
 * Probes whether POSIX `mkfifo -m 600` is available using the exact same
 * `defaultMakeFifo` implementation used by `createStrictFifoMcpHandoff` (`R2-02`).
 */
export async function defaultProbeFifoAvailable(): Promise<boolean> {
  return probeStrictFifoAvailable();
}

const BUILDER_READONLY_DISALLOWED_CLAUDE_TOOLS: readonly string[] = [
  'Bash',
  'Edit',
  'Write',
  'NotebookEdit',
  'MultiEdit',
  'Read',
  'Glob',
  'Grep',
  'LS',
  'Task',
  'Agent',
  'WebFetch',
  'WebSearch',
  'TodoWrite'
];

const BUILDER_READONLY_DISALLOWED_WRITE_TOOLS: readonly string[] = [
  'Bash',
  'Edit',
  'Write',
  'NotebookEdit',
  'MultiEdit'
];

type UserConfigurationExclusion = 'instructions' | 'mcp' | 'settings';

interface PermissionModeSessionConfig {
  readonly codexSandboxMode?: 'read-only' | 'workspace-write';
  readonly nativePermissions?: 'inherit';
  readonly userConfiguration?:
    | 'exclude'
    | { readonly exclude: readonly UserConfigurationExclusion[] };
  readonly launchArgs?: readonly string[];
  readonly disallowedTools?: readonly string[];
  readonly env?: Readonly<Record<string, string | null>>;
}

export function resolvePermissionModeSessionConfig(
  kind: OarRuntimeKind,
  permissionMode: ExecutionPermissionMode,
  isBuilderReadOnly: boolean,
  refused: RefusedSessionOptions = {}
): PermissionModeSessionConfig {
  if (isBuilderReadOnly) {
    if (kind === 'claude') {
      // Preserve ~/.claude/settings.json (native auth env) while excluding
      // user instructions and MCP; only fall back to full exclusion when the
      // OAR version refuses a partial exclusion.
      return {
        userConfiguration:
          refused.partialUserConfiguration !== undefined
            ? 'exclude'
            : { exclude: ['instructions', 'mcp'] },
        launchArgs: ['--permission-mode', 'plan'],
        disallowedTools: [...BUILDER_READONLY_DISALLOWED_CLAUDE_TOOLS]
      };
    }
    if (kind === 'antigravity' || kind === 'pi') {
      return refused.disallowedTools === undefined
        ? { disallowedTools: [...BUILDER_READONLY_DISALLOWED_WRITE_TOOLS] }
        : {};
    }
    if (kind === 'opencode') {
      return refused.env === undefined
        ? { env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ default_agent: 'plan' }) } }
        : {};
    }
    return {};
  }
  if (kind === 'codex') {
    switch (permissionMode) {
      case 'full-access':
        return {};
      case 'auto':
        return {
          nativePermissions: 'inherit',
          launchArgs: [
            '-c',
            'sandbox_mode="workspace-write"',
            '-c',
            'approval_policy="on-request"',
            '-c',
            'approvals_reviewer="guardian_subagent"'
          ],
          env: { OAR_CODEX_SANDBOX: 'workspace-write' }
        };
      case 'accept-edits':
        return {
          codexSandboxMode: 'workspace-write',
          env: { OAR_CODEX_SANDBOX: 'workspace-write' }
        };
      case 'plan':
        return {
          codexSandboxMode: 'read-only',
          env: { OAR_CODEX_SANDBOX: 'read-only' }
        };
      case 'inherit':
        return {
          nativePermissions: 'inherit'
        };
    }
  }
  if (kind === 'claude') {
    switch (permissionMode) {
      case 'full-access':
      case 'inherit':
        return {};
      case 'auto':
        return { launchArgs: ['--permission-mode', 'dontAsk'] };
      case 'accept-edits':
        return { launchArgs: ['--permission-mode', 'acceptEdits'] };
      case 'plan':
        return {
          launchArgs: ['--permission-mode', 'plan'],
          disallowedTools: [...BUILDER_READONLY_DISALLOWED_CLAUDE_TOOLS]
        };
    }
  }
  if (kind === 'opencode' && refused.env === undefined) {
    if (isBuilderReadOnly || permissionMode === 'plan') {
      return { env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ default_agent: 'plan' }) } };
    }
    if (permissionMode === 'full-access') {
      return { env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ default_agent: 'build' }) } };
    }
  }
  if (permissionMode === 'plan') {
    if (kind === 'antigravity' || kind === 'pi') {
      return refused.disallowedTools === undefined
        ? { disallowedTools: [...BUILDER_READONLY_DISALLOWED_WRITE_TOOLS] }
        : {};
    }
  }
  return {};
}

interface PreparedOarContext {
  readonly preparationId: string;
  readonly runtimeId: string;
  readonly scopeId: string;
  readonly kind: OarRuntimeKind;
  readonly executablePath: string;
  readonly version: string;
  readonly workspaceDirectory: string;
  readonly permissionProfile: ExecutionPermissionProfile;
  readonly permissionMode: ExecutionPermissionMode;
  readonly authSource: RuntimeAuthSource;
  readonly storeFingerprint: string;
  readonly model: ModelSelection;
  readonly oarModel: string;
  readonly oarEffort?: string;
  readonly agentId: string;
  readonly snapshotHash: string;
  readonly instructions: readonly string[];
  readonly appendSystemPrompt?: string;
  /** In-memory environment map (may hold secrets; never persisted or logged). */
  readonly env: Readonly<Record<string, string | null>>;
  /** In-memory OAR MCP server entries (may hold resolved credentials; never persisted). */
  readonly mcpServers: readonly McpServer[];
  readonly skills: readonly PreparedRoleSkill[];
  readonly refusedSessionOptions: RefusedSessionOptions;
}

interface ObservedResourceState {
  readonly status: 'available' | 'degraded' | 'unavailable';
  readonly observed: boolean;
  readonly observedAt?: string;
}

export interface OarLiveSessionHandle {
  readonly handleId: string;
  readonly nativeSessionId: string;
  readonly runtimeId: string;
  readonly scopeId: string;
  preparationId: string;
  readonly snapshotHash: string;
  readonly permissionProfile: ExecutionPermissionProfile;
  readonly permissionMode: ExecutionPermissionMode;
  readonly kind: OarRuntimeKind;
  readonly directory: string;
  readonly callerEnvSignature?: string;
  readonly session: Session;
  readonly skillServer?: ServedMcpTools;
  exited: boolean;
  disposed: boolean;
  dispose(): Promise<void>;
}

function sanitizeCallerEnvironment(
  raw: Readonly<Record<string, string>> | undefined
): Readonly<Record<string, string>> | undefined {
  if (raw === undefined) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === '' || key === 'PATH' || typeof value !== 'string') continue;
    out[key] = value;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

function sanitizePrependPath(
  raw: readonly string[] | undefined
): readonly string[] | undefined {
  if (raw === undefined || raw.length === 0) return undefined;
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed === '' || !path.isAbsolute(trimmed)) continue;
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out.length === 0 ? undefined : out;
}

function mergeSanitizedPath(
  basePath: string | null | undefined,
  callerPath: string | undefined,
  prependPath: readonly string[] | undefined
): string | undefined {
  const parts: string[] = [];
  const push = (entry: string): void => {
    const trimmed = entry.trim();
    if (trimmed === '' || !path.isAbsolute(trimmed)) return;
    if (!parts.includes(trimmed)) parts.push(trimmed);
  };
  if (prependPath !== undefined) {
    for (const entry of prependPath) push(entry);
  }
  if (typeof callerPath === 'string') {
    for (const entry of callerPath.split(path.delimiter)) push(entry);
  }
  if (typeof basePath === 'string') {
    for (const entry of basePath.split(path.delimiter)) push(entry);
  }
  return parts.length > 0 ? parts.join(path.delimiter) : undefined;
}

function computeCallerEnvSignature(
  sessionEnvironment: Readonly<Record<string, string>> | undefined,
  prependPath: readonly string[] | undefined
): string | undefined {
  const cleanEnv = sanitizeCallerEnvironment(sessionEnvironment);
  const cleanPath = sanitizePrependPath(prependPath);
  const callerPath = typeof sessionEnvironment?.PATH === 'string' ? sessionEnvironment.PATH : undefined;
  if (cleanEnv === undefined && cleanPath === undefined && callerPath === undefined) {
    return undefined;
  }
  return stableHash({
    ...(cleanEnv === undefined ? {} : { env: cleanEnv }),
    ...(callerPath === undefined ? {} : { path: callerPath }),
    ...(cleanPath === undefined ? {} : { prependPath: cleanPath })
  });
}

export interface OarNativeSessionServiceOptions extends OarRuntimeEnvironmentOptions {
  readonly store: RuntimeStore;
  readonly dataRoot: string;
  readonly secretReader: RuntimeSecretReader;
  readonly resourceReader?: RuntimeResourceReader;
  readonly authorizer: RuntimeAuthorizer;
  readonly oarAdapter?: OarRuntimeAdapter;
  /**
   * Isolate per-agent runtime home directories under `<dataRoot>/isolated-homes/`.
   * Defaults to `true` for the real `DefaultOarRuntimeAdapter` and `false` for
   * injected fake/in-memory adapters in unit tests.
   */
  readonly isolateAgentHomes?: boolean;
  readonly probeFifoAvailable?: () => Promise<boolean>;
  readonly terminationTimeoutMs?: number;
  readonly now?: () => string;
  readonly idFactory?: () => string;
}

function validatePinnedResourceRefs(
  skills: readonly SkillPin[],
  mcp: readonly McpPin[]
): readonly {
  readonly resourceId: string;
  readonly revision: number;
  readonly digest: string;
  readonly kind: 'skill' | 'mcp';
}[] {
  const refs: Array<{
    readonly resourceId: string;
    readonly revision: number;
    readonly digest: string;
    readonly kind: 'skill' | 'mcp';
  }> = [];
  const seenSkillKeys = new Set<string>();
  for (const pin of skills) {
    if (
      typeof pin.resourceId !== 'string' ||
      !UUID_PATTERN.test(pin.resourceId) ||
      typeof pin.revision !== 'number' ||
      !Number.isInteger(pin.revision) ||
      pin.revision < 1 ||
      typeof pin.digest !== 'string' ||
      pin.digest.trim() === ''
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'A selected resource pin is missing required identity or digest data.',
        'resource_pin_invalid'
      );
    }
    const key = `${pin.resourceId}@${pin.revision}`;
    if (seenSkillKeys.has(key)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Duplicate skill pin in preparation request.',
        'resource_pin_invalid'
      );
    }
    seenSkillKeys.add(key);
    refs.push({
      resourceId: pin.resourceId,
      revision: pin.revision,
      digest: pin.digest,
      kind: 'skill'
    });
  }
  const seenMcpKeys = new Set<string>();
  for (const pin of mcp) {
    if (
      typeof pin.resourceId !== 'string' ||
      !UUID_PATTERN.test(pin.resourceId) ||
      typeof pin.revision !== 'number' ||
      !Number.isInteger(pin.revision) ||
      pin.revision < 1 ||
      typeof pin.digest !== 'string' ||
      pin.digest.trim() === ''
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'A selected resource pin is missing required identity or digest data.',
        'resource_pin_invalid'
      );
    }
    const key = `${pin.resourceId}@${pin.revision}`;
    if (seenMcpKeys.has(key)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Duplicate MCP pin in preparation request.',
        'resource_pin_invalid'
      );
    }
    seenMcpKeys.add(key);
    refs.push({
      resourceId: pin.resourceId,
      revision: pin.revision,
      digest: pin.digest,
      kind: 'mcp'
    });
  }
  return refs;
}

function mcpHasCredentials(definition: McpDefinition): boolean {
  if (definition.transport === 'stdio') {
    return Object.values(definition.environment ?? {}).some((value) => value.kind === 'secret');
  }
  return Object.values(definition.headers ?? {}).some((value) => value.kind === 'secret');
}

function mcpHasAnyCredentialValues(definition: McpDefinition): boolean {
  if (definition.transport === 'stdio') {
    return Object.keys(definition.environment ?? {}).length > 0;
  }
  return Object.keys(definition.headers ?? {}).length > 0;
}

function toAvailableInstallation(installation: RuntimeInstallation): AvailableInstallation {
  return {
    kind: 'available',
    via: 'executable',
    command: installation.executablePath,
    version: stripLeadingV(installation.version)
  };
}

/**
 * Builds an isolated OAR `SessionOptions.env` overlay stripping every ambient
 * host `process.env` key with `null` before applying the controlled runtime
 * environment and optional in-memory secret (`R1-02`: applies unconditionally
 * across all runtimes, including subprocess Pi + stdio MCP).
 */
function buildControlledSessionEnv(
  resolvedEnv: Readonly<Record<string, string>>,
  secretEntry?: readonly [string, string]
): Record<string, string | null> {
  const result: Record<string, string | null> = {};
  for (const key of Object.keys(process.env)) {
    result[key] = null;
  }
  for (const [key, value] of Object.entries(resolvedEnv)) {
    result[key] = value;
  }
  if (secretEntry !== undefined) {
    result[secretEntry[0]] = secretEntry[1];
  }
  return result;
}

/**
 * Tightens verification-only session opens (move / verifyMove / reconcileSession)
 * to minimal read-only / plan permissions without altering normal unattended
 * coding sessions (`R1-01`, `R2-01`).
 *
 * For Codex, omit `-c sandbox_mode="read-only"` from `launchArgs` because OAR's
 * `codexResumeSandboxParams` suppresses the `thread/resume` RPC `sandbox` field
 * whenever `launchArgs` overrides `sandbox_mode`; instead `DefaultOarRuntimeAdapter`
 * synchronously brackets `process.env.OAR_CODEX_SANDBOX = 'read-only'` via
 * `context.verificationReadOnly = true` so OAR sends BOTH CLI `-c sandbox_mode="read-only"`
 * AND `thread/resume` RPC `params.sandbox = "read-only"`.
 */
function verificationOpenRestrictions(
  kind: OarRuntimeKind,
  baseEnv: Readonly<Record<string, string | null>>,
  includeEnv: boolean
): {
  readonly env?: Readonly<Record<string, string | null>>;
  readonly launchArgs?: readonly string[];
} {
  if (kind === 'codex') {
    return {
      ...(includeEnv
        ? { env: { ...baseEnv, OAR_CODEX_SANDBOX: 'read-only' } }
        : {})
    };
  }
  if (kind === 'claude') {
    return {
      ...(includeEnv ? { env: baseEnv } : {}),
      launchArgs: ['--permission-mode', 'plan']
    };
  }
  return includeEnv ? { env: baseEnv } : {};
}

function sessionFromRow(row: RuntimeSessionRow): RuntimeNativeSession {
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

function combineAbortSignals(primary: AbortSignal, secondary?: AbortSignal): AbortSignal {
  if (secondary === undefined) return primary;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([primary, secondary]);
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (primary.aborted || secondary.aborted) {
    controller.abort();
    return controller.signal;
  }
  primary.addEventListener('abort', abort, { once: true });
  secondary.addEventListener('abort', abort, { once: true });
  return controller.signal;
}

/**
 * Unified OAR session service backing all 14 executable CLI runtimes through
 * `@botiverse/oar@0.143.0` (`Session` + `serveMcpTools`), while preserving
 * `RuntimeStore` durability, authorization-first checks, in-memory secret
 * isolation, and bounded `dispose()`.
 *
 * Public surface exposes ONLY `RuntimeNativeSessionService` methods; internal
 * execution ports are wired privately via `createOarNativeSessionBundle` (`R1-05`).
 */
export class OarNativeSessionService implements RuntimeNativeSessionService {
  readonly #store: RuntimeStore;
  readonly #dataRoot: string;
  readonly #secretReader: RuntimeSecretReader;
  readonly #resourceReader: RuntimeResourceReader | undefined;
  readonly #authorizer: RuntimeAuthorizer;
  readonly #oarAdapter: OarRuntimeAdapter;
  readonly #isolateAgentHomes: boolean;
  readonly #envOptions: OarRuntimeEnvironmentOptions;
  readonly #probeFifoAvailable: () => Promise<boolean>;
  readonly #terminationTimeoutMs: number;
  readonly #now: () => string;
  readonly #idFactory: () => string;
  readonly #preparations = new Map<string, PreparedOarContext>();
  readonly #observedResourcesByHandle = new Map<string, Map<string, ObservedResourceState>>();
  readonly #hadLiveHandleForPreparation = new Set<string>();
  readonly #liveSessions = new Map<string, OarLiveSessionHandle>();
  readonly #handlesById = new Map<string, OarLiveSessionHandle>();
  readonly #inFlight = new Set<{ readonly promise: Promise<void>; readonly resolve: () => void }>();
  readonly #pendingSessionDisposals = new Set<Promise<void>>();
  #sessionDisposalError: unknown = undefined;
  readonly #closeController = new AbortController();
  #closing = false;
  #disposePromise: Promise<void> | undefined;

  readonly [INTERNAL_PORTS_SYMBOL]: OarExecutionPortProvider;

  constructor(options: OarNativeSessionServiceOptions) {
    this.#store = options.store;
    this.#dataRoot = options.dataRoot;
    this.#secretReader = options.secretReader;
    this.#resourceReader = options.resourceReader;
    this.#authorizer = options.authorizer;
    this.#oarAdapter = options.oarAdapter ?? createDefaultOarRuntimeAdapter();
    this.#isolateAgentHomes =
      options.isolateAgentHomes ?? this.#oarAdapter instanceof DefaultOarRuntimeAdapter;
    this.#envOptions = options;
    this.#probeFifoAvailable = options.probeFifoAvailable ?? defaultProbeFifoAvailable;
    this.#terminationTimeoutMs = Math.max(50, options.terminationTimeoutMs ?? DEFAULT_DISPOSE_TIMEOUT_MS);
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#idFactory = options.idFactory ?? randomUUID;

    this[INTERNAL_PORTS_SYMBOL] = {
      openLiveSession: (nativeSessionId, preparationId, openOptions) =>
        this.#openLiveSession(nativeSessionId, preparationId, openOptions),
      getExistingLiveSession: (nativeSessionId) => this.#getExistingLiveSession(nativeSessionId),
      getLiveSessionByHandleId: (handleId) => this.#getLiveSessionByHandleId(handleId),
      authorizeCompaction: (request) => this.#authorizeOwnedCompaction(request),
      executeCompaction: (request) => this.#executeCompaction(request),
      beginClose: () => {
        this.#closing = true;
        this.#closeController.abort();
      }
    };
  }

  get dataRoot(): string {
    return this.#dataRoot;
  }

  #assertOpen(): void {
    if (this.#closing) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native runtime module is closing.',
        'runtime_closed'
      );
    }
  }

  async #track<T>(fn: () => Promise<T>): Promise<T> {
    this.#assertOpen();
    let resolve!: () => void;
    const promise = new Promise<void>((res) => {
      resolve = res;
    });
    const entry = { promise, resolve };
    this.#inFlight.add(entry);
    try {
      return await fn();
    } finally {
      this.#inFlight.delete(entry);
      resolve();
    }
  }

  #evictSupersededPreparations(scopeId: string, keepPreparationId: string): void {
    const livePrepIds = new Set<string>();
    for (const handle of this.#liveSessions.values()) {
      if (!handle.disposed) livePrepIds.add(handle.preparationId);
    }
    for (const [id, ctx] of this.#preparations.entries()) {
      if (id === keepPreparationId) continue;
      if (ctx.scopeId === scopeId && !livePrepIds.has(id)) {
        this.#preparations.delete(id);
      }
    }
    if (this.#preparations.size > MAX_CACHED_PREPARATIONS) {
      for (const id of this.#preparations.keys()) {
        if (this.#preparations.size <= MAX_CACHED_PREPARATIONS) break;
        if (id === keepPreparationId || livePrepIds.has(id)) continue;
        this.#preparations.delete(id);
      }
    }
  }

  #recordHandleResourceObservation(
    handleId: string,
    nativeName: string,
    state: ObservedResourceState
  ): void {
    let map = this.#observedResourcesByHandle.get(handleId);
    if (map === undefined) {
      map = new Map<string, ObservedResourceState>();
      this.#observedResourcesByHandle.set(handleId, map);
    }
    map.set(nativeName, state);
  }

  #applyAgentHomeIsolation(
    sessionEnv: Record<string, string | null>,
    kind: OarRuntimeKind,
    scopeId: string,
    authSource: RuntimeAuthSource,
    resolvedEnv: ResolvedOarRuntimeEnvironment,
    permissionProfile: ExecutionPermissionProfile,
    modelSecretEntry?: readonly [string, string]
  ): Record<string, string | null> {
    if (!this.#isolateAgentHomes || this.#dataRoot.trim() === '') {
      return sessionEnv;
    }
    // `builder_readonly` Codex uses DefaultOarRuntimeAdapter's dedicated
    // `prepareIsolatedCodexBuilderHome`, which inspects the real host CODEX_HOME.
    if (permissionProfile === 'builder_readonly' && kind === 'codex') {
      return sessionEnv;
    }
    const isolated = prepareIsolatedAgentHome({
      dataRoot: this.#dataRoot,
      kind,
      scopeId,
      resolvedEnv,
      copyNativeAuth: authSource === 'native_current',
      ...(this.#envOptions.hostEnv === undefined ? {} : { hostEnv: this.#envOptions.hostEnv }),
      ...(this.#envOptions.homeDirectory === undefined
        ? {}
        : { homeDirectory: this.#envOptions.homeDirectory })
    });
    const next: Record<string, string | null> = { ...sessionEnv, ...isolated.envOverrides };
    if (modelSecretEntry !== undefined) {
      next[modelSecretEntry[0]] = modelSecretEntry[1];
    }
    return next;
  }

  async prepare(request: RuntimePreparationRequest): Promise<RuntimePreparation> {
    return this.#track(() => this.#prepare(request));
  }

  async #prepare(request: RuntimePreparationRequest): Promise<RuntimePreparation> {
    assertUuid(request.runtimeId, 'runtimeId');
    assertUuid(request.scopeId, 'scopeId');
    if (request.settings.scopeId !== undefined && request.settings.scopeId !== request.scopeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The resolved settings scope does not match the preparation scope.',
        'scope_mismatch'
      );
    }
    const workspaceDirectory = accessibleWorkspace(request.workspaceDirectory);
    const hasResources = request.settings.skills.length > 0 || request.settings.mcp.length > 0;
    const resourceRefs = hasResources
      ? validatePinnedResourceRefs(request.settings.skills, request.settings.mcp)
      : [];

    this.#authorizer.authorize('prepare', {
      actor: 'local-owner',
      scopeId: request.scopeId,
      runtimeId: request.runtimeId,
      workspaceDirectory,
      roleRevision: request.settings.roleRevision,
      resourceRefs
    });

    const rawInstallation = this.#store.getInstallation(request.runtimeId);
    if (!rawInstallation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The runtime installation is not registered.',
        'runtime_not_registered'
      );
    }
    const installation = upgradeTransitionalOarCapabilities(rawInstallation);
    assertExecutionSupported(installation);
    const kind = installation.kind as OarRuntimeKind;
    const catalog = getOarRuntimeCatalogEntry(kind);
    if (!catalog) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime kind '${installation.kind}' is not supported by this build.`,
        'unsupported_runtime_kind'
      );
    }

    const rawProfile = request.settings.permissionProfile;
    if (rawProfile !== undefined && rawProfile !== 'standard' && rawProfile !== 'builder_readonly') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Invalid execution permission profile '${String(rawProfile)}'.`,
        'invalid_request'
      );
    }
    const permissionProfile: ExecutionPermissionProfile = rawProfile ?? 'standard';
    if (permissionProfile === 'builder_readonly') {
      if (!BUILDER_READONLY_KINDS.has(kind)) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Runtime '${kind}' does not support read-only builder execution.`,
          'builder_readonly_unsupported'
        );
      }
      if (request.settings.skills.length > 0 || request.settings.mcp.length > 0) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'Read-only builder execution cannot mount skills or MCP servers.',
          'builder_readonly_resources_disallowed'
        );
      }
    }

    // Iron lock: builder_readonly ignores any requested permissionMode and locks read-only behavior.
    const permissionMode: ExecutionPermissionMode =
      permissionProfile === 'builder_readonly'
        ? 'full-access'
        : request.settings.permissionMode === undefined
          ? 'full-access'
          : isExecutionPermissionMode(request.settings.permissionMode)
            ? request.settings.permissionMode
            : (() => {
                throw new RuntimeModuleError(
                  'runtime_unavailable',
                  `Permission mode '${String(request.settings.permissionMode)}' is not supported.`,
                  'permission_mode_unsupported'
                );
              })();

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
    const credentialIds = request.settings.credentialIds ?? [];
    if (authSource === 'native_current') {
      if (credentialIds.length > 0) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'Native-current preparation cannot be combined with a SIDERA model credential.',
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
          'A provider accepts exactly one credential binding.',
          'credential_ambiguous'
        );
      }
      assertUuid(credentialIds[0]!, 'credentialId');
    }

    const resolvedEnv = resolveOarRuntimeEnvironment(kind, this.#envOptions);
    if (
      kind === 'opencode' &&
      authSource === 'native_current' &&
      resolvedEnv.opencodeDbUnsupported === true
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'OPENCODE_DB overrides are not supported for native-current execution; refusing to use a different account store.',
        'native_db_override_unsupported'
      );
    }
    const storeFingerprint = computeStoreLocationFingerprint(kind, authSource, resolvedEnv);

    const availableInstallation = toAvailableInstallation(installation);
    const sessionCaps: SessionCapabilityDeclaration = await this.#oarAdapter.sessionCapabilities(
      kind,
      availableInstallation
    );
    const refused: RefusedSessionOptions =
      this.#oarAdapter.refusedSessionOptions !== undefined
        ? await this.#oarAdapter.refusedSessionOptions(kind, availableInstallation)
        : (sessionCaps.refusedSessionOptions ?? {});
    if (permissionProfile === 'builder_readonly' && kind === 'claude' && refused.userConfiguration !== undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime '${kind}' does not support read-only builder execution (${refused.userConfiguration}).`,
        'builder_readonly_unsupported'
      );
    }
    if (permissionProfile === 'standard') {
      const supportedModesCap = permissionModesForOar(kind, {
        ...sessionCaps,
        refusedSessionOptions: refused
      });
      const supportedModes = Array.isArray(supportedModesCap.constraints.supportedModes)
        ? (supportedModesCap.constraints.supportedModes as readonly string[])
        : ['full-access'];
      if (!supportedModes.includes(permissionMode)) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Runtime '${kind}' does not support permission mode '${permissionMode}'.`,
          'permission_mode_unsupported'
        );
      }
    }
    const mcpTransports = new Set(sessionCaps.mcpTransports ?? []);
    const onDemandMcpSkills =
      refused.appendSystemPrompt === undefined &&
      mcpTransports.has('http') &&
      refused.mcpServerCredentials === undefined &&
      refused.mcpServers === undefined;

    // Validate and bind returned resources strictly to authorized request pins BEFORE reading secrets (`R1-04`).
    const preparedSkills: PreparedRoleSkill[] = [];
    const validatedMcps: Array<{
      readonly pin: McpPin;
      readonly validated: ValidatedMcpDefinition;
    }> = [];

    if (hasResources) {
      if (!this.#resourceReader) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'Selected resources require a host resource reader.',
          'resource_reader_unavailable'
        );
      }
      let readResult;
      try {
        readResult = await this.#resourceReader.read(
          {
            actor: 'local-owner',
            runtimeId: request.runtimeId,
            scopeId: request.scopeId,
            roleRevision: request.settings.roleRevision
          },
          {
            skills: request.settings.skills,
            mcp: request.settings.mcp
          }
        );
      } catch {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'A selected resource could not be read with its exact pinned identity.',
          'resource_read_failed'
        );
      }

      if (readResult.skills.length !== request.settings.skills.length) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The host resource reader returned a different number of skills than pinned.',
          'resource_read_failed'
        );
      }
      if (readResult.mcp.length !== request.settings.mcp.length) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The host resource reader returned a different number of MCP definitions than pinned.',
          'resource_read_failed'
        );
      }

      const expectedSkills = new Map<string, SkillPin>(
        request.settings.skills.map((pin) => [`${pin.resourceId!}@${pin.revision!}`, pin] as const)
      );
      const matchedSkillKeys = new Set<string>();
      const seenSkillNames = new Set<string>();

      for (const item of readResult.skills) {
        const key = `${item.pin?.resourceId ?? ''}@${item.pin?.revision ?? ''}`;
        const authorizedPin = expectedSkills.get(key);
        if (
          authorizedPin === undefined ||
          matchedSkillKeys.has(key) ||
          item.pin.digest !== authorizedPin.digest ||
          item.pin.name !== authorizedPin.name
        ) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'The host resource reader returned an unauthorized or duplicate skill resource.',
            'resource_read_failed'
          );
        }
        matchedSkillKeys.add(key);

        let validated: ValidatedSkillPackage;
        try {
          validated = validateSkillPackage({
            format: 'sidera-skill-v1',
            files: item.package.files
          });
        } catch {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'A pinned skill package failed validation.',
            'resource_read_failed'
          );
        }
        if (validated.manifest.packageHash !== authorizedPin.digest) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'A pinned skill package digest did not match the authorized pin.',
            'resource_read_failed'
          );
        }
        const filesMap = new Map(validated.files.map((file) => [file.path, file] as const));
        const skillMd = filesMap.get('SKILL.md')?.content ?? '';
        const meta = extractSkillFrontmatterMetadata(skillMd, authorizedPin.name);
        if (seenSkillNames.has(meta.name)) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            `Duplicate mounted skill name '${meta.name}'.`,
            'duplicate_skill_name'
          );
        }
        seenSkillNames.add(meta.name);
        preparedSkills.push({
          resourceId: authorizedPin.resourceId!,
          revision: authorizedPin.revision!,
          name: meta.name,
          description: meta.description,
          sourceDigest: validated.manifest.packageHash,
          files: filesMap
        });
      }
      if (matchedSkillKeys.size !== expectedSkills.size) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'Not all authorized skills were returned by the host resource reader.',
          'resource_read_failed'
        );
      }

      const expectedMcps = new Map<string, McpPin>(
        request.settings.mcp.map((pin) => [`${pin.resourceId!}@${pin.revision!}`, pin] as const)
      );
      const matchedMcpKeys = new Set<string>();
      const seenMcps = new Set<string>();

      for (const item of readResult.mcp) {
        const key = `${item.pin?.resourceId ?? ''}@${item.pin?.revision ?? ''}`;
        const authorizedPin = expectedMcps.get(key);
        if (
          authorizedPin === undefined ||
          matchedMcpKeys.has(key) ||
          item.pin.digest !== authorizedPin.digest ||
          item.pin.name !== authorizedPin.name
        ) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'The host resource reader returned an unauthorized or duplicate MCP resource.',
            'resource_read_failed'
          );
        }
        matchedMcpKeys.add(key);

        let validated: ValidatedMcpDefinition;
        try {
          validated = validateMcpDefinition(item.definition.definition);
        } catch {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'A pinned MCP definition failed validation.',
            'resource_read_failed'
          );
        }
        if (validated.digest !== authorizedPin.digest) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'A pinned MCP definition digest did not match the authorized pin.',
            'resource_read_failed'
          );
        }
        const name = authorizedPin.name.trim();
        if (
          name === '' ||
          RESERVED_MCP_NAMES.has(name) ||
          seenMcps.has(name) ||
          (preparedSkills.length > 0 && name === SIDERA_SKILLS_MCP_SERVER_NAME)
        ) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            `Invalid or duplicate MCP server name '${name}'.`,
            'mcp_server_name_invalid'
          );
        }
        seenMcps.add(name);
        validatedMcps.push({ pin: authorizedPin, validated });
      }
      if (matchedMcpKeys.size !== expectedMcps.size) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'Not all authorized MCP definitions were returned by the host resource reader.',
          'resource_read_failed'
        );
      }
    }

    const mcpServerKeys = safeMcpServerKeys(validatedMcps, true);

    // Fail-closed capability checks for enabled MCPs and mounted Skills BEFORE reading secrets.
    const enabledMcps = validatedMcps.filter((item) => item.validated.definition.enabled);
    for (const item of enabledMcps) {
      const def = item.validated.definition;
      if (!mcpTransports.has(def.transport)) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Runtime '${kind}' does not support '${def.transport}' MCP transport.`,
          'mcp_transport_unsupported'
        );
      }
      if (mcpHasAnyCredentialValues(def) && refused.mcpServerCredentials !== undefined) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Runtime '${kind}' refuses MCP server credentials (${refused.mcpServerCredentials}).`,
          'mcp_credentials_unsupported'
        );
      }
    }

    if (preparedSkills.length > 0) {
      const inlinePromptSkills =
        refused.appendSystemPrompt === undefined && canInlineRoleSkills(preparedSkills);
      if (!onDemandMcpSkills && !inlinePromptSkills) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Runtime '${kind}' does not support mounted role skill delivery.`,
          'skills_unsupported'
        );
      }
    }

    // R1-03: Claude and Qoder hand over --mcp-config via handOverMcpConfigFile,
    // which falls back to a plain 0600 file if `mkfifo -m 600` is unavailable.
    // Pre-check POSIX FIFO support BEFORE reading any secrets.
    if (FIFO_MCP_RUNTIMES.has(kind)) {
      const hasSecretUserMcp = enabledMcps.some((item) =>
        mcpHasCredentials(item.validated.definition)
      );
      if (hasSecretUserMcp || (preparedSkills.length > 0 && onDemandMcpSkills)) {
        const fifoAvailable = await this.#probeFifoAvailable();
        if (!fifoAvailable) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            `Runtime '${kind}' requires POSIX FIFO (mkfifo) support to deliver MCP credentials without writing secrets to disk.`,
            hasSecretUserMcp ? 'mcp_credentials_unsupported' : 'skills_unsupported'
          );
        }
      }
    }

    // Resolve model secret (in-memory only) after verifying target env var exists.
    let modelSecretEntry: readonly [string, string] | undefined;
    let modelCredentialFact: { readonly credentialId: string; readonly version: number } | undefined;
    if (authSource === 'workbench_credential') {
      if (refused.env !== undefined) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Runtime '${kind}' refuses session environment overrides (${refused.env}).`,
          'credential_env_unsupported'
        );
      }
      const credentials = await this.#oarAdapter.credentialsOf(kind);
      const envName = selectCredentialEnvName(credentials, catalog, model.providerId);
      if (envName === undefined) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Runtime '${kind}' does not declare a secret environment variable for provider '${model.providerId}'.`,
          'credential_env_unsupported'
        );
      }
      let secret;
      try {
        secret = await this.#secretReader.read(
          {
            actor: 'local-owner',
            purpose: 'model-provider',
            scopeId: request.scopeId,
            roleRevision: request.settings.roleRevision
          },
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
      modelSecretEntry = [envName, secret.value];
      modelCredentialFact = { credentialId: secret.credentialId, version: secret.version };
    }

    // Resolve MCP secrets (in-memory only) for enabled MCP entries.
    const mcpServers: McpServer[] = [];
    const mcpCredentialFacts: Array<{
      readonly resourceId: string;
      readonly revision: number;
      readonly credentialId: string;
      readonly version: number;
      readonly field: string;
    }> = [];

    for (const item of enabledMcps) {
      const def = item.validated.definition;
      const resourceRef = { resourceId: item.pin.resourceId!, revision: item.pin.revision! };
      const serverKey =
        mcpServerKeys.get(`${resourceRef.resourceId}@${resourceRef.revision}`) ??
        item.pin.name.trim();
      if (def.transport === 'stdio') {
        const envEntries: Record<string, string> = {};
        for (const [key, val] of Object.entries(def.environment ?? {})) {
          if (val.kind === 'literal') {
            envEntries[key] = val.value;
          } else {
            let secret;
            try {
              secret = await this.#secretReader.read(
                {
                  actor: 'local-owner',
                  purpose: 'mcp',
                  scopeId: request.scopeId,
                  roleRevision: request.settings.roleRevision,
                  resourceRef
                },
                val.credentialId
              );
            } catch {
              throw new RuntimeModuleError(
                'runtime_unavailable',
                'A selected MCP credential could not be read.',
                'resource_secret_unavailable'
              );
            }
            this.#assertOpen();
            envEntries[key] = secret.value;
            mcpCredentialFacts.push({
              resourceId: resourceRef.resourceId,
              revision: resourceRef.revision,
              credentialId: secret.credentialId,
              version: secret.version,
              field: `env.${key}`
            });
          }
        }
        const [command, ...args] = def.command;
        mcpServers.push({
          name: serverKey,
          command: command!,
          ...(args.length === 0 ? {} : { args }),
          ...(Object.keys(envEntries).length === 0 ? {} : { env: envEntries })
        });
      } else {
        const headers: Record<string, string> = {};
        for (const [key, val] of Object.entries(def.headers ?? {})) {
          if (val.kind === 'literal') {
            headers[key] = val.value;
          } else {
            let secret;
            try {
              secret = await this.#secretReader.read(
                {
                  actor: 'local-owner',
                  purpose: 'mcp',
                  scopeId: request.scopeId,
                  roleRevision: request.settings.roleRevision,
                  resourceRef
                },
                val.credentialId
              );
            } catch {
              throw new RuntimeModuleError(
                'runtime_unavailable',
                'A selected MCP credential could not be read.',
                'resource_secret_unavailable'
              );
            }
            this.#assertOpen();
            headers[key] = secret.value;
            mcpCredentialFacts.push({
              resourceId: resourceRef.resourceId,
              revision: resourceRef.revision,
              credentialId: secret.credentialId,
              version: secret.version,
              field: `header.${key}`
            });
          }
        }
        mcpServers.push({
          name: serverKey,
          type: 'http',
          url: def.url,
          ...(Object.keys(headers).length === 0 ? {} : { headers })
        });
      }
    }

    this.#assertOpen();
    const rawCurrentInstallation = this.#store.getInstallation(request.runtimeId);
    if (!rawCurrentInstallation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The runtime installation is not registered.',
        'runtime_not_registered'
      );
    }
    const currentInstallation = upgradeTransitionalOarCapabilities(rawCurrentInstallation);
    assertExecutionSupported(currentInstallation);
    if (
      currentInstallation.version !== installation.version ||
      currentInstallation.executablePath !== installation.executablePath
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The selected installation changed during preparation.',
        'runtime_installation_changed'
      );
    }

    const effectiveVariant = request.settings.thinking?.variant ?? model.variant;
    const selectedModel: ModelSelection = {
      providerId: model.providerId,
      modelId: model.modelId,
      ...(effectiveVariant === undefined ? {} : { variant: effectiveVariant })
    };
    const agentId = agentIdFor(request.scopeId);
    const sessionEnv = this.#applyAgentHomeIsolation(
      buildControlledSessionEnv(resolvedEnv.env, modelSecretEntry),
      kind,
      request.scopeId,
      authSource,
      resolvedEnv,
      permissionProfile,
      modelSecretEntry
    );
    const hasExplicitInstructions = request.settings.instructions.some((line) => line.trim() !== '');
    const appendSystemPrompt =
      refused.appendSystemPrompt !== undefined &&
      preparedSkills.length === 0 &&
      !hasExplicitInstructions
        ? undefined
        : preparedSkills.length > 0 && !onDemandMcpSkills
          ? buildInlineRoleSkillSystemPrompt(
              request.settings.instructions,
              preparedSkills
            )
          : buildRoleSkillSystemPrompt(request.settings.instructions, preparedSkills);

    const preparationId = this.#idFactory();
    const createdAt = this.#now();
    const snapshotHash = stableHash({
      runtimeId: request.runtimeId,
      kind,
      runtimeVersion: installation.version,
      scopeId: request.scopeId,
      workspaceDirectory,
      ...(permissionProfile === 'standard' ? {} : { permissionProfile }),
      ...(permissionMode === 'full-access' ? {} : { permissionMode }),
      authSource,
      storeFingerprint,
      model: selectedModel,
      instructions: request.settings.instructions,
      skills: preparedSkills.map((item) => ({
        resourceId: item.resourceId,
        revision: item.revision,
        name: item.name,
        sourceDigest: item.sourceDigest
      })),
      mcp: validatedMcps.map((item) => ({
        resourceId: item.pin.resourceId,
        revision: item.pin.revision,
        name: item.pin.name,
        digest: item.validated.digest,
        enabled: item.validated.definition.enabled
      })),
      ...(modelCredentialFact === undefined ? {} : { modelCredential: modelCredentialFact }),
      mcpCredentials: mcpCredentialFacts,
      deliveryVersion: OAR_DELIVERY_VERSION
    });

    const persistResourceSnapshot =
      hasResources ||
      permissionProfile !== 'standard' ||
      permissionMode !== 'full-access' ||
      request.settings.instructions.length > 0;
    const resourceSnapshot: RuntimePreparationResourceSnapshot | undefined = persistResourceSnapshot
      ? {
          schema: 'sidera.runtime-preparation-resources-v1',
          deliveryVersion: OAR_DELIVERY_VERSION,
          workspaceDirectory,
          authSource,
          permissionProfile,
          ...(permissionMode === 'full-access' ? {} : { permissionMode }),
          ...(request.settings.instructions.length === 0
            ? {}
            : { instructions: [...request.settings.instructions] }),
          ...(modelCredentialFact === undefined ? {} : { modelCredential: modelCredentialFact }),
          mcpCredentials: mcpCredentialFacts,
          resources: [
            ...preparedSkills.map((item) => ({
              resourceId: item.resourceId,
              revision: item.revision,
              kind: 'skill' as const,
              name: item.name,
              nativeName: item.name,
              sourceDigest: item.sourceDigest,
              deliveryDigest: item.sourceDigest
            })),
            ...validatedMcps.map((item) => ({
              resourceId: item.pin.resourceId!,
              revision: item.pin.revision!,
              kind: 'mcp' as const,
              name: item.pin.name,
              nativeName:
                mcpServerKeys.get(
                  `${item.pin.resourceId!}@${item.pin.revision!}`
                ) ?? item.pin.name.trim(),
              sourceDigest: item.validated.digest,
              deliveryDigest: item.validated.digest,
              transport: item.validated.definition.transport,
              enabled: item.validated.definition.enabled
            }))
          ]
        }
      : undefined;

    const preparationRow: RuntimePreparationRow = {
      preparationId,
      authSource,
      runtimeId: request.runtimeId,
      scopeId: request.scopeId,
      snapshotHash,
      processId: `oar:${preparationId}`,
      agentId,
      model: selectedModel,
      workspaceDirectory,
      configPath: storeFingerprint,
      createdAt,
      ...(resourceSnapshot === undefined ? {} : { resourceSnapshot })
    };
    this.#store.addPreparation(preparationRow);

    this.#preparations.set(preparationId, {
      preparationId,
      runtimeId: request.runtimeId,
      scopeId: request.scopeId,
      kind,
      executablePath: installation.executablePath,
      version: installation.version,
      workspaceDirectory,
      permissionProfile,
      permissionMode,
      authSource,
      storeFingerprint,
      model: selectedModel,
      oarModel: formatOarModelSelection(kind, selectedModel),
      ...(effectiveVariant === undefined ? {} : { oarEffort: effectiveVariant }),
      agentId,
      snapshotHash,
      instructions: request.settings.instructions,
      ...(appendSystemPrompt === undefined ? {} : { appendSystemPrompt }),
      env: sessionEnv,
      mcpServers,
      skills: preparedSkills,
      refusedSessionOptions: refused
    });
    this.#evictSupersededPreparations(request.scopeId, preparationId);

    // R1-15 / R2-11: At prepare() time, no session has opened yet. Report validated
    // config (`verified: true`) honestly without fabricating runtime observation.
    const publicResources: readonly RuntimePreparationResource[] | undefined =
      resourceSnapshot === undefined || resourceSnapshot.resources.length === 0
        ? undefined
        : resourceSnapshot.resources.map((item) => ({
            resourceId: item.resourceId,
            revision: item.revision,
            kind: item.kind,
            name: item.name,
            nativeName: item.nativeName,
            sourceDigest: item.sourceDigest,
            ...(item.deliveryDigest === undefined ? {} : { deliveryDigest: item.deliveryDigest }),
            ...(item.transport === undefined ? {} : { transport: item.transport }),
            ...(item.enabled === undefined ? {} : { enabled: item.enabled }),
            status: 'not_reported',
            observed: false,
            verified: true
          }));

    return {
      preparationId,
      authSource,
      runtimeId: request.runtimeId,
      scopeId: request.scopeId,
      snapshotHash,
      model: selectedModel,
      agentId,
      workspaceDirectory,
      status: 'ready',
      ...(publicResources === undefined ? {} : { resources: publicResources })
    };
  }

  #contextForPreparation(preparation: RuntimePreparationRow): PreparedOarContext {
    const cached = this.#preparations.get(preparation.preparationId);
    if (cached !== undefined) return cached;
    const rawInstallation = this.#store.getInstallation(preparation.runtimeId);
    if (!rawInstallation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The runtime installation is not registered.',
        'runtime_not_registered'
      );
    }
    const installation = upgradeTransitionalOarCapabilities(rawInstallation);
    assertExecutionSupported(installation);
    const kind = installation.kind as OarRuntimeKind;
    if (
      preparation.authSource !== 'native_current' ||
      (preparation.resourceSnapshot?.resources.length ?? 0) > 0
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'In-memory preparation credentials or resources are no longer available; re-prepare before opening.',
        'preparation_context_unavailable'
      );
    }
    const resolvedEnv = resolveOarRuntimeEnvironment(kind, this.#envOptions);
    const storeFingerprint = computeStoreLocationFingerprint(kind, 'native_current', resolvedEnv);
    const rawPersistedProfile = preparation.resourceSnapshot?.permissionProfile;
    if (
      rawPersistedProfile !== undefined &&
      rawPersistedProfile !== 'standard' &&
      rawPersistedProfile !== 'builder_readonly'
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Persisted preparation context cannot be reconstructed verbatim; re-prepare before opening.',
        'preparation_context_unavailable'
      );
    }
    const permissionProfile: ExecutionPermissionProfile = rawPersistedProfile ?? 'standard';
    if (permissionProfile === 'builder_readonly' && !BUILDER_READONLY_KINDS.has(kind)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime '${kind}' does not support read-only builder execution.`,
        'builder_readonly_unsupported'
      );
    }
    const rawPersistedMode = preparation.resourceSnapshot?.permissionMode;
    if (rawPersistedMode !== undefined && !isExecutionPermissionMode(rawPersistedMode)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Persisted preparation context cannot be reconstructed verbatim; re-prepare before opening.',
        'preparation_context_unavailable'
      );
    }
    const permissionMode: ExecutionPermissionMode =
      permissionProfile === 'builder_readonly' ? 'full-access' : (rawPersistedMode ?? 'full-access');
    const rawInstructions = preparation.resourceSnapshot?.instructions;
    if (
      rawInstructions !== undefined &&
      (!Array.isArray(rawInstructions) || !rawInstructions.every((entry) => typeof entry === 'string'))
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Persisted preparation context cannot be reconstructed verbatim; re-prepare before opening.',
        'preparation_context_unavailable'
      );
    }
    const persistedInstructions: readonly string[] = rawInstructions ?? [];
    const reconstructedHash = stableHash({
      runtimeId: preparation.runtimeId,
      kind,
      runtimeVersion: installation.version,
      scopeId: preparation.scopeId,
      workspaceDirectory: preparation.workspaceDirectory,
      ...(permissionProfile === 'standard' ? {} : { permissionProfile }),
      ...(permissionMode === 'full-access' ? {} : { permissionMode }),
      authSource: 'native_current',
      storeFingerprint,
      model: preparation.model,
      instructions: persistedInstructions,
      skills: [],
      mcp: [],
      mcpCredentials: [],
      deliveryVersion: OAR_DELIVERY_VERSION
    });
    if (reconstructedHash !== preparation.snapshotHash) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Persisted preparation context cannot be reconstructed verbatim; re-prepare before opening.',
        'preparation_context_unavailable'
      );
    }
    const appendSystemPrompt = buildRoleSkillSystemPrompt(persistedInstructions, []);
    const reconstructedEnv = this.#applyAgentHomeIsolation(
      buildControlledSessionEnv(resolvedEnv.env),
      kind,
      preparation.scopeId,
      'native_current',
      resolvedEnv,
      permissionProfile
    );
    return {
      preparationId: preparation.preparationId,
      runtimeId: preparation.runtimeId,
      scopeId: preparation.scopeId,
      kind,
      executablePath: installation.executablePath,
      version: installation.version,
      workspaceDirectory: preparation.workspaceDirectory,
      permissionProfile,
      permissionMode,
      authSource: 'native_current',
      storeFingerprint,
      model: preparation.model,
      oarModel: formatOarModelSelection(kind, preparation.model),
      ...(preparation.model.variant === undefined ? {} : { oarEffort: preparation.model.variant }),
      agentId: preparation.agentId,
      snapshotHash: preparation.snapshotHash,
      instructions: persistedInstructions,
      ...(appendSystemPrompt === undefined ? {} : { appendSystemPrompt }),
      env: reconstructedEnv,
      mcpServers: [],
      skills: [],
      refusedSessionOptions: {}
    };
  }

  async #openManagedSession(
    ctx: PreparedOarContext,
    options: {
      readonly resume?: string;
      readonly cwdOverride?: string;
      readonly title?: string;
      readonly signal?: AbortSignal;
      readonly handoffHistory?: readonly RuntimeHandoffTurn[];
      readonly sessionEnvironment?: Readonly<Record<string, string>>;
      readonly prependPath?: readonly string[];
    }
  ): Promise<OarLiveSessionHandle> {
    if (this.#oarAdapter.openSession === undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The configured OAR adapter does not support opening sessions.',
        'oar_session_unsupported'
      );
    }
    const rawInstallation = this.#store.getInstallation(ctx.runtimeId);
    if (!rawInstallation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The runtime installation is not registered.',
        'runtime_not_registered'
      );
    }
    const installation = upgradeTransitionalOarCapabilities(rawInstallation);
    assertExecutionSupported(installation);

    let skillServer: ServedMcpTools | undefined;
    try {
      this.#assertOpen();
      const includeName =
        options.title !== undefined &&
        options.title.trim() !== '' &&
        ctx.refusedSessionOptions.name === undefined;

      const availableInst = toAvailableInstallation(installation);
      const liveCaps = await this.#oarAdapter.sessionCapabilities(ctx.kind, availableInst);
      const liveRefused: RefusedSessionOptions =
        this.#oarAdapter.refusedSessionOptions !== undefined
          ? await this.#oarAdapter.refusedSessionOptions(ctx.kind, availableInst)
          : (liveCaps.refusedSessionOptions ?? {});
      const isBuilderReadOnly = ctx.permissionProfile === 'builder_readonly';
      if (isBuilderReadOnly) {
        if (!BUILDER_READONLY_KINDS.has(ctx.kind)) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            `Runtime '${ctx.kind}' does not support read-only builder execution.`,
            'builder_readonly_unsupported'
          );
        }
        if (ctx.kind === 'claude' && liveRefused.userConfiguration !== undefined) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            `Runtime '${ctx.kind}' does not support read-only builder execution.`,
            'builder_readonly_unsupported'
          );
        }
      } else {
        const supportedModesCap = permissionModesForOar(ctx.kind, {
          ...liveCaps,
          refusedSessionOptions: liveRefused
        });
        const supportedModes = Array.isArray(supportedModesCap.constraints.supportedModes)
          ? (supportedModesCap.constraints.supportedModes as readonly string[])
          : ['full-access'];
        if (!supportedModes.includes(ctx.permissionMode)) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            `Runtime '${ctx.kind}' does not support permission mode '${ctx.permissionMode}'.`,
            'permission_mode_unsupported'
          );
        }
      }

      // `serveMcpTools` binds a random Bearer token via HTTP headers. Mounted
      // role skills are a committed capability: if the live CLI cannot serve
      // them over loopback HTTP MCP, fail closed instead of silently losing
      // the tools. A pure handoff-history server is optional and is skipped
      // silently so a restricted CLI can still open its first turn.
      const supportsHttpMcp =
        liveCaps.mcpTransports === undefined || liveCaps.mcpTransports.includes('http');
      const localMcpRefused =
        ctx.refusedSessionOptions.mcpServers !== undefined ||
        ctx.refusedSessionOptions.mcpServerCredentials !== undefined ||
        liveRefused.mcpServers !== undefined ||
        liveRefused.mcpServerCredentials !== undefined;
      let effectiveAppendSystemPrompt =
        (ctx.refusedSessionOptions.appendSystemPrompt !== undefined ||
          liveRefused.appendSystemPrompt !== undefined) &&
        ctx.skills.length === 0 &&
        !ctx.instructions.some((line) => line.trim() !== '')
          ? undefined
          : ctx.appendSystemPrompt;
      if (ctx.skills.length > 0) {
        if (supportsHttpMcp && !localMcpRefused) {
          skillServer = await startRoleSkillMcpServer(ctx.skills, {
            ...(options.handoffHistory === undefined
              ? {}
              : { handoffHistory: options.handoffHistory })
          });
        } else if (
          ctx.refusedSessionOptions.appendSystemPrompt === undefined &&
          liveRefused.appendSystemPrompt === undefined &&
          canInlineRoleSkills(ctx.skills)
        ) {
          effectiveAppendSystemPrompt = buildInlineRoleSkillSystemPrompt(
            ctx.instructions,
            ctx.skills
          );
        } else {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            `Runtime '${ctx.kind}' cannot deliver mounted role skills on demand or inline.`,
            'skills_unsupported'
          );
        }
      } else if ((options.handoffHistory?.length ?? 0) > 0 && supportsHttpMcp && !localMcpRefused) {
        skillServer = await startRoleSkillMcpServer([], {
          handoffHistory: options.handoffHistory
        });
      }
      this.#assertOpen();
      const allMcpServers: McpServer[] = [
        ...ctx.mcpServers,
        ...(skillServer === undefined ? [] : [skillServer.server])
      ];

      const modeConfig = resolvePermissionModeSessionConfig(
        ctx.kind,
        isBuilderReadOnly ? 'full-access' : ctx.permissionMode,
        isBuilderReadOnly,
        liveRefused
      );
      const mergedEnv: Record<string, string | null> = {
        ...ctx.env,
        ...modeConfig.env
      };
      // CLI-M1: Never inject caller environment or prependPath into read-only builder sessions.
      const callerEnvSignature = isBuilderReadOnly
        ? undefined
        : computeCallerEnvSignature(options.sessionEnvironment, options.prependPath);
      if (!isBuilderReadOnly) {
        const callerEnv = sanitizeCallerEnvironment(options.sessionEnvironment);
        if (callerEnv !== undefined) {
          for (const [key, value] of Object.entries(callerEnv)) {
            if (typeof mergedEnv[key] !== 'string') {
              mergedEnv[key] = value;
            }
          }
        }
        const sanitizedPrepend = sanitizePrependPath(options.prependPath);
        const rawCallerPath = options.sessionEnvironment?.PATH;
        if (sanitizedPrepend !== undefined || typeof rawCallerPath === 'string') {
          const nextPath = mergeSanitizedPath(
            typeof mergedEnv.PATH === 'string' ? mergedEnv.PATH : undefined,
            rawCallerPath,
            sanitizedPrepend
          );
          if (nextPath !== undefined) {
            mergedEnv.PATH = nextPath;
          }
        }
      }
      if (
        ctx.kind === 'opencode' &&
        typeof ctx.env.OPENCODE_CONFIG_CONTENT === 'string' &&
        typeof modeConfig.env?.OPENCODE_CONFIG_CONTENT === 'string'
      ) {
        try {
          const existing = JSON.parse(ctx.env.OPENCODE_CONFIG_CONTENT) as unknown;
          const incoming = JSON.parse(
            modeConfig.env.OPENCODE_CONFIG_CONTENT
          ) as unknown;
          if (
            typeof existing === 'object' &&
            existing !== null &&
            !Array.isArray(existing) &&
            typeof incoming === 'object' &&
            incoming !== null &&
            !Array.isArray(incoming) &&
            typeof (incoming as { default_agent?: unknown }).default_agent === 'string'
          ) {
            mergedEnv.OPENCODE_CONFIG_CONTENT = JSON.stringify({
              ...existing,
              default_agent: (incoming as { default_agent: string }).default_agent
            });
          }
        } catch {
          // Keep the incoming config when the host value is not valid JSON.
        }
      }
      const effectiveIncludeEnv =
        ctx.refusedSessionOptions.env === undefined && Object.keys(mergedEnv).length > 0;

      const sessionOptions: SessionOptions = {
        cwd: options.cwdOverride ?? ctx.workspaceDirectory,
        model: ctx.oarModel,
        ...(ctx.oarEffort === undefined ? {} : { effort: ctx.oarEffort }),
        ...(options.resume === undefined ? {} : { resume: options.resume }),
        ...(includeName ? { name: options.title!.trim() } : {}),
        ...(effectiveAppendSystemPrompt === undefined
          ? {}
          : { appendSystemPrompt: effectiveAppendSystemPrompt }),
        ...(effectiveIncludeEnv ? { env: mergedEnv } : {}),
        ...(allMcpServers.length === 0 ? {} : { mcpServers: allMcpServers }),
        ...(modeConfig.nativePermissions === undefined
          ? {}
          : { nativePermissions: modeConfig.nativePermissions }),
        ...(modeConfig.userConfiguration === undefined
          ? {}
          : { userConfiguration: modeConfig.userConfiguration }),
        ...(modeConfig.launchArgs === undefined ? {} : { launchArgs: modeConfig.launchArgs }),
        ...(modeConfig.disallowedTools === undefined
          ? {}
          : { disallowedTools: modeConfig.disallowedTools })
      };

      const signal = combineAbortSignals(this.#closeController.signal, options.signal);
      const strictMcpFifoRequired =
        (ctx.kind === 'claude' || ctx.kind === 'qoder') &&
        optionsHasMcpCredentials(allMcpServers);
      const builderCodexHome =
        isBuilderReadOnly && ctx.kind === 'codex'
          ? path.join(
              this.#dataRoot,
              'codex-builder-homes',
              createHash('sha256').update(ctx.scopeId).digest('hex').slice(0, 32)
            )
          : undefined;
      const session = await this.#oarAdapter.openSession(
        ctx.kind,
        availableInst,
        sessionOptions,
        {
          signal,
          ...(modeConfig.codexSandboxMode === undefined
            ? {}
            : { codexSandboxMode: modeConfig.codexSandboxMode }),
          ...(isBuilderReadOnly
            ? {
                builderReadOnly: true,
                ...(builderCodexHome === undefined
                  ? {}
                  : {
                      builderCodexHome,
                      builderCopyNativeAuth: ctx.authSource === 'native_current'
                    })
              }
            : {}),
          ...(strictMcpFifoRequired ? { strictMcpFifoRequired: true } : {})
        }
      );

      // R1-08: Verify resumed session identity strictly before exposing/binding handle.
      if (options.resume !== undefined && session.id !== options.resume) {
        await this.#disposeTransientSession(session);
        if (skillServer !== undefined) {
          await skillServer.close().catch(() => undefined);
        }
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The resumed OAR session returned a different session identity.',
          'session_identity_mismatch',
          { runtimeId: ctx.runtimeId, sessionId: options.resume }
        );
      }

      if (this.#closing) {
        await this.#disposeTransientSession(session);
        if (skillServer !== undefined) {
          await skillServer.close().catch(() => undefined);
        }
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The native runtime module is closing.',
          'runtime_closed'
        );
      }

      const handleId = this.#idFactory();
      this.#hadLiveHandleForPreparation.add(ctx.preparationId);

      // R1-15 / R2-11: Record live skill MCP server startup scoped strictly to this handleId.
      if (skillServer !== undefined) {
        const observedAt = this.#now();
        for (const skill of ctx.skills) {
          this.#recordHandleResourceObservation(handleId, skill.name, {
            status: 'available',
            observed: true,
            observedAt
          });
        }
      }

      let disposePromise: Promise<void> | undefined;
      let unsubscribeResourceEvents: (() => void) | undefined;
      const handle: OarLiveSessionHandle = {
        handleId,
        nativeSessionId: session.id,
        runtimeId: ctx.runtimeId,
        scopeId: ctx.scopeId,
        preparationId: ctx.preparationId,
        snapshotHash: ctx.snapshotHash,
        permissionProfile: ctx.permissionProfile,
        permissionMode: ctx.permissionMode,
        kind: ctx.kind,
        directory: options.cwdOverride ?? ctx.workspaceDirectory,
        ...(callerEnvSignature === undefined ? {} : { callerEnvSignature }),
        session,
        ...(skillServer === undefined ? {} : { skillServer }),
        exited: false,
        disposed: false,
        dispose: () => {
          disposePromise ??= (async () => {
            handle.disposed = true;
            unsubscribeResourceEvents?.();
            unsubscribeResourceEvents = undefined;
            this.#observedResourcesByHandle.delete(handle.handleId);
            this.#handlesById.delete(handle.handleId);
            if (this.#liveSessions.get(handle.nativeSessionId) === handle) {
              this.#liveSessions.delete(handle.nativeSessionId);
            }
            const results = await Promise.allSettled([
              session.dispose(),
              skillServer === undefined ? Promise.resolve() : skillServer.close()
            ]);
            const rejected = results.find((item) => item.status === 'rejected');
            if (rejected !== undefined && rejected.status === 'rejected') {
              throw rejected.reason;
            }
          })();
          return disposePromise;
        }
      };

      // R3-05: Replay retained startup records (`afterSeq: -1`) before following live
      // events so `mcp_server_startup(ready)` and `exited` emitted during `openSession`
      // are never skipped by OAR's default end-of-log cursor.
      unsubscribeResourceEvents = session.events(
        (event) => {
          if (event.kind === 'exited') {
            handle.exited = true;
            this.#observedResourcesByHandle.delete(handle.handleId);
            return;
          }
          if (handle.disposed || handle.exited) return;
          if (event.kind === 'mcp_server_startup') {
            const observedAt = this.#now();
            if (event.server === SIDERA_SKILLS_MCP_SERVER_NAME) {
              const status =
                event.status === 'ready'
                  ? 'available'
                  : event.status === 'pending'
                    ? 'degraded'
                    : 'unavailable';
              for (const skill of ctx.skills) {
                this.#recordHandleResourceObservation(handle.handleId, skill.name, {
                  status,
                  observed: event.status === 'ready',
                  observedAt
                });
              }
            } else {
              const status =
                event.status === 'ready'
                  ? 'available'
                  : event.status === 'pending'
                    ? 'degraded'
                    : 'unavailable';
              this.#recordHandleResourceObservation(handle.handleId, event.server, {
                status,
                observed: event.status === 'ready',
                observedAt
              });
            }
          }
        },
        { cursor: { sessionId: session.id, afterSeq: -1 } }
      );

      this.#liveSessions.set(handle.nativeSessionId, handle);
      this.#handlesById.set(handle.handleId, handle);
      return handle;
    } catch (error) {
      if (skillServer !== undefined) {
        await skillServer.close().catch(() => undefined);
      }
      if (error instanceof RuntimeModuleError) throw error;
      const classified = classifyOarError(error);
      // R1-08: If OAR reports SessionNotFoundError for a DIFFERENT sessionId,
      // do not classify as a confirmed missing match for options.resume.
      if (
        classified.kind === 'session_not_found' &&
        options.resume !== undefined &&
        classified.sessionId !== undefined &&
        classified.sessionId !== options.resume
      ) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          classified.message,
          'session_identity_mismatch',
          { runtimeId: ctx.runtimeId, sessionId: options.resume }
        );
      }
      throw new RuntimeModuleError(
        classified.code,
        classified.message,
        classified.reasonCode,
        options.resume === undefined
          ? undefined
          : { runtimeId: ctx.runtimeId, sessionId: options.resume }
      );
    }
  }

  /**
   * Opens a short-lived verification-only session with minimal read-only / plan
   * restrictions (`R1-01`), checks `reopened.id === nativeSessionId`, and
   * immediately disposes it. Used by `moveSessionForAttempt`, `verifyMove`, and
   * `reconcileSession`.
   */
  async #openVerificationSession(
    installation: RuntimeInstallation,
    nativeSessionId: string,
    directory: string,
    isolationContext?: {
      readonly scopeId: string;
      readonly authSource: RuntimeAuthSource;
      readonly permissionProfile: ExecutionPermissionProfile;
    }
  ): Promise<{ readonly matched: boolean; readonly confirmedId: string }> {
    if (this.#oarAdapter.openSession === undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The configured OAR adapter does not support opening sessions.',
        'oar_resume_cwd_unsupported'
      );
    }
    const kind = installation.kind as OarRuntimeKind;
    const available = toAvailableInstallation(installation);
    const caps = await this.#oarAdapter.sessionCapabilities(kind, available);
    const refused =
      this.#oarAdapter.refusedSessionOptions !== undefined
        ? await this.#oarAdapter.refusedSessionOptions(kind, available)
        : (caps.refusedSessionOptions ?? {});
    const resolvedEnv = resolveOarRuntimeEnvironment(kind, this.#envOptions);
    const controlledBaseEnv = buildControlledSessionEnv(resolvedEnv.env);
    const baseEnv =
      isolationContext === undefined
        ? controlledBaseEnv
        : this.#applyAgentHomeIsolation(
            controlledBaseEnv,
            kind,
            isolationContext.scopeId,
            isolationContext.authSource,
            resolvedEnv,
            isolationContext.permissionProfile
          );
    const includeEnv = refused.env === undefined;
    const restricted = verificationOpenRestrictions(kind, baseEnv, includeEnv);

    const reopened = await this.#oarAdapter.openSession(
      kind,
      available,
      {
        cwd: directory,
        resume: nativeSessionId,
        ...(restricted.env === undefined ? {} : { env: restricted.env }),
        ...(restricted.launchArgs === undefined ? {} : { launchArgs: restricted.launchArgs })
      },
      {
        signal: this.#closeController.signal,
        verificationReadOnly: true
      }
    );
    const confirmedId = reopened.id;
    await this.#disposeTransientSession(reopened);
    return { matched: confirmedId === nativeSessionId, confirmedId };
  }

  /**
   * Read-only convergence of a `pending` move reservation (`R1-07`).
   * Never mutates native state; only probes target (then source) with minimal
   * read-only/plan permissions and settles the SQLite reservation accordingly.
   */
  async #reconcilePendingMove(
    row: RuntimeSessionRow,
    pending: RuntimePendingMoveRow
  ): Promise<'confirmed' | 'rejected' | 'unresolved'> {
    const rawInstallation = this.#store.getInstallation(row.runtimeId);
    if (!rawInstallation) return 'unresolved';
    const installation = upgradeTransitionalOarCapabilities(rawInstallation);
    if (installation.capabilities.move?.status !== 'supported') return 'unresolved';
    try {
      assertExecutionSupported(installation);
    } catch {
      return 'unresolved';
    }

    const rowPreparation = this.#store.getPreparation(row.preparationId);
    const verifyIsolation = {
      scopeId: row.scopeId,
      authSource: (row.authSource === 'native_current'
        ? 'native_current'
        : 'workbench_credential') as RuntimeAuthSource,
      permissionProfile: (rowPreparation?.resourceSnapshot?.permissionProfile ??
        'standard') as ExecutionPermissionProfile
    };

    try {
      const targetCheck = await this.#openVerificationSession(
        installation,
        row.nativeSessionId,
        pending.targetDirectory,
        verifyIsolation
      );
      if (targetCheck.matched) {
        const completed = this.#store.completeMove(
          row.nativeSessionId,
          pending.reservationId,
          pending.fromDirectory,
          pending.targetDirectory,
          {
            attemptId: pending.attemptId ?? pending.reservationId,
            reservationId: pending.reservationId,
            fromDirectory: pending.fromDirectory,
            targetDirectory: pending.targetDirectory,
            completedAt: this.#now()
          }
        );
        if (completed) {
          this.#preparations.delete(row.preparationId);
          return 'confirmed';
        }
        return 'unresolved';
      }
      // Target returned a mismatched ID -> verify original directory before clearing.
    } catch (error) {
      const classified = classifyOarError(error);
      if (
        classified.kind !== 'session_not_found' &&
        classified.kind !== 'resume_cwd_unsupported' &&
        classified.kind !== 'unsupported_option'
      ) {
        return 'unresolved';
      }
    }

    // Probe original source directory read-only to confirm move did NOT land at target.
    try {
      const sourceCheck = await this.#openVerificationSession(
        installation,
        row.nativeSessionId,
        pending.fromDirectory,
        verifyIsolation
      );
      if (sourceCheck.matched) {
        const cleared = this.#store.clearPendingMove(row.nativeSessionId, pending.reservationId);
        return cleared ? 'rejected' : 'unresolved';
      }
    } catch {
      return 'unresolved';
    }
    return 'unresolved';
  }

  async createSession(input: CreateSessionInput): Promise<RuntimeNativeSession> {
    return this.#track(async () => {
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
        runtimeId: preparation.runtimeId,
        preparationId: preparation.preparationId,
        workspaceDirectory: preparation.workspaceDirectory
      });
      const ctx = this.#contextForPreparation(preparation);
      const title = input.title?.trim() || `sidera-${preparation.scopeId.slice(0, 8)}`;
      const handle = await this.#openManagedSession(ctx, {
        title,
        ...(input.handoffHistory === undefined ? {} : { handoffHistory: input.handoffHistory }),
        ...(ctx.permissionProfile === 'builder_readonly'
          ? {}
          : {
              ...(input.sessionEnvironment === undefined
                ? {}
                : { sessionEnvironment: input.sessionEnvironment }),
              ...(input.prependPath === undefined ? {} : { prependPath: input.prependPath })
            })
      });
      const createdAt = this.#now();
      const row: RuntimeSessionRow = {
        nativeSessionId: handle.nativeSessionId,
        authSource: preparation.authSource,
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
      try {
        this.#store.addSession(row);
      } catch (error) {
        await this.#disposeTransientSession(handle);
        throw error;
      }
      return sessionFromRow(row);
    });
  }

  /**
   * Module-internal live session opener (exposed ONLY via `INTERNAL_PORTS_SYMBOL`
   * to `RuntimeExecutionService`, never on the public service surface `R1-05`).
   */
  async #openLiveSession(
    nativeSessionId: string,
    preparationId: string,
    openOptions?: {
      readonly signal?: AbortSignal;
      readonly sessionEnvironment?: Readonly<Record<string, string>>;
      readonly prependPath?: readonly string[];
    }
  ): Promise<OarLiveSessionHandle> {
    return this.#track(async () => {
      const row = this.#store.getSession(nativeSessionId);
      if (!row) {
        throw new RuntimeModuleError(
          'runtime_not_found',
          'The owned native Session was not found.',
          'session_not_found'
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
      if (row.runtimeId !== preparation.runtimeId || row.scopeId !== preparation.scopeId) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The preparation does not belong to the owned Session scope.',
          'preparation_scope_mismatch'
        );
      }
      const rawInstallation = this.#store.getInstallation(row.runtimeId);
      if (!rawInstallation) {
        throw new RuntimeModuleError(
          'runtime_not_found',
          'The runtime installation is not registered.',
          'runtime_not_registered'
        );
      }
      const installation = upgradeTransitionalOarCapabilities(rawInstallation);
      assertExecutionSupported(installation);

      const expectedPermissionProfile: ExecutionPermissionProfile =
        preparation.resourceSnapshot?.permissionProfile ?? 'standard';
      const expectedPermissionMode: ExecutionPermissionMode =
        expectedPermissionProfile === 'builder_readonly'
          ? 'full-access'
          : (preparation.resourceSnapshot?.permissionMode ?? 'full-access');
      const expectedCallerEnvSignature =
        expectedPermissionProfile === 'builder_readonly'
          ? undefined
          : computeCallerEnvSignature(openOptions?.sessionEnvironment, openOptions?.prependPath);
      const existing = this.#liveSessions.get(nativeSessionId);
      if (
        existing !== undefined &&
        !existing.disposed &&
        !existing.exited &&
        (existing.preparationId === preparation.preparationId ||
          (expectedPermissionProfile === 'standard' &&
            existing.snapshotHash === preparation.snapshotHash)) &&
        existing.permissionProfile === expectedPermissionProfile &&
        existing.permissionMode === expectedPermissionMode &&
        existing.directory === preparation.workspaceDirectory &&
        existing.callerEnvSignature === expectedCallerEnvSignature
      ) {
        if (existing.preparationId !== preparation.preparationId) {
          existing.preparationId = preparation.preparationId;
          this.#hadLiveHandleForPreparation.add(preparation.preparationId);
        }
        if (
          row.preparationId !== preparation.preparationId ||
          row.snapshotHash !== preparation.snapshotHash ||
          row.directory !== preparation.workspaceDirectory ||
          row.authSource !== preparation.authSource
        ) {
          this.#store.updateSessionBinding(nativeSessionId, {
            preparationId: preparation.preparationId,
            snapshotHash: preparation.snapshotHash,
            directory: preparation.workspaceDirectory,
            model: preparation.model,
            agentId: preparation.agentId,
            ...(preparation.authSource === undefined ? {} : { authSource: preparation.authSource }),
            now: this.#now()
          });
        }
        return existing;
      }
      if (existing !== undefined) {
        await this.#disposeTransientSession(existing);
      }

      const ctx = this.#contextForPreparation(preparation);
      const handle = await this.#openManagedSession(ctx, {
        resume: nativeSessionId,
        ...(openOptions?.signal === undefined ? {} : { signal: openOptions.signal }),
        ...(expectedPermissionProfile === 'builder_readonly'
          ? {}
          : {
              ...(openOptions?.sessionEnvironment === undefined
                ? {}
                : { sessionEnvironment: openOptions.sessionEnvironment }),
              ...(openOptions?.prependPath === undefined
                ? {}
                : { prependPath: openOptions.prependPath })
            })
      });
      if (
        row.preparationId !== preparation.preparationId ||
        row.snapshotHash !== preparation.snapshotHash ||
        row.directory !== preparation.workspaceDirectory ||
        row.authSource !== preparation.authSource
      ) {
        this.#store.updateSessionBinding(nativeSessionId, {
          preparationId: preparation.preparationId,
          snapshotHash: preparation.snapshotHash,
          directory: preparation.workspaceDirectory,
          model: preparation.model,
          agentId: preparation.agentId,
          ...(preparation.authSource === undefined ? {} : { authSource: preparation.authSource }),
          now: this.#now()
        });
      }
      return handle;
    });
  }

  #getExistingLiveSession(nativeSessionId: string): OarLiveSessionHandle | undefined {
    const existing = this.#liveSessions.get(nativeSessionId);
    if (existing === undefined || existing.disposed) return undefined;
    return existing;
  }

  #getLiveSessionByHandleId(handleId: string): OarLiveSessionHandle | undefined {
    const handle = this.#handlesById.get(handleId);
    if (handle === undefined || handle.disposed) return undefined;
    return handle;
  }

  async getSession(reference: string | NativeSessionRef): Promise<RuntimeNativeSession> {
    return this.#track(async () => {
      const row = this.#sessionRow(reference);
      this.#authorizer.authorize('session.get', {
        actor: 'local-owner',
        scopeId: row.scopeId,
        runtimeId: row.runtimeId,
        nativeSessionId: row.nativeSessionId,
        workspaceDirectory: row.directory
      });
      return sessionFromRow(row);
    });
  }

  async reconcileSession(reference: string | NativeSessionRef): Promise<RuntimeNativeSession> {
    return this.#track(async () => {
      const row = this.#sessionRow(reference);
      const pending = this.#store.getPendingMove(row.nativeSessionId);
      const hasPending = pending !== undefined && pending.state === 'pending';
      this.#authorizer.authorize('session.get', {
        actor: 'local-owner',
        scopeId: row.scopeId,
        runtimeId: row.runtimeId,
        nativeSessionId: row.nativeSessionId,
        workspaceDirectory: row.directory,
        ...(hasPending ? { targetDirectory: pending.targetDirectory } : {})
      });
      if (hasPending) {
        // R2-03: Authorize the pending move's target directory explicitly before
        // opening any verification session against it.
        if (pending.targetDirectory !== row.directory) {
          this.#authorizer.authorize('session.get', {
            actor: 'local-owner',
            scopeId: row.scopeId,
            runtimeId: row.runtimeId,
            nativeSessionId: row.nativeSessionId,
            workspaceDirectory: pending.targetDirectory,
            targetDirectory: pending.targetDirectory
          });
        }
        await this.#reconcilePendingMove(row, pending);
        const refreshed = this.#store.getSession(row.nativeSessionId);
        if (refreshed !== undefined) return sessionFromRow(refreshed);
      }
      return sessionFromRow(row);
    });
  }

  async moveSession(
    nativeSessionId: string,
    directory: string,
    attemptId?: string
  ): Promise<RuntimeNativeSession> {
    const submission = await this.moveSessionForAttempt(
      nativeSessionId,
      directory,
      attemptId ?? this.#idFactory()
    );
    if (submission.status === 'confirmed') {
      const row = this.#store.getSession(nativeSessionId);
      if (row) return sessionFromRow(row);
    }
    throw new RuntimeModuleError(
      'runtime_unavailable',
      submission.status === 'confirmed'
        ? 'The moved Session could not be read back.'
        : `Session move could not complete (${submission.reasonCode}).`,
      submission.status === 'confirmed' ? 'session_not_found' : submission.reasonCode
    );
  }

  async moveSessionForAttempt(
    nativeSessionId: string,
    directory: string,
    attemptId: string
  ): Promise<RuntimeSessionMoveSubmission> {
    return this.#track(async () => {
      const row = this.#sessionRow(nativeSessionId);
      const targetDirectory = accessibleWorkspace(directory);
      this.#authorizer.authorize('session.move', {
        actor: 'local-owner',
        scopeId: row.scopeId,
        runtimeId: row.runtimeId,
        nativeSessionId: row.nativeSessionId,
        workspaceDirectory: row.directory,
        targetDirectory
      });

      const rawInstallation = this.#store.getInstallation(row.runtimeId);
      if (!rawInstallation) {
        return { status: 'refused', reasonCode: 'runtime_not_registered' };
      }
      const installation = upgradeTransitionalOarCapabilities(rawInstallation);
      if (installation.capabilities.move?.status !== 'supported') {
        return {
          status: 'refused',
          reasonCode: installation.capabilities.move?.reasonCode ?? 'oar_resume_cwd_unsupported'
        };
      }
      try {
        assertExecutionSupported(installation);
      } catch (error) {
        return {
          status: 'refused',
          reasonCode:
            error instanceof RuntimeModuleError
              ? (error.reasonCode ?? 'execution_unsupported')
              : 'execution_unsupported'
        };
      }
      if (targetDirectory === row.directory) {
        return { status: 'refused', reasonCode: 'move_directory_unchanged' };
      }

      const reservationId = this.#idFactory();
      const now = this.#now();
      const reserved = this.#store.tryReserveMove({
        nativeSessionId,
        runtimeId: row.runtimeId,
        scopeId: row.scopeId,
        reservationId,
        attemptId,
        fromDirectory: row.directory,
        targetDirectory,
        state: 'pending',
        requestedAt: now,
        updatedAt: now
      });
      if (!reserved) {
        const pending = this.#store.getPendingMove(nativeSessionId);
        if (pending?.state === 'pending') {
          return { status: 'refused', reasonCode: 'session_move_in_progress' };
        }
        return { status: 'refused', reasonCode: 'session_busy' };
      }

      const existing = this.#liveSessions.get(nativeSessionId);
      if (existing !== undefined) {
        await this.#disposeTransientSession(existing);
      }

      const preparation = this.#store.getPreparation(row.preparationId);
      try {
        const verified = await this.#openVerificationSession(
          installation,
          nativeSessionId,
          targetDirectory,
          {
            scopeId: row.scopeId,
            authSource:
              row.authSource === 'native_current' ? 'native_current' : 'workbench_credential',
            permissionProfile: preparation?.resourceSnapshot?.permissionProfile ?? 'standard'
          }
        );
        if (!verified.matched) {
          this.#store.clearPendingMove(nativeSessionId, reservationId);
          return { status: 'refused', reasonCode: 'session_identity_mismatch' };
        }
        const completed = this.#store.completeMove(
          nativeSessionId,
          reservationId,
          row.directory,
          targetDirectory,
          {
            attemptId,
            reservationId,
            fromDirectory: row.directory,
            targetDirectory,
            completedAt: this.#now()
          }
        );
        if (!completed) {
          return { status: 'unresolved', reasonCode: 'session_move_state_changed' };
        }
        if (preparation !== undefined) {
          this.#preparations.delete(preparation.preparationId);
        }
        return {
          status: 'confirmed',
          runtimeId: row.runtimeId,
          sessionId: nativeSessionId,
          directory: targetDirectory
        };
      } catch (error) {
        const classified = classifyOarError(error);
        if (
          classified.kind === 'resume_cwd_unsupported' ||
          classified.kind === 'unsupported_option'
        ) {
          this.#store.clearPendingMove(nativeSessionId, reservationId);
          return { status: 'refused', reasonCode: 'oar_resume_cwd_unsupported' };
        }
        if (classified.kind === 'session_not_found') {
          this.#store.clearPendingMove(nativeSessionId, reservationId);
          return { status: 'refused', reasonCode: 'session_reconcile_not_found' };
        }
        return { status: 'unresolved', reasonCode: 'session_move_unresolved' };
      }
    });
  }

  async verifyMove(
    request: RuntimeSessionMoveVerificationRequest
  ): Promise<RuntimeSessionMoveVerification> {
    return this.#track(async () => {
      const row = this.#sessionRow(request.reference);
      this.#authorizer.authorize('session.get', {
        actor: 'local-owner',
        scopeId: row.scopeId,
        runtimeId: row.runtimeId,
        nativeSessionId: row.nativeSessionId,
        workspaceDirectory: row.directory,
        targetDirectory: request.targetDirectory
      });
      if (
        request.fromDirectory === request.targetDirectory ||
        request.attemptId.trim() === ''
      ) {
        return { status: 'rejected', reasonCode: 'session_move_invalid' };
      }
      const receipt = this.#store.getMoveReceipt(row.nativeSessionId);
      if (
        receipt !== undefined &&
        receipt.attemptId === request.attemptId &&
        receipt.fromDirectory === request.fromDirectory &&
        receipt.targetDirectory === request.targetDirectory &&
        row.directory === request.targetDirectory
      ) {
        return {
          status: 'confirmed',
          runtimeId: row.runtimeId,
          sessionId: row.nativeSessionId,
          directory: row.directory
        };
      }
      const pending = this.#store.getPendingMove(row.nativeSessionId);
      if (
        pending !== undefined &&
        pending.state === 'pending' &&
        pending.attemptId === request.attemptId &&
        pending.fromDirectory === request.fromDirectory &&
        pending.targetDirectory === request.targetDirectory
      ) {
        // R2-03: Authorize pending target workspace before opening target verification session.
        if (pending.targetDirectory !== row.directory) {
          this.#authorizer.authorize('session.get', {
            actor: 'local-owner',
            scopeId: row.scopeId,
            runtimeId: row.runtimeId,
            nativeSessionId: row.nativeSessionId,
            workspaceDirectory: pending.targetDirectory,
            targetDirectory: pending.targetDirectory
          });
        }
        const outcome = await this.#reconcilePendingMove(row, pending);
        if (outcome === 'confirmed') {
          const updated = this.#store.getSession(row.nativeSessionId);
          return {
            status: 'confirmed',
            runtimeId: row.runtimeId,
            sessionId: row.nativeSessionId,
            directory: updated?.directory ?? pending.targetDirectory
          };
        }
        if (outcome === 'rejected') {
          return { status: 'rejected', reasonCode: 'session_move_not_confirmed' };
        }
        return { status: 'unresolved', reasonCode: 'session_move_pending' };
      }
      return { status: 'rejected', reasonCode: 'session_move_not_confirmed' };
    });
  }

  async getPermissions(
    reference: string | NativeSessionRef
  ): Promise<RuntimeSessionPermissionPolicy> {
    return this.#track(async () => {
      const row = this.#sessionRow(reference);
      this.#authorizer.authorize('session.permissions.get', {
        actor: 'local-owner',
        scopeId: row.scopeId,
        runtimeId: row.runtimeId,
        nativeSessionId: row.nativeSessionId,
        workspaceDirectory: row.directory
      });
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Interactive permission approvals are not supported under non-interactive OAR execution.',
        'oar_noninteractive_permissions'
      );
    });
  }

  async updatePermissions(
    reference: string | NativeSessionRef,
    request: RuntimeSessionPermissionUpdate
  ): Promise<RuntimeSessionPermissionReceipt> {
    return this.#track(async () => {
      assertUuid(request.operationId, 'operationId');
      const row = this.#sessionRow(reference);
      this.#authorizer.authorize('session.permissions.update', {
        actor: 'local-owner',
        scopeId: row.scopeId,
        runtimeId: row.runtimeId,
        nativeSessionId: row.nativeSessionId,
        workspaceDirectory: row.directory,
        operationId: request.operationId,
        expectedRevision: request.expectedRevision,
        permissionRules: request.rules
      });
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Interactive permission approvals are not supported under non-interactive OAR execution.',
        'oar_noninteractive_permissions'
      );
    });
  }

  async getPreparationResources(preparationId: string): Promise<RuntimePreparationResources> {
    return this.#track(async () => {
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
        workspaceDirectory: preparation.workspaceDirectory,
        ...(snapshot === undefined || snapshot.resources.length === 0
          ? {}
          : {
              resourceRefs: snapshot.resources.map((item) => ({
                resourceId: item.resourceId,
                revision: item.revision,
                digest: item.sourceDigest,
                kind: item.kind
              }))
            })
      });
      // R2-11: Separate inspection time (`inspectedAt`) from real runtime
      // observation time (`observedAt`), and scope live observations strictly to
      // a currently alive handle for this preparation.
      const inspectedAt = this.#now();
      const liveHandle = [...this.#handlesById.values()].find(
        (handle) =>
          handle.preparationId === preparation.preparationId && !handle.disposed && !handle.exited
      );

      if (liveHandle !== undefined) {
        if (snapshot === undefined || snapshot.resources.length === 0) {
          return {
            preparationId: preparation.preparationId,
            runtimeId: preparation.runtimeId,
            scopeId: preparation.scopeId,
            snapshotHash: preparation.snapshotHash,
            status: 'ready',
            verified: true,
            inspectedAt,
            resources: []
          };
        }
        const observedMap = this.#observedResourcesByHandle.get(liveHandle.handleId);
        let latestObservedAt: string | undefined;
        let allEnabledObservedAvailable = true;
        const resources: RuntimePreparationResource[] = snapshot.resources.map((item) => {
          const disabled = item.kind === 'mcp' && item.enabled === false;
          const runtimeObs = disabled ? undefined : observedMap?.get(item.nativeName);
          if (runtimeObs?.observedAt !== undefined) {
            if (latestObservedAt === undefined || runtimeObs.observedAt > latestObservedAt) {
              latestObservedAt = runtimeObs.observedAt;
            }
          }
          if (!disabled && !(runtimeObs?.observed === true && runtimeObs.status === 'available')) {
            allEnabledObservedAvailable = false;
          }
          return {
            resourceId: item.resourceId,
            revision: item.revision,
            kind: item.kind,
            name: item.name,
            nativeName: item.nativeName,
            sourceDigest: item.sourceDigest,
            ...(item.deliveryDigest === undefined ? {} : { deliveryDigest: item.deliveryDigest }),
            ...(item.transport === undefined ? {} : { transport: item.transport }),
            ...(item.enabled === undefined ? {} : { enabled: item.enabled }),
            status: disabled ? 'not_reported' : (runtimeObs?.status ?? 'not_reported'),
            observed: disabled ? false : (runtimeObs?.observed ?? false),
            verified: true,
            ...(runtimeObs?.observedAt === undefined ? {} : { observedAt: runtimeObs.observedAt })
          };
        });
        return {
          preparationId: preparation.preparationId,
          runtimeId: preparation.runtimeId,
          scopeId: preparation.scopeId,
          snapshotHash: preparation.snapshotHash,
          status: allEnabledObservedAvailable ? 'ready' : 'unverified',
          verified: true,
          inspectedAt,
          ...(latestObservedAt === undefined ? {} : { observedAt: latestObservedAt }),
          resources
        };
      }

      const neverOpenedYet =
        !this.#hadLiveHandleForPreparation.has(preparation.preparationId) &&
        this.#preparations.has(preparation.preparationId);

      if (neverOpenedYet) {
        const resources: RuntimePreparationResource[] = (snapshot?.resources ?? []).map((item) => ({
          resourceId: item.resourceId,
          revision: item.revision,
          kind: item.kind,
          name: item.name,
          nativeName: item.nativeName,
          sourceDigest: item.sourceDigest,
          ...(item.deliveryDigest === undefined ? {} : { deliveryDigest: item.deliveryDigest }),
          ...(item.transport === undefined ? {} : { transport: item.transport }),
          ...(item.enabled === undefined ? {} : { enabled: item.enabled }),
          status: 'not_reported',
          observed: false,
          verified: true
        }));
        return {
          preparationId: preparation.preparationId,
          runtimeId: preparation.runtimeId,
          scopeId: preparation.scopeId,
          snapshotHash: preparation.snapshotHash,
          status: 'unverified',
          verified: true,
          inspectedAt,
          resources
        };
      }

      // Handle exited/disposed or stale cross-process preparation with no live handle.
      const unavailableResources: RuntimePreparationResource[] = (snapshot?.resources ?? []).map(
        (item) => ({
          resourceId: item.resourceId,
          revision: item.revision,
          kind: item.kind,
          name: item.name,
          nativeName: item.nativeName,
          sourceDigest: item.sourceDigest,
          ...(item.deliveryDigest === undefined ? {} : { deliveryDigest: item.deliveryDigest }),
          ...(item.transport === undefined ? {} : { transport: item.transport }),
          ...(item.enabled === undefined ? {} : { enabled: item.enabled }),
          status: 'unavailable',
          observed: false,
          verified: false,
          reasonCode: 'preparation_process_unavailable'
        })
      );
      return {
        preparationId: preparation.preparationId,
        runtimeId: preparation.runtimeId,
        scopeId: preparation.scopeId,
        snapshotHash: preparation.snapshotHash,
        status: 'unavailable',
        verified: false,
        inspectedAt,
        resources: unavailableResources
      };
    });
  }

  /**
   * R3-04: Tracks disposal of transient/verification/replaced sessions so failures
   * are never silently swallowed and shutdown waits within `#terminationTimeoutMs`
   * before reporting `runtime_release_incomplete`.
   */
  #disposeTransientSession(disposable: { dispose(): Promise<void> }): Promise<void> {
    const work = Promise.resolve()
      .then(() => disposable.dispose())
      .catch((error) => {
        this.#sessionDisposalError ??= error;
      })
      .finally(() => {
        this.#pendingSessionDisposals.delete(work);
      });
    this.#pendingSessionDisposals.add(work);
    return work;
  }

  dispose(): Promise<void> {
    this.#disposePromise ??= this.#dispose();
    return this.#disposePromise;
  }

  async #dispose(): Promise<void> {
    this.#closing = true;
    this.#closeController.abort();
    const deadline = Date.now() + this.#terminationTimeoutMs;
    const remainingBudgetMs = (): number => Math.max(10, deadline - Date.now());

    let timedOut = false;
    const boundedWait = async <T>(work: Promise<T>): Promise<T | undefined> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          work,
          new Promise<undefined>((resolve) => {
            timer = setTimeout(() => {
              timedOut = true;
              resolve(undefined);
            }, remainingBudgetMs());
            timer.unref?.();
          })
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };

    const inFlightWait = Promise.allSettled([...this.#inFlight].map((item) => item.promise));
    await boundedWait(inFlightWait);

    const handles = [...this.#handlesById.values()];
    this.#liveSessions.clear();
    this.#handlesById.clear();
    this.#preparations.clear();
    this.#observedResourcesByHandle.clear();

    const results = await boundedWait(Promise.allSettled(handles.map((handle) => handle.dispose())));
    const failures =
      results === undefined ? [] : results.filter((item) => item.status === 'rejected');

    if (this.#pendingSessionDisposals.size > 0) {
      await boundedWait(Promise.allSettled([...this.#pendingSessionDisposals]));
    }

    // R2-09 / R3-04: Wait for adapter-level pending opens and late disposals strictly
    // inside `boundedWait` so a hanging injected `oarAdapter.dispose()` cannot stall close().
    let adapterReleaseError: unknown;
    if (this.#oarAdapter.dispose !== undefined) {
      const adapterDisposeWork = Promise.resolve()
        .then(() => this.#oarAdapter.dispose!(remainingBudgetMs()))
        .catch((error) => {
          adapterReleaseError = error;
        });
      await boundedWait(adapterDisposeWork);
    }

    if (
      timedOut ||
      failures.length > 0 ||
      this.#sessionDisposalError !== undefined ||
      adapterReleaseError !== undefined
    ) {
      if (adapterReleaseError instanceof RuntimeModuleError) throw adapterReleaseError;
      throw new RuntimeModuleError(
        'runtime_unavailable',
        timedOut
          ? 'Timed out while releasing live OAR session resources.'
          : failures.length > 0
            ? `Failed to release ${failures.length} live OAR session(s).`
            : this.#sessionDisposalError !== undefined
              ? 'A transient or verification OAR session failed to release cleanly.'
              : 'Adapter did not complete native resource release during shutdown.',
        'runtime_release_incomplete'
      );
    }
  }

  #sessionRow(reference: string | NativeSessionRef): RuntimeSessionRow {
    const nativeSessionId = typeof reference === 'string' ? reference : reference.sessionId;
    if (typeof nativeSessionId !== 'string' || nativeSessionId.trim() === '') {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The owned native Session was not found.',
        'session_not_found'
      );
    }
    const row = this.#store.getSession(nativeSessionId);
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

  #authorizeOwnedCompaction(request: RuntimeCompactionRequest): {
    readonly row: RuntimeSessionRow;
    readonly workspaceDirectory: string;
  } {
    this.#assertOpen();
    assertUuid(request.runtimeId, 'runtimeId');
    assertUuid(request.operationId, 'operationId');
    assertUuid(request.nativeSessionRef.runtimeId, 'nativeSessionRef.runtimeId');
    if (request.nativeSessionRef.runtimeId !== request.runtimeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session reference belongs to a different runtime installation.',
        'session_runtime_mismatch'
      );
    }
    if (
      typeof request.nativeSessionRef.sessionId !== 'string' ||
      request.nativeSessionRef.sessionId.trim() === ''
    ) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The owned native Session was not found.',
        'session_not_found'
      );
    }
    const row = this.#sessionRow(request.nativeSessionRef);
    if (request.settings.scopeId === undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Resolved execution settings must include a UUID scopeId.',
        'missing_scope'
      );
    }
    if (request.settings.scopeId !== row.scopeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The compaction scope does not match the native Session scope.',
        'session_scope_mismatch'
      );
    }
    const workspaceDirectory = accessibleWorkspace(request.workspaceDirectory);
    if (workspaceDirectory !== row.directory) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The workspace directory does not match the native Session directory.',
        'session_directory_mismatch'
      );
    }

    this.#authorizer.authorize('execution.compact', {
      actor: 'local-owner',
      scopeId: row.scopeId,
      runtimeId: row.runtimeId,
      nativeSessionId: row.nativeSessionId,
      operationId: request.operationId,
      workspaceDirectory: row.directory
    });

    const persistedPrep = this.#store.getPreparation(row.preparationId);
    const existingLive = this.#getExistingLiveSession(row.nativeSessionId);
    if (
      request.settings.permissionProfile === 'builder_readonly' ||
      persistedPrep?.resourceSnapshot?.permissionProfile === 'builder_readonly' ||
      existingLive?.permissionProfile === 'builder_readonly'
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Read-only builder sessions cannot be compacted.',
        'builder_readonly_compaction_disallowed'
      );
    }
    return { row, workspaceDirectory };
  }

  #matchesPreparationIdentityForCompaction(
    handle: OarLiveSessionHandle,
    row: RuntimeSessionRow,
    workspaceDirectory: string,
    expectedPermissionMode: ExecutionPermissionMode,
    settings: RuntimeCompactionRequest['settings']
  ): boolean {
    if (handle.disposed || handle.exited) return false;
    if (
      handle.runtimeId !== row.runtimeId ||
      handle.scopeId !== row.scopeId ||
      handle.directory !== workspaceDirectory ||
      handle.permissionProfile !== 'standard' ||
      handle.permissionMode !== expectedPermissionMode
    ) {
      return false;
    }
    const prep = this.#store.getPreparation(handle.preparationId);
    if (
      prep === undefined ||
      prep.runtimeId !== row.runtimeId ||
      prep.scopeId !== row.scopeId ||
      prep.workspaceDirectory !== workspaceDirectory
    ) {
      return false;
    }
    const snapshotProfile = prep.resourceSnapshot?.permissionProfile ?? 'standard';
    const snapshotMode =
      snapshotProfile === 'builder_readonly'
        ? 'full-access'
        : (prep.resourceSnapshot?.permissionMode ?? 'full-access');
    if (snapshotProfile !== 'standard' || snapshotMode !== expectedPermissionMode) {
      return false;
    }
    const expectedAuthSource: RuntimeAuthSource =
      settings.authSource === 'native_current' ? 'native_current' : 'workbench_credential';
    if ((prep.authSource ?? 'workbench_credential') !== expectedAuthSource) {
      return false;
    }
    const credentialIds = settings.credentialIds ?? [];
    if (expectedAuthSource === 'native_current') {
      if (credentialIds.length > 0 || prep.resourceSnapshot?.modelCredential !== undefined) {
        return false;
      }
    } else if (
      credentialIds.length !== 1 ||
      prep.resourceSnapshot?.modelCredential?.credentialId !== credentialIds[0]
    ) {
      return false;
    }
    if (settings.model !== undefined) {
      const expectedVariant = settings.thinking?.variant ?? settings.model.variant;
      if (
        prep.model.providerId !== settings.model.providerId ||
        prep.model.modelId !== settings.model.modelId ||
        prep.model.variant !== expectedVariant
      ) {
        return false;
      }
    }
    const expectedInstructions = settings.instructions ?? [];
    const prepInstructions = prep.resourceSnapshot?.instructions ?? [];
    if (
      expectedInstructions.length !== prepInstructions.length ||
      expectedInstructions.some((line, idx) => line !== prepInstructions[idx])
    ) {
      return false;
    }
    const prepResources = prep.resourceSnapshot?.resources ?? [];
    const prepSkills = prepResources.filter((r) => r.kind === 'skill');
    const prepMcps = prepResources.filter((r) => r.kind === 'mcp');
    if (prepSkills.length !== settings.skills.length || prepMcps.length !== settings.mcp.length) {
      return false;
    }
    if (
      settings.skills.some(
        (pin, idx) =>
          prepSkills[idx]?.resourceId !== pin.resourceId ||
          prepSkills[idx]?.revision !== pin.revision ||
          prepSkills[idx]?.name !== pin.name
      )
    ) {
      return false;
    }
    if (
      settings.mcp.some(
        (pin, idx) =>
          prepMcps[idx]?.resourceId !== pin.resourceId ||
          prepMcps[idx]?.revision !== pin.revision ||
          prepMcps[idx]?.name !== pin.name
      )
    ) {
      return false;
    }
    return true;
  }

  async #executeCompaction(request: RuntimeCompactionRequest): Promise<RuntimeCompactionReceipt> {
    this.#assertOpen();
    const row = this.#sessionRow(request.nativeSessionRef);
    const workspaceDirectory = accessibleWorkspace(request.workspaceDirectory);
    if (row.runtimeId !== request.runtimeId || row.scopeId !== request.settings.scopeId || row.directory !== workspaceDirectory) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Compaction request does not match persisted native Session ownership.',
        row.runtimeId !== request.runtimeId
          ? 'session_runtime_mismatch'
          : row.scopeId !== request.settings.scopeId
            ? 'session_scope_mismatch'
            : 'session_directory_mismatch'
      );
    }

    const rawProfile = request.settings.permissionProfile;
    if (rawProfile !== undefined && rawProfile !== 'standard' && rawProfile !== 'builder_readonly') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Invalid execution permission profile '${String(rawProfile)}'.`,
        'invalid_request'
      );
    }
    if (rawProfile === 'builder_readonly') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Read-only builder sessions cannot be compacted.',
        'builder_readonly_compaction_disallowed'
      );
    }

    const rawInstallation = this.#store.getInstallation(row.runtimeId);
    if (!rawInstallation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        `Runtime installation '${row.runtimeId}' is not registered.`,
        'runtime_not_registered'
      );
    }
    const installation = upgradeTransitionalOarCapabilities(rawInstallation);
    assertExecutionSupported(installation);
    const kind = installation.kind;
    if (!isOarRuntimeKind(kind)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime kind '${installation.kind}' is not supported for manual compaction.`,
        'compaction_unsupported'
      );
    }

    const availableInst = toAvailableInstallation(installation);
    const sessionCaps = await this.#oarAdapter.sessionCapabilities(kind, availableInst);
    if (manualCompactionForOar(sessionCaps).status !== 'supported') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime '${kind}' does not support manual context compaction.`,
        'compaction_unsupported'
      );
    }

    const expectedPermissionMode: ExecutionPermissionMode =
      request.settings.permissionMode === undefined
        ? 'full-access'
        : isExecutionPermissionMode(request.settings.permissionMode)
          ? request.settings.permissionMode
          : (() => {
              throw new RuntimeModuleError(
                'runtime_unavailable',
                `Permission mode '${String(request.settings.permissionMode)}' is not supported.`,
                'permission_mode_unsupported'
              );
            })();
    const refused: RefusedSessionOptions =
      this.#oarAdapter.refusedSessionOptions !== undefined
        ? await this.#oarAdapter.refusedSessionOptions(kind, availableInst)
        : (sessionCaps.refusedSessionOptions ?? {});
    const supportedModesCap = permissionModesForOar(kind, {
      ...sessionCaps,
      refusedSessionOptions: refused
    });
    const supportedModes = Array.isArray(supportedModesCap.constraints.supportedModes)
      ? (supportedModesCap.constraints.supportedModes as readonly string[])
      : ['full-access'];
    if (!supportedModes.includes(expectedPermissionMode)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime '${kind}' does not support permission mode '${expectedPermissionMode}'.`,
        'permission_mode_unsupported'
      );
    }

    let handle = this.#getExistingLiveSession(row.nativeSessionId);
    const reusableExisting =
      handle !== undefined &&
      this.#matchesPreparationIdentityForCompaction(
        handle,
        row,
        workspaceDirectory,
        expectedPermissionMode,
        request.settings
      );

    if (!reusableExisting) {
      const preparation = await this.prepare({
        runtimeId: row.runtimeId,
        scopeId: row.scopeId,
        workspaceDirectory,
        settings: {
          ...request.settings,
          scopeId: row.scopeId
        }
      });
      handle = await this.#openLiveSession(row.nativeSessionId, preparation.preparationId, {
        signal: this.#closeController.signal
      });
    }

    const session = handle!.session;
    if (typeof session.compact !== 'function') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime '${kind}' session does not support manual context compaction.`,
        'compaction_unsupported'
      );
    }

    const outcome = await session.compact({ signal: this.#closeController.signal });
    const nativeSessionRef: NativeSessionRef = {
      runtimeId: row.runtimeId,
      sessionId: handle!.nativeSessionId
    };
    if (outcome.kind === 'completed') {
      const usage = readSessionContextUsage(session);
      return {
        contractVersion: SIDERA_CONTRACT_VERSION,
        operationId: request.operationId,
        status: 'completed',
        nativeSessionRef,
        ...(usage === undefined ? {} : { contextUsage: usage })
      };
    }
    if (outcome.kind === 'unconfirmed') {
      return {
        contractVersion: SIDERA_CONTRACT_VERSION,
        operationId: request.operationId,
        status: 'unconfirmed',
        reasonCode: outcome.code === 'timeout' ? 'compaction_timeout' : 'compaction_unconfirmed',
        message: outcome.reason,
        nativeSessionRef
      };
    }
    if (outcome.kind === 'aborted') {
      return {
        contractVersion: SIDERA_CONTRACT_VERSION,
        operationId: request.operationId,
        status: 'unconfirmed',
        reasonCode: 'compaction_aborted',
        message: 'Manual context compaction was aborted.',
        nativeSessionRef
      };
    }
    if (outcome.kind === 'rejected') {
      if (outcome.code === 'unsupported') {
        throw new RuntimeModuleError('runtime_unavailable', outcome.reason, 'compaction_unsupported');
      }
      if (outcome.code === 'busy') {
        throw new RuntimeModuleError('runtime_unavailable', outcome.reason, 'session_busy');
      }
      throw new RuntimeModuleError('runtime_unavailable', outcome.reason, 'compaction_rejected');
    }
    throw new RuntimeModuleError('runtime_unavailable', outcome.reason, 'compaction_failed');
  }
}

/**
 * Module-internal assembly helper returning both the public
 * `RuntimeNativeSessionService` and the unexported `OarExecutionPortProvider`
 * bridge (`R1-05`). Never re-exported from `@sidera/runtime`.
 */
export function createOarNativeSessionBundle(options: OarNativeSessionServiceOptions): {
  readonly nativeSessions: OarNativeSessionService;
  readonly ports: OarExecutionPortProvider;
} {
  const nativeSessions = new OarNativeSessionService(options);
  return {
    nativeSessions,
    ports: nativeSessions[INTERNAL_PORTS_SYMBOL]
  };
}

import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';

import type {
  AccountUsageSnapshot,
  AuthStatus,
  ExecutableInstallation,
  ModelEntry,
  ProviderAuthStatus
} from '@botiverse/oar';

import type {
  RuntimeAccountUsageSummary,
  RuntimeAccountUsageWindow,
  RuntimeAuthorizer,
  RuntimeNativeAuthState,
  RuntimeNativeLoginPlan,
  RuntimeNativeModel,
  RuntimeNativeStatus,
  RuntimeNativeStatusRequest,
  RuntimeNativeStatusService,
  RuntimeNativeStoreState
} from '../contracts.js';
import { RuntimeModuleError } from '../errors.js';
import { authorizeNativeLogin } from '../login-authorization.js';
import type { RuntimeStore } from '../store.js';
import {
  DefaultOarRuntimeAdapter,
  createDefaultOarRuntimeAdapter,
  normalizeModelInputModalities,
  type OarListModelsResult,
  type OarRuntimeAdapter
} from './adapter.js';
import {
  buildOarLoginGuidance,
  evaluateOarVersionFloor,
  getOarRuntimeCatalogEntry,
  isOarRuntimeKind,
  stripLeadingV,
  type OarRuntimeCatalogEntry,
  type OarRuntimeKind
} from './catalog.js';
import {
  resolveOarRuntimeEnvironment,
  type OarRuntimeEnvironmentOptions,
  type ResolvedOarRuntimeEnvironment
} from './environment.js';
import { verifyNoSymlinkPathChain } from './native-usage-sqlite-worker.js';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULT_STATUS_TIMEOUT_MS = 15_000;
const DEFAULT_ANTIGRAVITY_STATUS_TIMEOUT_MS = 30_000;
const DEFAULT_STATUS_CACHE_TTL_MS = 300_000;
const MAX_OPENCODE_CONFIG_BYTES = 256 * 1024;
const NATIVE_STATUS_CACHE_VERSION = 1;
const NATIVE_STATUS_CACHE_FILENAME = 'native-status-cache.json';
const MAX_NATIVE_STATUS_CACHE_BYTES = 4 * 1024 * 1024;

export interface OarNativeStatusServiceOptions extends OarRuntimeEnvironmentOptions {
  readonly store: RuntimeStore;
  readonly dataRoot: string;
  readonly authorizer?: RuntimeAuthorizer;
  readonly oarAdapter?: OarRuntimeAdapter;
  readonly timeoutMs?: number;
  readonly cacheTtlMs?: number;
  /**
   * Whether to persist healthy `present` snapshots under `<dataRoot>/native-status-cache.json`.
   * Defaults to `true` for the canonical `DefaultOarRuntimeAdapter` and `false` for
   * caller-injected custom adapters (whose backend identity is not part of the fingerprint).
   */
  readonly persistCache?: boolean;
  readonly now?: () => string;
}

interface AuthStatusSummary {
  readonly kind: AuthStatus['kind'];
  readonly code?: string;
  readonly configuredCount?: number;
}

interface ProviderAuthSummary {
  readonly providerId: string;
  readonly configured: boolean;
}

interface ListModelsSummary {
  readonly kind: OarListModelsResult['kind'];
  readonly code?: string;
}

interface AccountUsageKindSummary {
  readonly kind: AccountUsageSnapshot['kind'];
  readonly reason?: string;
}

interface CachedStatusSnapshot {
  readonly runtimeId: string;
  readonly kind: OarRuntimeKind;
  readonly catalog: OarRuntimeCatalogEntry;
  readonly executablePath: string;
  readonly executableVersion: string;
  readonly checkedAt: string;
  readonly cachedAtMs: number;
  readonly fingerprintHash: string;
  readonly generation: number;
  readonly envPrefix?: Readonly<Record<string, string>>;
  readonly nativeStore: RuntimeNativeStoreState;
  readonly models: readonly RuntimeNativeModel[];
  readonly authStatus?: AuthStatusSummary;
  readonly providers?: readonly ProviderAuthSummary[];
  readonly providersFailed: boolean;
  readonly listModels?: ListModelsSummary;
  readonly rawAccountUsage?: AccountUsageKindSummary;
  readonly accountUsage?: RuntimeAccountUsageSummary;
}

interface PersistedStatusSnapshot {
  readonly runtimeId: string;
  readonly kind: OarRuntimeKind;
  readonly executablePath: string;
  readonly executableVersion: string;
  readonly checkedAt: string;
  readonly cachedAtMs: number;
  readonly fingerprintHash: string;
  readonly envPrefix?: Readonly<Record<string, string>>;
  readonly nativeStore: RuntimeNativeStoreState;
  readonly models: readonly RuntimeNativeModel[];
  readonly authStatus?: AuthStatusSummary;
  readonly providers?: readonly ProviderAuthSummary[];
  readonly listModels?: ListModelsSummary;
  readonly rawAccountUsage?: AccountUsageKindSummary;
  readonly accountUsage?: RuntimeAccountUsageSummary;
}

function summarizeAuthStatus(status: AuthStatus | undefined): AuthStatusSummary | undefined {
  if (status === undefined) return undefined;
  if (status.kind === 'unknown') {
    return {
      kind: 'unknown',
      ...(status.code === undefined ? {} : { code: status.code }),
      ...(status.configured !== undefined && status.configured.length > 0
        ? { configuredCount: status.configured.length }
        : {})
    };
  }
  return { kind: status.kind };
}

function summarizeProviders(
  providers: readonly ProviderAuthStatus[] | undefined
): readonly ProviderAuthSummary[] | undefined {
  if (providers === undefined) return undefined;
  return providers.map((entry) => ({
    providerId: entry.providerId,
    configured: entry.configured
  }));
}

function summarizeListModels(
  result: OarListModelsResult | undefined
): ListModelsSummary | undefined {
  if (result === undefined) return undefined;
  if (result.kind === 'unsupported') {
    return {
      kind: 'unsupported',
      ...(result.code === undefined ? {} : { code: result.code })
    };
  }
  return { kind: result.kind };
}

function summarizeRawAccountUsage(
  usage: AccountUsageSnapshot | undefined
): AccountUsageKindSummary | undefined {
  if (usage === undefined) return undefined;
  if (usage.kind === 'reauth_required') {
    return {
      kind: 'reauth_required',
      ...(usage.reason === undefined ? {} : { reason: usage.reason })
    };
  }
  return { kind: usage.kind };
}

interface EarlyReturnStatusData {
  readonly runtimeId: string;
  readonly kind: OarRuntimeKind;
  readonly executablePath: string;
  readonly executableVersion: string;
  readonly checkedAt: string;
  readonly envPrefix?: Readonly<Record<string, string>>;
  readonly nativeStore: RuntimeNativeStoreState;
  readonly includeLogin: boolean;
  readonly brand: RuntimeNativeStatus['brand'];
}

type ProbeOutcome =
  | { readonly kind: 'snapshot'; readonly snapshot: CachedStatusSnapshot }
  | { readonly kind: 'early_return'; readonly earlyResult: EarlyReturnStatusData };

function parseIsoTimestampMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function sortedEnvPairs(
  env: Readonly<Record<string, string | null>> | undefined
): readonly [string, string | null][] | null {
  if (env === undefined) return null;
  return Object.entries(env).sort(([left], [right]) => left.localeCompare(right));
}

function buildStatusFingerprint(
  installation: {
    readonly executablePath: string;
    readonly version: string;
    readonly kind: string;
    readonly capabilities: { readonly metadata?: { readonly reasonCode?: string } };
  },
  envInfo: ResolvedOarRuntimeEnvironment
): string {
  return JSON.stringify({
    executablePath: installation.executablePath,
    version: installation.version,
    kind: installation.kind,
    metadataReason: installation.capabilities.metadata?.reasonCode ?? null,
    storeDirectory: envInfo.storeDirectory ?? null,
    claudeEnvAuthPresent: envInfo.claudeEnvAuthPresent ?? false,
    opencodeDbUnsupported: envInfo.opencodeDbUnsupported ?? false,
    env: sortedEnvPairs(envInfo.env),
    accountUsageEnv: sortedEnvPairs(envInfo.accountUsageEnv)
  });
}

function hashStatusFingerprint(rawFingerprint: string): string {
  return createHash('sha256').update(rawFingerprint).digest('hex');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidPersistedEnvPrefix(value: unknown): value is Readonly<Record<string, string>> {
  if (!isPlainRecord(value)) return false;
  return Object.values(value).every((entry) => typeof entry === 'string');
}

function toPersistedSnapshot(snapshot: CachedStatusSnapshot): PersistedStatusSnapshot {
  return {
    runtimeId: snapshot.runtimeId,
    kind: snapshot.kind,
    executablePath: snapshot.executablePath,
    executableVersion: snapshot.executableVersion,
    checkedAt: snapshot.checkedAt,
    cachedAtMs: snapshot.cachedAtMs,
    fingerprintHash: snapshot.fingerprintHash,
    ...(snapshot.envPrefix === undefined ? {} : { envPrefix: snapshot.envPrefix }),
    nativeStore: snapshot.nativeStore,
    models: snapshot.models,
    ...(snapshot.authStatus === undefined ? {} : { authStatus: snapshot.authStatus }),
    ...(snapshot.providers === undefined ? {} : { providers: snapshot.providers }),
    ...(snapshot.listModels === undefined ? {} : { listModels: snapshot.listModels }),
    ...(snapshot.rawAccountUsage === undefined ? {} : { rawAccountUsage: snapshot.rawAccountUsage }),
    ...(snapshot.accountUsage === undefined ? {} : { accountUsage: snapshot.accountUsage })
  };
}

function parsePersistedSnapshot(value: unknown, generation: number): CachedStatusSnapshot | undefined {
  if (!isPlainRecord(value)) return undefined;
  if (
    typeof value.runtimeId !== 'string' ||
    typeof value.kind !== 'string' ||
    !isOarRuntimeKind(value.kind) ||
    typeof value.executablePath !== 'string' ||
    typeof value.executableVersion !== 'string' ||
    typeof value.checkedAt !== 'string' ||
    typeof value.cachedAtMs !== 'number' ||
    !Number.isFinite(value.cachedAtMs) ||
    typeof value.fingerprintHash !== 'string' ||
    !isPlainRecord(value.nativeStore) ||
    typeof value.nativeStore.status !== 'string' ||
    !Array.isArray(value.models)
  ) {
    return undefined;
  }
  const catalog = getOarRuntimeCatalogEntry(value.kind);
  if (catalog === undefined) return undefined;
  if (value.envPrefix !== undefined && !isValidPersistedEnvPrefix(value.envPrefix)) {
    return undefined;
  }
  let authStatus: AuthStatusSummary | undefined;
  if (value.authStatus !== undefined) {
    if (!isPlainRecord(value.authStatus) || typeof value.authStatus.kind !== 'string') return undefined;
    if (
      value.authStatus.kind !== 'logged_in' &&
      value.authStatus.kind !== 'logged_out' &&
      value.authStatus.kind !== 'unknown'
    ) {
      return undefined;
    }
    authStatus = {
      kind: value.authStatus.kind,
      ...(typeof value.authStatus.code === 'string' ? { code: value.authStatus.code } : {}),
      ...(typeof value.authStatus.configuredCount === 'number' &&
      Number.isInteger(value.authStatus.configuredCount) &&
      value.authStatus.configuredCount > 0
        ? { configuredCount: value.authStatus.configuredCount }
        : {})
    };
  }
  let providers: ProviderAuthSummary[] | undefined;
  if (value.providers !== undefined) {
    if (!Array.isArray(value.providers)) return undefined;
    providers = [];
    for (const item of value.providers) {
      if (!isPlainRecord(item) || typeof item.providerId !== 'string' || typeof item.configured !== 'boolean') {
        return undefined;
      }
      providers.push({ providerId: item.providerId, configured: item.configured });
    }
  }
  let listModels: ListModelsSummary | undefined;
  if (value.listModels !== undefined) {
    if (!isPlainRecord(value.listModels) || typeof value.listModels.kind !== 'string') return undefined;
    if (
      value.listModels.kind !== 'ok' &&
      value.listModels.kind !== 'unauthenticated' &&
      value.listModels.kind !== 'unsupported'
    ) {
      return undefined;
    }
    listModels = {
      kind: value.listModels.kind,
      ...(typeof value.listModels.code === 'string' ? { code: value.listModels.code } : {})
    };
  }
  let rawAccountUsage: AccountUsageKindSummary | undefined;
  if (value.rawAccountUsage !== undefined) {
    if (!isPlainRecord(value.rawAccountUsage) || typeof value.rawAccountUsage.kind !== 'string') {
      return undefined;
    }
    if (
      value.rawAccountUsage.kind !== 'available' &&
      value.rawAccountUsage.kind !== 'reauth_required' &&
      value.rawAccountUsage.kind !== 'unavailable' &&
      value.rawAccountUsage.kind !== 'unsupported'
    ) {
      return undefined;
    }
    rawAccountUsage = {
      kind: value.rawAccountUsage.kind,
      ...(typeof value.rawAccountUsage.reason === 'string'
        ? { reason: value.rawAccountUsage.reason }
        : {})
    };
  }
  const snapshot: CachedStatusSnapshot = {
    runtimeId: value.runtimeId,
    kind: value.kind,
    catalog,
    executablePath: value.executablePath,
    executableVersion: value.executableVersion,
    checkedAt: value.checkedAt,
    cachedAtMs: value.cachedAtMs,
    fingerprintHash: value.fingerprintHash,
    generation,
    ...(value.envPrefix === undefined ? {} : { envPrefix: value.envPrefix }),
    nativeStore: value.nativeStore as unknown as RuntimeNativeStoreState,
    models: value.models as readonly RuntimeNativeModel[],
    ...(authStatus === undefined ? {} : { authStatus }),
    ...(providers === undefined ? {} : { providers }),
    providersFailed: false,
    ...(listModels === undefined ? {} : { listModels }),
    ...(rawAccountUsage === undefined ? {} : { rawAccountUsage }),
    ...(isPlainRecord(value.accountUsage)
      ? { accountUsage: value.accountUsage as unknown as RuntimeAccountUsageSummary }
      : {})
  };
  return projectStatusFromSnapshot(snapshot, undefined).auth?.status === 'present'
    ? snapshot
    : undefined;
}

async function isSymlinkFile(filePath: string): Promise<boolean> {
  try {
    return (await fs.lstat(filePath)).isSymbolicLink();
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

function projectEarlyReturnStatus(
  earlyResult: EarlyReturnStatusData,
  requestedProvider: string | undefined
): RuntimeNativeStatus {
  const catalog = getOarRuntimeCatalogEntry(earlyResult.kind)!;
  const login = earlyResult.includeLogin
    ? buildOarLoginGuidance({
        kind: earlyResult.kind,
        executablePath: earlyResult.executablePath,
        ...(requestedProvider === undefined ? {} : { providerId: requestedProvider }),
        ...(earlyResult.envPrefix === undefined ? {} : { envPrefix: earlyResult.envPrefix })
      })
    : undefined;
  const omitAuthWhenNoProvider =
    earlyResult.kind === 'opencode' && requestedProvider === undefined;
  const authReason =
    earlyResult.nativeStore.reasonCode === 'native_store_missing' ||
    earlyResult.nativeStore.reasonCode === 'native_store_unreadable' ||
    earlyResult.nativeStore.reasonCode === 'native_store_unknown'
      ? 'native_store_unavailable'
      : earlyResult.nativeStore.reasonCode;
  return {
    runtimeId: earlyResult.runtimeId,
    executablePath: earlyResult.executablePath,
    executableVersion: earlyResult.executableVersion,
    checkedAt: earlyResult.checkedAt,
    brand: earlyResult.brand,
    nativeStore: earlyResult.nativeStore,
    models: [],
    ...(omitAuthWhenNoProvider
      ? {}
      : {
          auth: {
            providerId: requestedProvider ?? catalog.defaultProviderId,
            status: 'unknown' as const,
            ...(authReason === undefined ? {} : { reasonCode: authReason })
          }
        }),
    ...(login === undefined ? {} : { login })
  };
}

function projectStatusFromSnapshot(
  snapshot: CachedStatusSnapshot,
  requestedProvider: string | undefined
): RuntimeNativeStatus {
  const auth = mapNativeAuth({
    kind: snapshot.kind,
    catalog: snapshot.catalog,
    ...(requestedProvider === undefined ? {} : { requestedProvider }),
    ...(snapshot.authStatus === undefined ? {} : { authStatus: snapshot.authStatus }),
    ...(snapshot.providers === undefined ? {} : { providers: snapshot.providers }),
    ...(snapshot.providersFailed ? { providersFailed: true } : {}),
    ...(snapshot.listModels === undefined ? {} : { listModels: snapshot.listModels }),
    models: snapshot.models,
    ...(snapshot.rawAccountUsage === undefined ? {} : { accountUsage: snapshot.rawAccountUsage })
  });
  const needsLogin =
    auth.status === 'absent' ||
    auth.status === 'invalid' ||
    (snapshot.nativeStore.status === 'missing' && auth.status === 'unknown');
  const login = needsLogin
    ? buildOarLoginGuidance({
        kind: snapshot.kind,
        executablePath: snapshot.executablePath,
        ...(requestedProvider === undefined ? {} : { providerId: requestedProvider }),
        ...(snapshot.envPrefix === undefined ? {} : { envPrefix: snapshot.envPrefix })
      })
    : undefined;

  return {
    runtimeId: snapshot.runtimeId,
    executablePath: snapshot.executablePath,
    executableVersion: snapshot.executableVersion,
    checkedAt: snapshot.checkedAt,
    brand: snapshot.catalog.brand,
    nativeStore: snapshot.nativeStore,
    models: [...snapshot.models],
    auth,
    ...(snapshot.accountUsage === undefined ? {} : { accountUsage: snapshot.accountUsage }),
    ...(login === undefined ? {} : { login })
  };
}

const FAIL_CLOSED_AUTHORIZER: RuntimeAuthorizer = {
  authorize() {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'Native status operation is not authorized.',
      'runtime_preparation_denied'
    );
  }
};

function clampUnitRatio(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function sanitizeAccountUsage(
  snapshot: AccountUsageSnapshot
): RuntimeAccountUsageSummary {
  switch (snapshot.kind) {
    case 'available': {
      const windows: RuntimeAccountUsageWindow[] = snapshot.windows.map((window) => {
        const usedRatio = clampUnitRatio(window.usedRatio);
        return {
          ...(window.id === undefined ? {} : { id: window.id }),
          label: window.label,
          usedRatio,
          usedPercent: Math.round(usedRatio * 1000) / 10,
          ...(window.resetsAt === undefined ? {} : { resetsAt: String(window.resetsAt) }),
          ...(window.durationMs === undefined ? {} : { durationMs: window.durationMs }),
          ...(window.scope === undefined ? {} : { scope: window.scope })
        };
      });
      const plan = snapshot.plan?.trim();
      return {
        status: 'available',
        ...(plan ? { plan } : {}),
        rateLimited: snapshot.rateLimited,
        windows,
        ...(snapshot.credits === undefined
          ? {}
          : {
              credits: {
                available: snapshot.credits.available,
                ...(snapshot.credits.unlimited === undefined
                  ? {}
                  : { unlimited: snapshot.credits.unlimited }),
                ...(snapshot.credits.balance === undefined
                  ? {}
                  : { balance: snapshot.credits.balance })
              }
            })
      };
    }
    case 'reauth_required':
      return {
        status: 'reauth_required',
        reasonCode: snapshot.reason ?? 'reauth_required',
        windows: []
      };
    case 'unavailable':
      return {
        status: 'unavailable',
        reasonCode: snapshot.reason,
        windows: []
      };
    case 'unsupported':
      return {
        status: 'unsupported',
        reasonCode: snapshot.reason ?? 'account_usage_unsupported',
        windows: []
      };
  }
}

export function normalizeOarModelIdentity(
  entry: ModelEntry,
  defaultProviderId: string
): { readonly providerId: string; readonly modelId: string } {
  const explicitProvider = entry.provider?.id?.trim();
  if (explicitProvider) {
    const prefix = `${explicitProvider}/`;
    const modelId = entry.id.startsWith(prefix) ? entry.id.slice(prefix.length) : entry.id;
    return { providerId: explicitProvider, modelId: modelId || entry.id };
  }
  const slash = entry.id.indexOf('/');
  if (slash > 0 && slash < entry.id.length - 1) {
    return {
      providerId: entry.id.slice(0, slash),
      modelId: entry.id.slice(slash + 1)
    };
  }
  return {
    providerId: defaultProviderId,
    modelId: entry.id
  };
}

function projectNativeModels(
  result: OarListModelsResult | undefined,
  catalog: OarRuntimeCatalogEntry
): RuntimeNativeModel[] {
  if (result === undefined || result.kind !== 'ok') return [];
  const unique = new Map<string, RuntimeNativeModel>();
  for (const entry of result.models) {
    if (entry.disabled !== undefined) continue;
    const { providerId, modelId } = normalizeOarModelIdentity(entry, catalog.defaultProviderId);
    const key = `${providerId}\0${modelId}`;
    if (unique.has(key)) continue;
    const input = normalizeModelInputModalities(entry.input);
    unique.set(key, {
      providerId,
      modelId,
      ...(entry.displayName === undefined ? {} : { displayName: entry.displayName }),
      ...(entry.defaultEffort === undefined ? {} : { defaultEffort: entry.defaultEffort }),
      ...(entry.effortLevels !== undefined && entry.effortLevels.length > 0
        ? { efforts: [...entry.effortLevels] }
        : {}),
      ...(input === undefined ? {} : { input }),
      catalogSource: 'live',
      ...(entry.default === true ? { isDefault: true } : {})
    });
  }
  return [...unique.values()];
}

function stripJsoncComments(input: string): string | undefined {
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && input[i + 1] === '/') {
      i += 2;
      while (i < input.length && input[i] !== '\n' && input[i] !== '\r') {
        i += 1;
      }
      continue;
    }
    if (ch === '/' && input[i + 1] === '*') {
      const end = input.indexOf('*/', i + 2);
      if (end === -1) return undefined;
      out += ' ';
      i = end + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function stripJsonTrailingCommas(input: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let lastNonWs = '';
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
        lastNonWs = '"';
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (
      ch === ',' &&
      lastNonWs !== '' &&
      lastNonWs !== ',' &&
      lastNonWs !== '{' &&
      lastNonWs !== '['
    ) {
      let lookahead = i + 1;
      while (
        lookahead < input.length &&
        (input[lookahead] === ' ' ||
          input[lookahead] === '\t' ||
          input[lookahead] === '\n' ||
          input[lookahead] === '\r')
      ) {
        lookahead += 1;
      }
      if (input[lookahead] === '}' || input[lookahead] === ']') {
        continue;
      }
    }
    out += ch;
    if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') {
      lastNonWs = ch;
    }
  }
  return out;
}

interface OpenCodeDefaultModelRef {
  readonly providerId: string;
  readonly modelId: string;
}

function parseOpenCodeConfigDefaultModel(rawText: string): OpenCodeDefaultModelRef | undefined {
  const withoutBom = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const withoutComments = stripJsoncComments(withoutBom);
  if (withoutComments === undefined) return undefined;
  const normalizedJson = stripJsonTrailingCommas(withoutComments);
  let parsed: unknown;
  try {
    parsed = JSON.parse(normalizedJson);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  if (!Object.prototype.hasOwnProperty.call(parsed, 'model')) {
    return undefined;
  }
  const rawModel = (parsed as Record<string, unknown>).model;
  if (typeof rawModel !== 'string') return undefined;
  const trimmed = rawModel.trim();
  const slash = trimmed.indexOf('/');
  if (slash <= 0 || slash >= trimmed.length - 1) return undefined;
  const providerId = trimmed.slice(0, slash).trim();
  const modelId = trimmed.slice(slash + 1).trim();
  if (providerId === '' || modelId === '') return undefined;
  return { providerId, modelId };
}

async function readBoundedUtf8FileNoSymlink(
  filePath: string,
  maxBytes: number
): Promise<string | undefined> {
  const before = verifyNoSymlinkPathChain(filePath, 'file');
  if (!before.ok || before.size > maxBytes) {
    return undefined;
  }
  const flags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(filePath, flags);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) {
      return undefined;
    }
    const after = verifyNoSymlinkPathChain(filePath, 'file');
    if (
      !after.ok ||
      after.size > maxBytes ||
      stat.dev !== before.dev ||
      stat.ino !== before.ino ||
      stat.dev !== after.dev ||
      stat.ino !== after.ino
    ) {
      return undefined;
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const readBuf = Buffer.allocUnsafe(Math.min(Math.max(stat.size, 1), maxBytes) + 1);
    while (true) {
      const { bytesRead } = await handle.read(readBuf, 0, readBuf.length, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        return undefined;
      }
      chunks.push(Buffer.from(readBuf.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, totalBytes).toString('utf8');
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function resolveOpenCodeConfigCandidates(
  envInfo: ResolvedOarRuntimeEnvironment,
  hostEnv: NodeJS.ProcessEnv
): readonly string[] {
  const pickAbsolutePath = (key: string): string | undefined => {
    const raw = Object.prototype.hasOwnProperty.call(envInfo.env, key)
      ? envInfo.env[key]
      : hostEnv[key];
    const trimmed = raw?.trim();
    if (trimmed === undefined || trimmed === '' || !path.isAbsolute(trimmed)) {
      return undefined;
    }
    return trimmed;
  };

  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (candidatePath: string): void => {
    const resolved = path.resolve(candidatePath);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    candidates.push(resolved);
  };

  const explicitConfig = pickAbsolutePath('OPENCODE_CONFIG');
  if (explicitConfig !== undefined) {
    add(explicitConfig);
  }

  const explicitConfigDir = pickAbsolutePath('OPENCODE_CONFIG_DIR');
  if (explicitConfigDir !== undefined) {
    add(path.join(explicitConfigDir, 'opencode.jsonc'));
    add(path.join(explicitConfigDir, 'opencode.json'));
  }

  const xdgConfigHome = pickAbsolutePath('XDG_CONFIG_HOME');
  const configBase = xdgConfigHome ?? path.join(envInfo.home, '.config');
  add(path.join(configBase, 'opencode', 'opencode.jsonc'));
  add(path.join(configBase, 'opencode', 'opencode.json'));

  return candidates;
}

async function readOpenCodeConfiguredDefaultModel(
  envInfo: ResolvedOarRuntimeEnvironment,
  hostEnv: NodeJS.ProcessEnv
): Promise<OpenCodeDefaultModelRef | undefined> {
  const candidates = resolveOpenCodeConfigCandidates(envInfo, hostEnv);
  for (const candidatePath of candidates) {
    const rawText = await readBoundedUtf8FileNoSymlink(candidatePath, MAX_OPENCODE_CONFIG_BYTES);
    if (rawText === undefined) continue;
    const model = parseOpenCodeConfigDefaultModel(rawText);
    if (model !== undefined) return model;
  }
  return undefined;
}

function applyOpenCodeDefaultModel(
  models: RuntimeNativeModel[],
  configuredDefault: OpenCodeDefaultModelRef
): RuntimeNativeModel[] {
  const matchIndex = models.findIndex(
    (model) =>
      model.providerId === configuredDefault.providerId &&
      model.modelId === configuredDefault.modelId
  );
  if (matchIndex === -1) return models;
  const matched: RuntimeNativeModel = {
    ...models[matchIndex]!,
    isDefault: true
  };
  const rest: RuntimeNativeModel[] = [];
  for (let i = 0; i < models.length; i += 1) {
    if (i === matchIndex) continue;
    const item = models[i]!;
    if (item.isDefault) {
      const { isDefault: _ignored, ...withoutDefault } = item;
      rest.push(withoutDefault);
    } else {
      rest.push(item);
    }
  }
  return [matched, ...rest];
}

function storePrefixFor(envInfo: ResolvedOarRuntimeEnvironment): Readonly<Record<string, string>> | undefined {
  if (envInfo.storeEnvName === undefined || envInfo.storeDirectory === undefined) {
    return undefined;
  }
  return { [envInfo.storeEnvName]: envInfo.storeDirectory };
}

function mapNativeAuth(options: {
  readonly kind: OarRuntimeKind;
  readonly catalog: OarRuntimeCatalogEntry;
  readonly requestedProvider?: string;
  readonly authStatus?: AuthStatusSummary;
  readonly providers?: readonly ProviderAuthSummary[];
  readonly providersFailed?: boolean;
  readonly listModels?: ListModelsSummary;
  readonly models: readonly RuntimeNativeModel[];
  readonly accountUsage?: AccountUsageKindSummary;
}): RuntimeNativeAuthState {
  const {
    kind,
    catalog,
    requestedProvider,
    authStatus,
    providers,
    providersFailed,
    listModels,
    models,
    accountUsage
  } = options;
  const authProvider = requestedProvider || catalog.defaultProviderId;

  // Multi-provider auth snapshot takes precedence when present (e.g. OpenCode v2, Pi).
  if (providers !== undefined) {
    if (requestedProvider !== undefined) {
      const matching = providers.filter((entry) => entry.providerId === requestedProvider);
      const configured = matching.filter((entry) => entry.configured);
      if (configured.length > 0) {
        return {
          providerId: requestedProvider,
          status: 'present',
          reasonCode:
            configured.length > 1 ? 'multiple_native_connections' : 'native_connection_present',
          connectionCount: configured.length
        };
      }
      const knownInCatalog =
        matching.length > 0 || models.some((model) => model.providerId === requestedProvider);
      if (knownInCatalog) {
        return {
          providerId: requestedProvider,
          status: 'absent',
          reasonCode: 'no_native_connection',
          connectionCount: 0
        };
      }
      return {
        providerId: requestedProvider,
        status: 'unknown',
        reasonCode: 'native_provider_unconfirmed'
      };
    }

    const configured = providers.filter((entry) => entry.configured);
    if (configured.length > 0) {
      return {
        providerId: authProvider,
        status: 'present',
        reasonCode:
          configured.length > 1 ? 'multiple_native_connections' : 'native_connection_present',
        connectionCount: configured.length
      };
    }
    if (listModels?.kind === 'unauthenticated') {
      return {
        providerId: authProvider,
        status: 'absent',
        reasonCode: 'native_unauthenticated',
        connectionCount: 0
      };
    }
    if (models.length === 0) {
      return {
        providerId: authProvider,
        status: 'unknown',
        reasonCode: 'native_catalog_empty',
        connectionCount: 0
      };
    }
    return {
      providerId: authProvider,
      status: 'unknown',
      reasonCode: 'native_provider_unselected',
      connectionCount: 0
    };
  }

  // Single-account or authStatus-backed runtimes.
  if (authStatus !== undefined) {
    const providerKnown =
      requestedProvider === undefined ||
      requestedProvider === catalog.defaultProviderId ||
      models.some((model) => model.providerId === requestedProvider);

    if (!providerKnown && catalog.credentialScope === 'single_account') {
      return {
        providerId: authProvider,
        status: 'unknown',
        reasonCode: 'native_provider_unconfirmed'
      };
    }

    if (authStatus.kind === 'logged_in') {
      if (
        accountUsage?.kind === 'reauth_required' &&
        (accountUsage.reason === 'credentials_rejected' || accountUsage.reason === 'scope_missing')
      ) {
        return {
          providerId: authProvider,
          status: 'invalid',
          reasonCode: `native_${accountUsage.reason}`
        };
      }
      return {
        providerId: authProvider,
        status: 'present',
        reasonCode: 'native_account_present'
      };
    }
    if (authStatus.kind === 'logged_out') {
      return {
        providerId: authProvider,
        status: 'absent',
        reasonCode: 'no_native_account'
      };
    }
    if (authStatus.code === 'version_unsupported') {
      return {
        providerId: authProvider,
        status: 'unsupported',
        reasonCode: `${kind}_version_unsupported`
      };
    }
    return {
      providerId: authProvider,
      status: 'unknown',
      reasonCode:
        authStatus.configuredCount !== undefined && authStatus.configuredCount > 0
          ? 'native_auth_unconfirmed'
          : 'native_auth_unknown'
    };
  }

  // If multi-provider auth lookup failed, never infer authentication from model catalog.
  if (providersFailed === true && authStatus === undefined) {
    return {
      providerId: authProvider,
      status: 'unknown',
      reasonCode: 'auth_query_failed'
    };
  }

  // Runtimes without authStatus/providers (e.g. OpenCode v1, DSH, Bottega):
  // Never infer `auth.present` from a non-empty model catalog; keep `models`
  // intact and leave auth `unknown` unless `listModels` explicitly reports
  // `unauthenticated` or `version_unsupported`.
  if (listModels?.kind === 'unauthenticated') {
    return {
      providerId: authProvider,
      status: 'absent',
      reasonCode: 'native_unauthenticated'
    };
  }
  if (listModels?.kind === 'unsupported' && listModels.code === 'version_unsupported') {
    return {
      providerId: authProvider,
      status: 'unsupported',
      reasonCode: `${kind}_version_unsupported`
    };
  }
  return {
    providerId: authProvider,
    status: 'unknown',
    reasonCode: 'native_auth_unconfirmed'
  };
}

interface StorePreflightResult {
  readonly state: RuntimeNativeStoreState;
  readonly earlyReturn?: boolean;
  readonly includeLogin?: boolean;
  readonly useScratchDir?: boolean;
}

async function preflightStore(
  kind: OarRuntimeKind,
  envInfo: ResolvedOarRuntimeEnvironment
): Promise<StorePreflightResult> {
  if (envInfo.storeCheckMode === 'none' || envInfo.storeDirectory === undefined) {
    return { state: { status: 'ready' } };
  }

  if (envInfo.storeCheckMode === 'opencode_db') {
    if (envInfo.opencodeDbUnsupported) {
      return {
        state: { status: 'unknown', reasonCode: 'native_db_override_unsupported' },
        earlyReturn: true
      };
    }
    const candidates = [
      path.join(envInfo.storeDirectory, 'opencode', 'opencode.db'),
      path.join(envInfo.storeDirectory, 'opencode', 'auth.json')
    ];
    let sawPermissionDenied = false;
    let sawOtherError = false;
    for (const candidate of candidates) {
      try {
        const info = await fs.stat(candidate);
        if (info.isFile()) {
          await fs.access(candidate, fsConstants.R_OK);
          return { state: { status: 'ready' } };
        }
        sawOtherError = true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EACCES' || code === 'EPERM') sawPermissionDenied = true;
        else if (code !== 'ENOENT' && code !== 'ENOTDIR') sawOtherError = true;
      }
    }
    if (sawPermissionDenied) {
      return {
        state: { status: 'unreadable', reasonCode: 'native_store_unreadable' },
        earlyReturn: true
      };
    }
    if (sawOtherError) {
      return {
        state: { status: 'unknown', reasonCode: 'native_store_unknown' },
        earlyReturn: true
      };
    }
    return {
      state: { status: 'missing', reasonCode: 'native_store_missing' },
      earlyReturn: true,
      includeLogin: true
    };
  }

  const reasonPrefix =
    kind === 'codex'
      ? 'codex_store'
      : kind === 'claude'
        ? 'claude_config'
        : 'pi_agent_dir';
  try {
    const info = await fs.stat(envInfo.storeDirectory);
    if (!info.isDirectory()) {
      return {
        state: { status: 'unknown', reasonCode: `${reasonPrefix}_not_directory` },
        earlyReturn: true
      };
    }
    await fs.access(envInfo.storeDirectory, fsConstants.R_OK);
    return { state: { status: 'ready' } };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      if (kind === 'claude' && envInfo.claudeEnvAuthPresent) {
        return {
          state: { status: 'missing', reasonCode: 'claude_config_missing' },
          useScratchDir: true
        };
      }
      return {
        state: { status: 'missing', reasonCode: `${reasonPrefix}_missing` },
        earlyReturn: true,
        includeLogin: true
      };
    }
    if (code === 'EACCES' || code === 'EPERM') {
      return {
        state: { status: 'unreadable', reasonCode: `${reasonPrefix}_unreadable` },
        earlyReturn: true
      };
    }
    return { state: { status: 'unknown', reasonCode: `${reasonPrefix}_unknown` } };
  }
}

/**
 * Unified native status, model catalog, quota usage and login-plan service
 * across all 14 OAR CLI runtimes. Never starts a login, sends a prompt, or
 * leaks tokens, emails or raw credentials in DTOs or errors.
 */
export class OarNativeStatusService implements RuntimeNativeStatusService {
  readonly #options: OarNativeStatusServiceOptions;
  readonly #authorizer: RuntimeAuthorizer;
  readonly #adapter: OarRuntimeAdapter;
  readonly #timeoutMs: number;
  readonly #cacheTtlMs: number;
  readonly #now: () => string;
  readonly #snapshots = new Map<string, CachedStatusSnapshot>();
  readonly #generations = new Map<string, number>();
  readonly #inFlight = new Map<string, Promise<ProbeOutcome>>();
  readonly #cacheFilePath: string;
  readonly #persistCache: boolean;
  #diskLoadPromise: Promise<void> | undefined;
  #persistChain: Promise<void> = Promise.resolve();

  constructor(options: OarNativeStatusServiceOptions) {
    this.#options = options;
    this.#authorizer = options.authorizer ?? FAIL_CLOSED_AUTHORIZER;
    this.#adapter = options.oarAdapter ?? createDefaultOarRuntimeAdapter();
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_STATUS_TIMEOUT_MS;
    this.#cacheTtlMs = options.cacheTtlMs ?? DEFAULT_STATUS_CACHE_TTL_MS;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#cacheFilePath = path.join(path.resolve(options.dataRoot), NATIVE_STATUS_CACHE_FILENAME);
    this.#persistCache =
      options.persistCache ?? this.#adapter instanceof DefaultOarRuntimeAdapter;
  }

  get dataRoot(): string {
    return this.#options.dataRoot;
  }

  #timeoutForKind(kind: OarRuntimeKind): number {
    if (this.#options.timeoutMs === undefined && kind === 'antigravity') {
      return Math.max(this.#timeoutMs, DEFAULT_ANTIGRAVITY_STATUS_TIMEOUT_MS);
    }
    return this.#timeoutMs;
  }

  #ensureDiskCacheLoaded(): Promise<void> {
    if (!this.#persistCache) return Promise.resolve();
    if (this.#diskLoadPromise !== undefined) return this.#diskLoadPromise;
    this.#diskLoadPromise = (async () => {
      const raw = await readBoundedUtf8FileNoSymlink(
        this.#cacheFilePath,
        MAX_NATIVE_STATUS_CACHE_BYTES
      );
      if (raw === undefined) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return;
      }
      if (
        !isPlainRecord(parsed) ||
        parsed.version !== NATIVE_STATUS_CACHE_VERSION ||
        !Array.isArray(parsed.entries)
      ) {
        return;
      }
      for (const entry of parsed.entries) {
        if (!isPlainRecord(entry) || typeof entry.runtimeId !== 'string') continue;
        // Never overwrite a snapshot refreshed or invalidated while disk load was running.
        if (this.#snapshots.has(entry.runtimeId) || (this.#generations.get(entry.runtimeId) ?? 0) > 0) {
          continue;
        }
        const snapshot = parsePersistedSnapshot(entry, 0);
        if (snapshot !== undefined) {
          this.#snapshots.set(snapshot.runtimeId, snapshot);
        }
      }
    })();
    return this.#diskLoadPromise;
  }

  #persistDiskCache(): Promise<void> {
    if (!this.#persistCache) return Promise.resolve();
    const run = async (): Promise<void> => {
      const dir = path.dirname(this.#cacheFilePath);
      const payload = JSON.stringify({
        version: NATIVE_STATUS_CACHE_VERSION,
        entries: [...this.#snapshots.values()].map(toPersistedSnapshot)
      });
      let tmpPath: string | undefined;
      try {
        if (!verifyNoSymlinkPathChain(dir, 'directory').ok) {
          if (await isSymlinkFile(dir)) return;
          await fs.mkdir(dir, { recursive: true, mode: 0o700 });
          if (!verifyNoSymlinkPathChain(dir, 'directory').ok) return;
        }
        if (await isSymlinkFile(this.#cacheFilePath)) return;
        tmpPath = path.join(
          dir,
          `.${NATIVE_STATUS_CACHE_FILENAME}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
        );
        await fs.writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        await fs.chmod(tmpPath, 0o600);
        if (await isSymlinkFile(this.#cacheFilePath)) {
          await fs.rm(tmpPath, { force: true }).catch(() => undefined);
          tmpPath = undefined;
          return;
        }
        await fs.rename(tmpPath, this.#cacheFilePath);
        tmpPath = undefined;
        await fs.chmod(this.#cacheFilePath, 0o600).catch(() => undefined);
      } catch {
        if (tmpPath !== undefined) {
          await fs.rm(tmpPath, { force: true }).catch(() => undefined);
        }
      }
    };
    this.#persistChain = this.#persistChain.then(run, run);
    return this.#persistChain;
  }

  async planLogin(request: RuntimeNativeStatusRequest): Promise<RuntimeNativeLoginPlan> {
    if (!UUID_PATTERN.test(request.runtimeId)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'runtimeId' must be a UUID.",
        'invalid_runtime_id'
      );
    }
    const providerId = request.providerId?.trim() || undefined;
    authorizeNativeLogin(this.#authorizer, {
      actor: 'local-owner',
      scopeId: request.runtimeId,
      runtimeId: request.runtimeId,
      ...(providerId === undefined ? {} : { providerId })
    });

    const installation = this.#options.store.getInstallation(request.runtimeId);
    if (!installation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The selected runtime installation is not registered.',
        'runtime_not_registered'
      );
    }
    if (!isOarRuntimeKind(installation.kind)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime kind '${installation.kind}' does not expose native login guidance in this build.`,
        'unsupported_runtime_kind'
      );
    }
    const kind = installation.kind;
    const versionFailure = evaluateOarVersionFloor(kind, installation.version);
    if (versionFailure !== null) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        versionFailure.reason,
        versionFailure.reasonCode
      );
    }

    const catalog = getOarRuntimeCatalogEntry(kind)!;
    if (!catalog.supportsNativeLoginCommand) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime '${catalog.displayName}' uses external credentials and has no native interactive login command.`,
        'native_login_unsupported'
      );
    }

    const envInfo = resolveOarRuntimeEnvironment(kind, this.#options);
    if (envInfo.opencodeDbUnsupported) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'OPENCODE_DB overrides cannot be used for login.',
        'native_db_override_unsupported'
      );
    }

    const envPrefix = storePrefixFor(envInfo);
    const guidance = buildOarLoginGuidance({
      kind,
      executablePath: installation.executablePath,
      ...(providerId === undefined ? {} : { providerId }),
      ...(envPrefix === undefined ? {} : { envPrefix })
    });
    if (guidance === undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime '${catalog.displayName}' does not support interactive login plans.`,
        'native_login_unsupported'
      );
    }

    const cwd =
      kind === 'pi' || envInfo.storeDirectory === undefined
        ? envInfo.home
        : path.dirname(envInfo.storeDirectory);

    return {
      runtimeId: installation.runtimeId,
      ...(providerId === undefined ? {} : { providerId }),
      executablePath: guidance.executablePath,
      argv: guidance.argv,
      env: envInfo.loginEnv,
      cwd,
      display: guidance.display,
      ...(guidance.hint === undefined ? {} : { hint: guidance.hint })
    };
  }

  async inspect(request: RuntimeNativeStatusRequest): Promise<RuntimeNativeStatus> {
    if (!UUID_PATTERN.test(request.runtimeId)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'runtimeId' must be a UUID.",
        'invalid_runtime_id'
      );
    }
    const requestedProvider = request.providerId?.trim() || undefined;
    this.#authorizer.authorize('native.status', {
      actor: 'local-owner',
      scopeId: request.runtimeId,
      runtimeId: request.runtimeId,
      ...(requestedProvider === undefined ? {} : { providerId: requestedProvider })
    });

    const installation = this.#options.store.getInstallation(request.runtimeId);
    if (!installation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The selected runtime installation is not registered.',
        'runtime_not_registered'
      );
    }
    if (!isOarRuntimeKind(installation.kind)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime kind '${installation.kind}' does not expose native account metadata in this build.`,
        'unsupported_runtime_kind'
      );
    }

    const kind = installation.kind;
    const catalog = getOarRuntimeCatalogEntry(kind)!;

    const versionFailure = evaluateOarVersionFloor(kind, installation.version);
    if (versionFailure !== null) {
      return {
        runtimeId: installation.runtimeId,
        executablePath: installation.executablePath,
        executableVersion: installation.version,
        checkedAt: this.#now(),
        brand: catalog.brand,
        nativeStore: { status: 'unknown', reasonCode: versionFailure.reasonCode },
        models: [],
        auth: {
          providerId: requestedProvider ?? catalog.defaultProviderId,
          status: 'unsupported',
          reasonCode: versionFailure.reasonCode
        }
      };
    }

    if (installation.capabilities.metadata?.reasonCode === 'pi_sdk_dependency_missing') {
      return {
        runtimeId: installation.runtimeId,
        executablePath: installation.executablePath,
        executableVersion: installation.version,
        checkedAt: this.#now(),
        brand: catalog.brand,
        nativeStore: { status: 'unknown', reasonCode: 'pi_sdk_dependency_missing' },
        models: [],
        auth: {
          providerId: requestedProvider ?? catalog.defaultProviderId,
          status: 'unsupported',
          reasonCode: 'pi_sdk_dependency_missing'
        }
      };
    }

    await this.#ensureDiskCacheLoaded();

    const envInfo = resolveOarRuntimeEnvironment(kind, this.#options);
    const fingerprintHash = hashStatusFingerprint(buildStatusFingerprint(installation, envInfo));

    let probeGeneration = this.#generations.get(installation.runtimeId) ?? 0;
    if (request.refresh === true) {
      probeGeneration += 1;
      this.#generations.set(installation.runtimeId, probeGeneration);
      if (this.#snapshots.delete(installation.runtimeId)) {
        await this.#persistDiskCache();
      }
    } else {
      const cached = this.#snapshots.get(installation.runtimeId);
      if (
        cached !== undefined &&
        cached.fingerprintHash === fingerprintHash &&
        cached.generation === probeGeneration
      ) {
        const nowMs = parseIsoTimestampMs(this.#now());
        if (nowMs >= cached.cachedAtMs && nowMs - cached.cachedAtMs < this.#cacheTtlMs) {
          const projected = projectStatusFromSnapshot(cached, requestedProvider);
          if (projected.auth?.status === 'present') {
            return projected;
          }
        } else if (this.#snapshots.delete(installation.runtimeId)) {
          await this.#persistDiskCache();
        }
      }
    }

    const inFlightKey = `${installation.runtimeId}\0${fingerprintHash}\0${probeGeneration}`;
    let probePromise = this.#inFlight.get(inFlightKey);
    if (probePromise === undefined) {
      const trackedPromise = this.#runStatusProbe({
        installation,
        kind,
        catalog,
        envInfo,
        fingerprintHash,
        probeGeneration
      }).finally(() => {
        if (this.#inFlight.get(inFlightKey) === trackedPromise) {
          this.#inFlight.delete(inFlightKey);
        }
      });
      this.#inFlight.set(inFlightKey, trackedPromise);
      probePromise = trackedPromise;
    }

    const outcome = await probePromise;
    if (outcome.kind === 'early_return') {
      return projectEarlyReturnStatus(outcome.earlyResult, requestedProvider);
    }
    return projectStatusFromSnapshot(outcome.snapshot, requestedProvider);
  }

  async #runStatusProbe(input: {
    readonly installation: NonNullable<ReturnType<RuntimeStore['getInstallation']>>;
    readonly kind: OarRuntimeKind;
    readonly catalog: OarRuntimeCatalogEntry;
    readonly envInfo: ResolvedOarRuntimeEnvironment;
    readonly fingerprintHash: string;
    readonly probeGeneration: number;
  }): Promise<ProbeOutcome> {
    const { installation, kind, catalog, envInfo, fingerprintHash, probeGeneration } = input;
    const envPrefix = storePrefixFor(envInfo);
    const preflight = await preflightStore(kind, envInfo);
    if (preflight.earlyReturn) {
      if (
        (this.#generations.get(installation.runtimeId) ?? 0) === probeGeneration &&
        this.#snapshots.delete(installation.runtimeId)
      ) {
        await this.#persistDiskCache();
      }
      return {
        kind: 'early_return',
        earlyResult: {
          runtimeId: installation.runtimeId,
          kind,
          executablePath: installation.executablePath,
          executableVersion: installation.version,
          checkedAt: this.#now(),
          ...(envPrefix === undefined ? {} : { envPrefix }),
          nativeStore: preflight.state,
          includeLogin: Boolean(preflight.includeLogin),
          brand: catalog.brand
        }
      };
    }

    await fs.mkdir(this.#options.dataRoot, { recursive: true, mode: 0o700 });
    const scratchCwd = await fs.mkdtemp(path.join(this.#options.dataRoot, `oar-status-${kind}-`));
    let scratchConfigDir: string | undefined;
    try {
      const queryEnv: Record<string, string> = { ...envInfo.env };
      if (preflight.useScratchDir && kind === 'claude') {
        scratchConfigDir = await fs.mkdtemp(
          path.join(this.#options.dataRoot, 'oar-claude-profile-')
        );
        queryEnv.CLAUDE_CONFIG_DIR = scratchConfigDir;
      }

      const oarInstallation: ExecutableInstallation = {
        kind: 'available',
        via: 'executable',
        command: installation.executablePath,
        version: stripLeadingV(installation.version)
      };

      const probeTimeoutMs = this.#timeoutForKind(kind);
      const [authResult, providersResult, modelsResult, usageResult] = await Promise.allSettled([
        this.#adapter.authStatus(kind, oarInstallation, {
          env: queryEnv,
          timeoutMs: probeTimeoutMs
        }),
        catalog.credentialScope === 'per_provider'
          ? this.#adapter.providers(kind, oarInstallation, {
              env: queryEnv,
              resolve: false,
              timeoutMs: probeTimeoutMs,
              ...(kind === 'pi' && envInfo.storeDirectory !== undefined
                ? { piAgentDirectory: envInfo.storeDirectory }
                : {})
            })
          : Promise.resolve(undefined),
        this.#adapter.listModels(kind, oarInstallation, {
          cwd: scratchCwd,
          env: queryEnv,
          timeoutMs: probeTimeoutMs
        }),
        this.#adapter.accountUsage(kind, oarInstallation, {
          env: envInfo.accountUsageEnv ?? queryEnv,
          timeoutMs: probeTimeoutMs
        })
      ]);

      const authStatus: AuthStatus | undefined =
        authResult.status === 'fulfilled'
          ? authResult.value
          : { kind: 'unknown', detail: 'auth_query_failed' };
      const providers: readonly ProviderAuthStatus[] | undefined =
        providersResult.status === 'fulfilled' ? providersResult.value : undefined;
      const listModels: OarListModelsResult | undefined =
        modelsResult.status === 'fulfilled' ? modelsResult.value : undefined;
      const rawAccountUsage: AccountUsageSnapshot | undefined =
        usageResult.status === 'fulfilled' ? usageResult.value : undefined;
      const accountUsage: RuntimeAccountUsageSummary | undefined =
        usageResult.status === 'rejected'
          ? {
              status: 'unavailable',
              reasonCode: 'account_usage_unavailable',
              windows: []
            }
          : rawAccountUsage === undefined
            ? undefined
            : sanitizeAccountUsage(rawAccountUsage);

      let models = projectNativeModels(listModels, catalog);
      if (kind === 'opencode' && models.length > 0) {
        const configuredDefault = await readOpenCodeConfiguredDefaultModel(
          envInfo,
          this.#options.hostEnv ?? process.env
        );
        if (configuredDefault !== undefined) {
          models = applyOpenCodeDefaultModel(models, configuredDefault);
        }
      }

      const checkedAt = this.#now();
      const authSummary = summarizeAuthStatus(authStatus);
      const providerSummaries = summarizeProviders(providers);
      const listModelsSummary = summarizeListModels(listModels);
      const rawAccountUsageSummary = summarizeRawAccountUsage(rawAccountUsage);
      const snapshot: CachedStatusSnapshot = {
        runtimeId: installation.runtimeId,
        kind,
        catalog,
        executablePath: installation.executablePath,
        executableVersion: installation.version,
        checkedAt,
        cachedAtMs: parseIsoTimestampMs(checkedAt),
        fingerprintHash,
        generation: probeGeneration,
        ...(envPrefix === undefined ? {} : { envPrefix }),
        nativeStore: preflight.state,
        models,
        ...(authSummary === undefined ? {} : { authStatus: authSummary }),
        ...(providerSummaries === undefined ? {} : { providers: providerSummaries }),
        providersFailed: providersResult.status === 'rejected',
        ...(listModelsSummary === undefined ? {} : { listModels: listModelsSummary }),
        ...(rawAccountUsageSummary === undefined ? {} : { rawAccountUsage: rawAccountUsageSummary }),
        ...(accountUsage === undefined ? {} : { accountUsage })
      };

      const defaultProjection = projectStatusFromSnapshot(snapshot, undefined);
      const healthyForCache =
        authResult.status === 'fulfilled' &&
        modelsResult.status === 'fulfilled' &&
        usageResult.status === 'fulfilled' &&
        (catalog.credentialScope !== 'per_provider' || providersResult.status === 'fulfilled') &&
        defaultProjection.auth?.status === 'present';
      const currentGen = this.#generations.get(installation.runtimeId) ?? 0;
      if (currentGen === probeGeneration) {
        if (healthyForCache) {
          this.#snapshots.set(installation.runtimeId, snapshot);
          await this.#persistDiskCache();
        } else if (this.#snapshots.delete(installation.runtimeId)) {
          await this.#persistDiskCache();
        }
      }

      return { kind: 'snapshot', snapshot };
    } finally {
      await fs.rm(scratchCwd, { recursive: true, force: true }).catch(() => undefined);
      if (scratchConfigDir !== undefined) {
        await fs.rm(scratchConfigDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }
}

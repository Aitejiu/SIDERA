import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  UnsupportedOptionError,
  checkSuggestedVersion,
  createPiRuntime,
  defaultRuntimes,
  eventsOf,
  installedSessionCapabilities,
  runtimeBrands,
  suggestedVersions,
  toolResultText,
  userQuestionOf,
  type AvailableInstallation,
  type ControlAction,
  type Event as OarEvent,
  type FileChange as OarFileChange,
  type RawEvent as OarRawEvent,
  type Runtime as OarRuntime,
  type Session as OarSession,
  type SessionOptions as OarSessionOptions,
  type SessionUsage as OarSessionUsage,
  type TokenTotals as OarTokenTotals,
  type UserQuestionPrompt
} from '@botiverse/oar';
import {
  RuntimeError,
  RuntimeUnsupportedOptionError,
  type CompactionCheckpoint,
  type HistoryInjectionItem,
  type HistoryInjectionResult,
  type QueryFold,
  type RuntimeAccountUsage,
  type RuntimeAuthStatus,
  type RuntimeBrandInfo,
  type RuntimeConfiguredProvider,
  type RuntimeId,
  type RuntimeMcpServerConfig,
  type RuntimeModelEntry,
  type RuntimeProbeResult,
  type RuntimeQuotaWindow,
  type RuntimeSessionEvent,
  type RuntimeStaticCapabilities,
  type RuntimeTokenTotals,
  type RuntimeUpdateInfo,
  type RuntimeUpgradeResult,
  type RuntimeUsageSummary,
  type SideQuestionInput,
  type SideQuestionOutcome,
  type SessionCompactionOutcome,
  type SessionControlOutcome,
  type SessionDeliverOptions,
  type SessionDeliverOutcome,
  type SessionInputOptions
} from '../../contracts/index.js';
import type {
  DriverEventsOptions,
  DriverMetadata,
  DriverOpenSessionInput,
  DriverProbeOptions,
  DriverQueryOptions,
  DriverSession,
  RuntimeDriverPort
} from '../driver-port.js';
import { injectCodexHistory } from './codex-inject-history.js';

export interface OarDriverOptions {
  readonly codexInjectHistoryTimeoutMs?: number;
  /** Optional runtime overrides; primarily useful for deterministic host tests. */
  readonly runtimes?:
    | ReadonlyMap<string, OarRuntime>
    | Readonly<Record<string, OarRuntime>>;
}

export interface PendingCompactBoundary {
  readonly preTokens?: number;
  readonly postTokens?: number;
  readonly nativeAnchor?: string;
  readonly agentPath: readonly string[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractTextContent(message: Record<string, unknown> | null): string | null {
  if (!message) return null;
  const content = message.content;
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      const rec = asRecord(block);
      if (rec?.type === 'text' && typeof rec.text === 'string') {
        parts.push(rec.text);
      }
    }
    return parts.length > 0 ? parts.join('\n') : null;
  }
  return null;
}

export function extractCompactBoundary(
  frameType: string,
  native: unknown,
  agentPath: readonly string[]
): PendingCompactBoundary | null {
  const rec = asRecord(native);
  const isBoundary =
    frameType === 'system/compact_boundary' ||
    (rec?.type === 'system' && rec?.subtype === 'compact_boundary');
  if (!isBoundary) return null;

  const meta = asRecord(rec?.compact_metadata);
  const preTokens = typeof meta?.pre_tokens === 'number' ? meta.pre_tokens : undefined;
  const postTokens = typeof meta?.post_tokens === 'number' ? meta.post_tokens : undefined;
  const nativeAnchor = typeof rec?.uuid === 'string' && rec.uuid.length > 0 ? rec.uuid : undefined;

  return {
    ...(preTokens !== undefined ? { preTokens } : {}),
    ...(postTokens !== undefined ? { postTokens } : {}),
    ...(nativeAnchor !== undefined ? { nativeAnchor } : {}),
    agentPath
  };
}

export function extractClaudeCompactionCheckpoint(
  pending: PendingCompactBoundary | null,
  native: unknown
): CompactionCheckpoint | null {
  if (!pending) return null;
  const rec = asRecord(native);
  if (!rec || rec.type !== 'user') return null;

  const isCompactSummary = rec.isCompactSummary === true;
  const isSynthetic = rec.isSynthetic === true;
  if (!isCompactSummary && !isSynthetic) return null;

  const text = extractTextContent(asRecord(rec.message));
  if (!text) return null;
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;

  const looksLikeSummary =
    isCompactSummary ||
    trimmed.startsWith('Summary:') ||
    trimmed.toLowerCase().startsWith('this session is being continued from a previous conversation');
  if (!looksLikeSummary) return null;

  return {
    summaryText: trimmed,
    visibility: 'plaintext',
    ...(pending.preTokens !== undefined ? { preTokens: pending.preTokens } : {}),
    ...(pending.postTokens !== undefined ? { postTokens: pending.postTokens } : {}),
    ...(pending.nativeAnchor !== undefined ? { nativeAnchor: pending.nativeAnchor } : {})
  };
}

function opaqueCheckpointFromBoundary(boundary: PendingCompactBoundary): CompactionCheckpoint {
  return {
    summaryText: null,
    visibility: 'encrypted_or_opaque',
    ...(boundary.preTokens !== undefined ? { preTokens: boundary.preTokens } : {}),
    ...(boundary.postTokens !== undefined ? { postTokens: boundary.postTokens } : {}),
    ...(boundary.nativeAnchor !== undefined ? { nativeAnchor: boundary.nativeAnchor } : {})
  };
}

/**
 * Coordinates Claude's two-frame compaction sequence so each compaction emits
 * strictly one `compaction` (`phase: 'ended'`) event: plaintext when Frame N+1
 * carries the synthetic Summary message, otherwise `encrypted_or_opaque`.
 */
export function createClaudeCompactionProjector() {
  let pending: PendingCompactBoundary | null = null;
  let lastCheckpoint: CompactionCheckpoint | null = null;

  const flushPending = (seq: number): RuntimeSessionEvent[] => {
    if (!pending) return [];
    const boundary = pending;
    pending = null;
    const checkpoint = opaqueCheckpointFromBoundary(boundary);
    lastCheckpoint = checkpoint;
    return [
      {
        seq,
        kind: 'compaction',
        phase: 'ended',
        checkpoint,
        agentPath: boundary.agentPath
      }
    ];
  };

  return {
    processFrame(
      frameType: string,
      native: unknown,
      agentPath: readonly string[],
      seq: number
    ): { readonly suppressOpaqueCompactionEnded: boolean; readonly emit: readonly RuntimeSessionEvent[] } {
      const boundary = extractCompactBoundary(frameType, native, agentPath);
      if (boundary) {
        const emit = flushPending(seq);
        pending = boundary;
        return { suppressOpaqueCompactionEnded: true, emit };
      }

      if (pending) {
        const checkpoint = extractClaudeCompactionCheckpoint(pending, native);
        if (checkpoint) {
          const targetPath = pending.agentPath;
          pending = null;
          lastCheckpoint = checkpoint;
          return {
            suppressOpaqueCompactionEnded: false,
            emit: [
              {
                seq,
                kind: 'compaction',
                phase: 'ended',
                checkpoint,
                agentPath: targetPath
              }
            ]
          };
        }
        return {
          suppressOpaqueCompactionEnded: false,
          emit: flushPending(seq)
        };
      }

      return { suppressOpaqueCompactionEnded: false, emit: [] };
    },
    flushPending,
    getLastCheckpoint: (): CompactionCheckpoint | null => lastCheckpoint,
    clearLastCheckpoint: (): void => {
      lastCheckpoint = null;
    },
    reset: (): void => {
      pending = null;
      lastCheckpoint = null;
    }
  };
}

function buildEffectiveEnv(
  overlay: Readonly<Record<string, string | null>> | undefined
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  if (overlay) {
    for (const [k, v] of Object.entries(overlay)) {
      if (v === null) {
        delete env[k];
      } else {
        env[k] = v;
      }
    }
  }
  return env;
}

function isCredentialStoreFile(storePath: string, overridesEnv: boolean | undefined): boolean {
  if (overridesEnv === true) return true;
  return /(?:auth|credential|token|secret|^\.env$)/i.test(path.basename(storePath));
}

function isNonEmptyCredentialFile(filePath: string): boolean {
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return false;
  }
  const trimmed = content.trim();
  if (trimmed.length === 0) return false;

  if (filePath.endsWith('.json')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.length > 0;
      if (typeof parsed === 'object' && parsed !== null) {
        return Object.keys(parsed).length > 0;
      }
      return false;
    } catch {
      return false;
    }
  }

  return trimmed.split(/\r?\n/).some((line) => {
    const t = line.trim();
    return t.length > 0 && !t.startsWith('#');
  });
}

function checkCredentialsAuthStatus(
  runtime: OarRuntime,
  queryOptions?: DriverQueryOptions
): RuntimeAuthStatus | null {
  const creds = runtime.credentials;
  if (!creds) return null;

  const effectiveEnv = buildEffectiveEnv(queryOptions?.env);
  const effectiveHome = effectiveEnv.HOME || os.homedir();

  for (const envSpec of creds.env ?? []) {
    if (!envSpec.secret) continue;
    const value = effectiveEnv[envSpec.name];
    if (typeof value === 'string' && value.trim().length > 0) {
      return {
        runtimeId: runtime.id,
        authenticated: true,
        method: 'env',
        accountLabel: envSpec.name,
        detail: 'credential_env'
      };
    }
  }

  for (const store of creds.stores ?? []) {
    if (store.kind !== 'file' || store.relativeTo === 'cwd' || typeof store.path !== 'string') {
      continue;
    }
    if (!isCredentialStoreFile(store.path, store.overridesEnv)) {
      continue;
    }

    let baseDir: string | undefined;
    const dirEnvKeys = [
      ...(store.directoryEnv ? [store.directoryEnv] : []),
      ...(store.fallbackDirectoryEnvs ?? [])
    ];
    for (const key of dirEnvKeys) {
      const envVal = effectiveEnv[key];
      if (typeof envVal === 'string' && envVal.trim().length > 0) {
        baseDir = envVal;
        break;
      }
    }
    if (!baseDir && store.defaultDirectory) {
      baseDir = path.join(effectiveHome, store.defaultDirectory);
    }
    if (!baseDir) continue;

    if (isNonEmptyCredentialFile(path.join(baseDir, store.path))) {
      return {
        runtimeId: runtime.id,
        authenticated: true,
        method: 'store',
        detail: store.path
      };
    }
  }

  return {
    runtimeId: runtime.id,
    authenticated: false,
    detail: 'no_credentials_detected'
  };
}

function mapTokenTotals(tokens: OarTokenTotals): RuntimeTokenTotals {
  return {
    inputTokens: tokens.input,
    outputTokens: tokens.output,
    ...(tokens.cacheRead !== undefined ? { cacheReadTokens: tokens.cacheRead } : {}),
    ...(tokens.cacheWrite !== undefined ? { cacheWriteTokens: tokens.cacheWrite } : {}),
    ...(tokens.reasoning !== undefined ? { reasoningTokens: tokens.reasoning } : {})
  };
}

function mapModelOptionDetails(
  details: readonly { readonly id: string; readonly displayName?: string; readonly description?: string }[] | undefined
): readonly { readonly id: string; readonly displayName?: string; readonly description?: string }[] | undefined {
  if (!details) return undefined;
  return details.map((detail) => ({
    id: detail.id,
    ...(detail.displayName !== undefined ? { displayName: detail.displayName } : {}),
    ...(detail.description !== undefined ? { description: detail.description } : {})
  }));
}

function mapUsageSummary(usage: OarSessionUsage): RuntimeUsageSummary {
  return {
    total: usage.total ? mapTokenTotals(usage.total) : null,
    ...(usage.byAgent
      ? {
          byAgent: usage.byAgent.map((entry) => ({
            agentPath: entry.agentPath,
            tokens: mapTokenTotals(entry.tokens)
          }))
        }
      : {}),
    ...(usage.unattributed ? { unattributed: mapTokenTotals(usage.unattributed) } : {})
  };
}

function mapFileChanges(
  changes: readonly OarFileChange[] | undefined
): readonly { readonly path: string; readonly kind: 'add' | 'modify' | 'delete' }[] | undefined {
  if (!changes || changes.length === 0) return undefined;
  const mapped: Array<{ readonly path: string; readonly kind: 'add' | 'modify' | 'delete' }> = [];
  for (const ch of changes) {
    if (ch.kind === 'added') mapped.push({ path: ch.path, kind: 'add' });
    else if (ch.kind === 'modified') mapped.push({ path: ch.path, kind: 'modify' });
    else if (ch.kind === 'deleted') mapped.push({ path: ch.path, kind: 'delete' });
  }
  return mapped.length > 0 ? mapped : undefined;
}

function mapMcpServer(
  server: RuntimeMcpServerConfig
): NonNullable<OarSessionOptions['mcpServers']>[number] {
  if (server.transport === 'stdio') {
    return {
      name: server.name,
      command: server.command,
      ...(server.args ? { args: server.args } : {}),
      ...(server.env ? { env: server.env } : {})
    };
  }
  return {
    name: server.name,
    type: 'http',
    url: server.url,
    ...(server.headers ? { headers: server.headers } : {})
  };
}

function deriveStaticCapabilities(
  runtime: OarRuntime,
  installation: AvailableInstallation
): RuntimeStaticCapabilities {
  const decl = installedSessionCapabilities(runtime, installation);
  const refused = decl.refusedSessionOptions ?? {};
  return {
    ...(decl.steer !== undefined ? { steer: decl.steer } : {}),
    ...(decl.images !== undefined ? { images: decl.images } : {}),
    manualCompaction: decl.manualCompaction?.kind === 'supported',
    ...(decl.stopTask !== undefined ? { stopTask: decl.stopTask } : {}),
    ...(decl.fileChanges !== undefined ? { fileChanges: decl.fileChanges } : {}),
    ...(decl.nativeSessionFile !== undefined ? { nativeSessionFile: decl.nativeSessionFile } : {}),
    sideQuestion: typeof runtime.sideQuestion === 'function',
    ephemeral: !refused.ephemeral,
    upgrade: typeof runtime.upgrade === 'function',
    historyInjection: runtime.id === 'codex',
    mcpTransports: decl.mcpTransports ?? [],
    supportsMcpCredentials: !refused.mcpServerCredentials && !refused.mcpServers,
    supportsSystemPromptReplace: !refused.systemPrompt,
    supportsAppendSystemPrompt: !refused.appendSystemPrompt,
    supportsNativeReadOnly: runtime.id === 'claude' || runtime.id === 'codex',
    supportsSandboxReadOnlyFallback: true
  };
}

function buildInputOptions(options?: SessionInputOptions) {
  if (!options) return undefined;
  return {
    ...(options.inputId !== undefined ? { inputId: options.inputId } : {}),
    ...(options.images
      ? {
          images: options.images.map((img) => ({
            path: img.path,
            ...(img.mediaType !== undefined ? { mediaType: img.mediaType } : {})
          }))
        }
      : {})
  };
}

function callKey(agentPath: readonly string[], callId: string): string {
  return `${agentPath.join('/')}\0${callId}`;
}

function rememberToRuntimeAction(
  actions: Map<string, ControlAction | { readonly kind: 'withdraw'; readonly inputId: string }>,
  record: OarRawEvent
): void {
  if (record.kind !== 'request' || record.direction !== 'toRuntime') return;
  const { body } = record;
  if (body.kind === 'withdraw') {
    actions.set(record.id, { kind: 'withdraw', inputId: body.inputId });
  } else if (body.kind !== 'open') {
    actions.set(record.id, body.kind as ControlAction);
  }
}

export function resolveOarModelSelector(
  runtime: Pick<OarRuntime, 'id' | 'providers' | 'credentials'>,
  model?: string,
  providerId?: string
): string | undefined {
  if (model === undefined || model.trim().length === 0) return model;
  const trimmedModel = model.trim();
  const prov = typeof providerId === 'string' ? providerId.trim() : '';
  if (prov.length === 0) return trimmedModel;
  const usesProviderQualifiedModel =
    typeof runtime.providers === 'function' ||
    runtime.credentials?.scope === 'per_provider' ||
    runtime.id === 'dsh';
  if (!usesProviderQualifiedModel) {
    return trimmedModel;
  }
  if (trimmedModel.startsWith(`${prov}/`)) {
    return trimmedModel;
  }
  return `${prov}/${trimmedModel}`;
}

export function createOarDriver(options: OarDriverOptions = {}): RuntimeDriverPort {
  const getRuntime = (runtimeId: RuntimeId): OarRuntime | undefined => {
    if (options.runtimes instanceof Map) {
      return options.runtimes.get(runtimeId);
    }
    if (options.runtimes && Object.hasOwn(options.runtimes, runtimeId)) {
      return (options.runtimes as Readonly<Record<string, OarRuntime>>)[runtimeId];
    }
    return defaultRuntimes.get(runtimeId);
  };
  const piCommandRuntime = createPiRuntime({ execution: 'subprocess', command: 'pi' });
  const piBundledSubprocessRuntime = createPiRuntime({ execution: 'subprocess' });

  const probeInstallation = async (
    runtime: OarRuntime,
    env?: Readonly<Record<string, string | null>>
  ) => {
    if (!runtime.installation) return { kind: 'not_found' as const };
    return runtime.installation(env ? { env } : undefined);
  };

  type InstallationSnapshot = Awaited<ReturnType<typeof probeInstallation>>;

  const resolveRuntimeAndInstallation = async (
    runtimeId: RuntimeId,
    envOverlay?: Readonly<Record<string, string | null>>
  ): Promise<{
    readonly runtime: OarRuntime | undefined;
    readonly installation: InstallationSnapshot;
  }> => {
    if (runtimeId !== 'pi') {
      const runtime = getRuntime(runtimeId);
      if (!runtime) {
        return { runtime: undefined, installation: { kind: 'not_found' } };
      }
      return { runtime, installation: await probeInstallation(runtime, envOverlay) };
    }

    const effectiveEnv = buildEffectiveEnv(envOverlay);
    const pinnedPiBin =
      typeof effectiveEnv.OAR_PI_BIN === 'string' ? effectiveEnv.OAR_PI_BIN.trim() : '';
    if (pinnedPiBin.length > 0) {
      const runtime = createPiRuntime({ execution: 'subprocess', command: pinnedPiBin });
      return { runtime, installation: await probeInstallation(runtime, envOverlay) };
    }

    const commandInstallation = await probeInstallation(piCommandRuntime, envOverlay);
    if (commandInstallation.kind !== 'not_found') {
      return { runtime: piCommandRuntime, installation: commandInstallation };
    }

    const bundledInstallation = await probeInstallation(piBundledSubprocessRuntime, envOverlay);
    return { runtime: piBundledSubprocessRuntime, installation: bundledInstallation };
  };

  return {
    getMetadata(runtimeId: RuntimeId): DriverMetadata | undefined {
      const runtime = getRuntime(runtimeId);
      const brandMap = runtimeBrands as Readonly<Record<string, RuntimeBrandInfo>>;
      const rawBrand = runtime?.brand ?? brandMap[runtimeId];
      const brand: RuntimeBrandInfo | undefined = rawBrand
        ? {
            name: rawBrand.name,
            icon: rawBrand.icon ?? '',
            ...(rawBrand.icons?.light && rawBrand.icons?.dark
              ? { icons: { light: rawBrand.icons.light, dark: rawBrand.icons.dark } }
              : {})
          }
        : undefined;
      const suggested = suggestedVersions.runtimes[runtimeId]?.version;
      if (!runtime && !brand) return undefined;
      return {
        id: runtimeId,
        ...(brand ? { brand } : {}),
        ...(runtime?.minVersion ? { minVersion: runtime.minVersion } : {}),
        ...(suggested ? { suggestedMinVersion: suggested } : {}),
        ...(runtime?.verifiedPlatforms ? { verifiedPlatforms: runtime.verifiedPlatforms } : {})
      };
    },

    async probe(
      runtimeId: RuntimeId,
      probeOptions?: DriverProbeOptions
    ): Promise<RuntimeProbeResult> {
      const { runtime, installation: snapshot } = await resolveRuntimeAndInstallation(
        runtimeId,
        probeOptions?.env
      );
      if (!runtime) {
        return { runtimeId, installed: false, meetsMinVersion: false };
      }

      if (snapshot.kind === 'available') {
        const version = snapshot.via === 'executable' ? snapshot.version : undefined;
        const advice = checkSuggestedVersion(runtimeId, version);
        return {
          runtimeId,
          installed: true,
          ...(snapshot.via === 'executable' ? { binaryPath: snapshot.command } : {}),
          ...(version !== undefined ? { version } : {}),
          meetsMinVersion: true,
          upgradeAdvice: advice
            ? {
                installedVersion: advice.installedVersion,
                suggestedMinVersion: advice.suggestedMinVersion,
                reason: advice.reason
              }
            : null,
          capabilities: deriveStaticCapabilities(runtime, snapshot)
        };
      }

      if (snapshot.kind === 'unsupported') {
        const version =
          'installedVersion' in snapshot ? snapshot.installedVersion : undefined;
        const hasExecutable = 'via' in snapshot && snapshot.via === 'executable';
        const advice = checkSuggestedVersion(runtimeId, version);
        return {
          runtimeId,
          installed: hasExecutable,
          ...(hasExecutable ? { binaryPath: snapshot.command } : {}),
          ...(version !== undefined ? { version } : {}),
          meetsMinVersion: snapshot.code !== 'version_unsupported',
          upgradeAdvice: advice
            ? {
                installedVersion: advice.installedVersion,
                suggestedMinVersion: advice.suggestedMinVersion,
                reason: advice.reason
              }
            : null
        };
      }

      return { runtimeId, installed: false, meetsMinVersion: false };
    },

    async authStatus(
      runtimeId: RuntimeId,
      queryOptions?: DriverQueryOptions
    ): Promise<RuntimeAuthStatus> {
      const { runtime, installation: snapshot } = await resolveRuntimeAndInstallation(
        runtimeId,
        queryOptions?.env
      );
      if (!runtime) {
        return { runtimeId, authenticated: false, detail: 'auth_status_unavailable' };
      }

      if (runtime.authStatus) {
        if (snapshot.kind !== 'available') {
          return { runtimeId, authenticated: false, detail: snapshot.kind };
        }
        const status = await runtime.authStatus(snapshot, {
          ...(queryOptions?.env ? { env: queryOptions.env } : {}),
          ...(queryOptions?.timeoutMs !== undefined ? { timeoutMs: queryOptions.timeoutMs } : {})
        });
        if (status.kind === 'logged_in') {
          return {
            runtimeId,
            authenticated: true,
            ...(status.account?.method ? { method: status.account.method } : {}),
            ...(status.account?.email ?? status.account?.plan
              ? { accountLabel: status.account?.email ?? status.account?.plan }
              : {}),
            ...(typeof status.account?.trainingOptIn === 'boolean'
              ? { trainingOptIn: status.account.trainingOptIn }
              : {}),
            detail: status.source
          };
        }
        return {
          runtimeId,
          authenticated: false,
          detail: status.detail ?? status.source
        };
      }

      if (runtime.providers) {
        if (snapshot.kind !== 'available') {
          return { runtimeId, authenticated: false, detail: snapshot.kind };
        }
        try {
          const providers = await runtime.providers(snapshot, {
            ...(queryOptions?.env ? { env: queryOptions.env } : {}),
            resolve: false,
            ...(queryOptions?.timeoutMs !== undefined ? { timeoutMs: queryOptions.timeoutMs } : {})
          });
          const configuredProviders: readonly RuntimeConfiguredProvider[] = providers.map((p) => ({
            providerId: p.providerId,
            configured: p.configured,
            ...(p.method !== undefined ? { method: p.method } : {}),
            ...(p.label !== undefined ? { label: p.label } : {}),
            ...(p.subscription !== undefined ? { subscription: p.subscription } : {})
          }));
          const configured = providers.filter((p) => p.configured);
          if (configured.length > 0) {
            return {
              runtimeId,
              authenticated: true,
              method: configured[0]?.method ?? 'provider',
              accountLabel: configured.map((p) => p.providerId).join(','),
              detail: 'providers_configured',
              configuredProviders
            };
          }
          return {
            runtimeId,
            authenticated: false,
            detail: 'no_provider_configured',
            configuredProviders
          };
        } catch (err) {
          if (!(err instanceof UnsupportedOptionError)) {
            throw err;
          }
        }
      }

      const credentialFallback = checkCredentialsAuthStatus(runtime, queryOptions);
      if (credentialFallback) {
        return credentialFallback;
      }

      return { runtimeId, authenticated: false, detail: 'auth_status_unavailable' };
    },

    async listModels(
      runtimeId: RuntimeId,
      queryOptions?: DriverQueryOptions
    ): Promise<readonly RuntimeModelEntry[]> {
      const { runtime, installation: snapshot } = await resolveRuntimeAndInstallation(
        runtimeId,
        queryOptions?.env
      );
      if (!runtime || !runtime.listModels) return [];
      if (snapshot.kind !== 'available') return [];
      const result = await runtime.listModels(snapshot, {
        ...(queryOptions?.env ? { env: queryOptions.env } : {}),
        ...(queryOptions?.cwd ? { cwd: queryOptions.cwd } : {}),
        ...(queryOptions?.timeoutMs !== undefined ? { timeoutMs: queryOptions.timeoutMs } : {})
      });
      if (result.kind !== 'ok') return [];
      return result.models.map((m) => ({
        id: m.id,
        label: m.displayName ?? m.id,
        ...(m.effortLevels ? { effortLevels: m.effortLevels } : {}),
        ...(mapModelOptionDetails(m.effortDetails) !== undefined
          ? { effortDetails: mapModelOptionDetails(m.effortDetails)! }
          : {}),
        ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
        ...(m.serviceTiers ? { serviceTiers: m.serviceTiers } : {}),
        ...(mapModelOptionDetails(m.serviceTierDetails) !== undefined
          ? { serviceTierDetails: mapModelOptionDetails(m.serviceTierDetails)! }
          : {}),
        ...(m.defaultServiceTier ? { defaultServiceTier: m.defaultServiceTier } : {}),
        ...(m.provider?.id !== undefined ? { providerId: m.provider.id } : {}),
        ...(m.provider?.displayName !== undefined
          ? { providerLabel: m.provider.displayName }
          : {}),
        ...(m.resolvedId !== undefined ? { resolvedId: m.resolvedId } : {}),
        ...(m.default === true ? { isDefault: true } : {}),
        ...(m.disabled?.reason !== undefined ? { disabledReason: m.disabled.reason } : {}),
        ...(m.effortUnavailableReason !== undefined
          ? { effortUnavailableReason: m.effortUnavailableReason }
          : {})
      }));
    },

    async accountUsage(
      runtimeId: RuntimeId,
      queryOptions?: DriverQueryOptions
    ): Promise<RuntimeAccountUsage | null> {
      const { runtime, installation: snapshot } = await resolveRuntimeAndInstallation(
        runtimeId,
        queryOptions?.env
      );
      if (!runtime || !runtime.accountUsage) return null;
      if (snapshot.kind !== 'available') return null;
      const usage = await runtime.accountUsage(snapshot, {
        ...(queryOptions?.env ? { env: queryOptions.env } : {}),
        ...(queryOptions?.timeoutMs !== undefined ? { timeoutMs: queryOptions.timeoutMs } : {})
      });
      if (usage.kind !== 'available') return null;
      const windows: RuntimeQuotaWindow[] = usage.windows.map((w) => {
        const usedPercent = Math.round(w.usedRatio * 10000) / 100;
        const remainingPercent = Math.round((1 - w.usedRatio) * 10000) / 100;
        return {
          label: w.label,
          usedPercent,
          remainingPercent,
          ...(w.resetsAt ? { resetsAt: w.resetsAt } : {})
        };
      });
      return {
        runtimeId,
        ...(usage.plan ? { planName: usage.plan } : {}),
        windows,
        rawSummary: {
          rateLimited: usage.rateLimited,
          ...(usage.credits ? { credits: usage.credits } : {})
        }
      };
    },

    async checkUpdate(
      runtimeId: RuntimeId,
      queryOptions?: DriverQueryOptions
    ): Promise<RuntimeUpdateInfo | null> {
      const { runtime, installation: snapshot } = await resolveRuntimeAndInstallation(
        runtimeId,
        queryOptions?.env
      );
      if (!runtime || !runtime.checkUpdate) return null;
      if (
        snapshot.kind !== 'available' &&
        !(snapshot.kind === 'unsupported' && snapshot.code === 'version_unsupported')
      ) {
        return null;
      }
      const check = await runtime.checkUpdate(snapshot, {
        ...(queryOptions?.timeoutMs !== undefined ? { timeoutMs: queryOptions.timeoutMs } : {})
      });
      if (check.kind === 'ok') {
        return {
          runtimeId,
          currentVersion: check.installed,
          latestVersion: check.latest,
          updateAvailable: check.updateAvailable,
          ...(check.channel !== undefined ? { channel: check.channel } : {}),
          source: check.source
        };
      }
      if (
        check.kind === 'unavailable' &&
        typeof check.installed === 'string' &&
        typeof check.latest === 'string'
      ) {
        return {
          runtimeId,
          currentVersion: check.installed,
          latestVersion: check.latest,
          updateAvailable: check.latest !== check.installed,
          managedExternally: true,
          unavailableReason: check.reason,
          ...(check.source !== undefined ? { source: check.source } : {})
        };
      }
      return null;
    },

    async upgrade(
      runtimeId: RuntimeId,
      upgradeOptions?: import('../driver-port.js').DriverQueryOptions & {
        readonly timeoutMs?: number;
        readonly signal?: AbortSignal;
      }
    ): Promise<RuntimeUpgradeResult | null> {
      const { runtime, installation: snapshot } = await resolveRuntimeAndInstallation(
        runtimeId,
        upgradeOptions?.env
      );
      if (!runtime || typeof runtime.upgrade !== 'function') {
        return { runtimeId, kind: 'unsupported', reason: 'upgrade_not_supported' };
      }
      if (upgradeOptions?.signal?.aborted) {
        return { runtimeId, kind: 'failed', reason: 'aborted' };
      }
      if (
        snapshot.kind !== 'available' &&
        !(snapshot.kind === 'unsupported' && snapshot.code === 'version_unsupported')
      ) {
        return {
          runtimeId,
          kind: 'unsupported',
          reason:
            snapshot.kind === 'not_found'
              ? 'installation_not_found'
              : snapshot.code
        };
      }
      const upgradeResult = await runtime.upgrade(snapshot, {
        ...(upgradeOptions?.timeoutMs !== undefined
          ? { timeoutMs: upgradeOptions.timeoutMs }
          : {})
      });
      if (upgradeResult.kind === 'upgraded') {
        return {
          runtimeId,
          kind: 'upgraded',
          previousVersion: upgradeResult.from,
          installedVersion: upgradeResult.to,
          output: upgradeResult.output
        };
      }
      if (upgradeResult.kind === 'current') {
        return {
          runtimeId,
          kind: 'up_to_date',
          installedVersion: upgradeResult.version
        };
      }
      if (upgradeResult.kind === 'unchanged') {
        return {
          runtimeId,
          kind: 'failed',
          installedVersion: upgradeResult.version,
          reason: 'version_unchanged',
          output: upgradeResult.output
        };
      }
      if (upgradeResult.kind === 'unsupported') {
        return {
          runtimeId,
          kind: 'unsupported',
          reason: upgradeResult.reason,
          ...(upgradeResult.detail !== undefined ? { output: upgradeResult.detail } : {})
        };
      }
      return {
        runtimeId,
        kind: 'failed',
        ...(upgradeResult.reason !== undefined ? { reason: upgradeResult.reason } : {}),
        output: upgradeResult.output
      };
    },

    async openSession(input: DriverOpenSessionInput): Promise<DriverSession> {
      const { options: mountOpts } = input;
      const { runtime, installation } = await resolveRuntimeAndInstallation(
        mountOpts.runtimeId,
        input.env
      );
      if (!runtime) {
        throw new RuntimeError('runtime_not_found', `OAR runtime not found: ${mountOpts.runtimeId}`);
      }

      if (installation.kind !== 'available') {
        throw new RuntimeError(
          'runtime_unavailable',
          `Runtime "${mountOpts.runtimeId}" is not available (${installation.kind})`
        );
      }

      if (
        mountOpts.runtimeId === 'pi' &&
        mountOpts.permissions?.mode === 'read-only' &&
        installation.via === 'bundled'
      ) {
        throw new RuntimeUnsupportedOptionError(
          'permissions.mode',
          'pi',
          'Bundled Pi RPC without standalone pi binary cannot enforce OS read-only sandbox'
        );
      }

      const installedDeclaration = installedSessionCapabilities(runtime, installation);
      const nativeMemoryRefused =
        installedDeclaration.refusedSessionOptions?.nativeMemoryDefault !== undefined;

      const effectiveModel = resolveOarModelSelector(
        runtime,
        mountOpts.model,
        mountOpts.providerId
      );
      const baseOarOptions: Omit<OarSessionOptions, 'resume' | 'fork'> = {
        cwd: mountOpts.cwd,
        env: input.env,
        ...(mountOpts.additionalDirectories?.length
          ? { additionalDirectories: mountOpts.additionalDirectories }
          : {}),
        ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
        ...(mountOpts.effort !== undefined ? { effort: mountOpts.effort } : {}),
        ...(mountOpts.effortFallback !== undefined
          ? { effortFallback: mountOpts.effortFallback }
          : {}),
        ...(mountOpts.serviceTier !== undefined ? { serviceTier: mountOpts.serviceTier } : {}),
        ...(mountOpts.name !== undefined ? { name: mountOpts.name } : {}),
        ...(input.resolvedInstructions.systemPrompt !== undefined
          ? { systemPrompt: input.resolvedInstructions.systemPrompt }
          : {}),
        ...(input.resolvedInstructions.appendSystemPrompt !== undefined
          ? { appendSystemPrompt: input.resolvedInstructions.appendSystemPrompt }
          : {}),
        ...(input.mcpServers.length > 0 ? { mcpServers: input.mcpServers.map(mapMcpServer) } : {}),
        ...(input.disallowedTools.length > 0 ? { disallowedTools: input.disallowedTools } : {}),
        ...(input.launchArgs.length > 0 ? { launchArgs: input.launchArgs } : {}),
        ...(input.nativeMemoryDefault !== undefined && !nativeMemoryRefused
          ? { nativeMemoryDefault: input.nativeMemoryDefault }
          : {}),
        ...(mountOpts.permissions?.mode === 'inherit'
          ? { nativePermissions: 'inherit' as const }
          : {}),
        ...(mountOpts.userQuestions !== undefined ? { userQuestions: mountOpts.userQuestions } : {}),
        ...(mountOpts.outputSchema !== undefined ? { outputSchema: mountOpts.outputSchema } : {}),
        ...(mountOpts.retainedBytes !== undefined ? { retainedBytes: mountOpts.retainedBytes } : {}),
        ...(mountOpts.endTurnProcessesOnAbort !== undefined
          ? { endTurnProcessesOnAbort: mountOpts.endTurnProcessesOnAbort }
          : {}),
        ...(mountOpts.ephemeral !== undefined &&
        !installedDeclaration.refusedSessionOptions?.ephemeral
          ? { ephemeral: mountOpts.ephemeral }
          : {}),
        ...(mountOpts.maxTokens !== undefined &&
        !installedDeclaration.refusedSessionOptions?.maxTokens
          ? { maxTokens: mountOpts.maxTokens }
          : {}),
        ...(mountOpts.onOpenStep !== undefined
          ? { telemetry: { onOpenStep: mountOpts.onOpenStep } }
          : {})
      };

      const initialOarOptions: OarSessionOptions = {
        ...baseOarOptions,
        ...(mountOpts.resume !== undefined ? { resume: mountOpts.resume } : {}),
        ...(mountOpts.fork !== undefined ? { fork: mountOpts.fork } : {})
      };

      let currentOarSession: OarSession;
      try {
        currentOarSession = await runtime.session(installation, initialOarOptions);
      } catch (err) {
        if (err instanceof UnsupportedOptionError) {
          throw new RuntimeUnsupportedOptionError(
            err.option,
            mountOpts.runtimeId,
            input.redact(err.message)
          );
        }
        throw new RuntimeError(
          'open_session_failed',
          input.redact(err instanceof Error ? err.message : String(err)),
          { cause: err }
        );
      }

      const toolCache = new Map<string, { toolName: string; input?: unknown }>();
      const questionPrompts = new Map<string, UserQuestionPrompt>();
      const compactionProjector = createClaudeCompactionProjector();
      let rebinding = false;

      interface ListenerEntry {
        readonly observer: (event: RuntimeSessionEvent) => void;
        actions: Map<string, ControlAction | { readonly kind: 'withdraw'; readonly inputId: string }>;
        unsub: () => void;
      }
      const listeners = new Set<ListenerEntry>();

      const emitToListeners = (events: readonly RuntimeSessionEvent[]): void => {
        for (const event of events) {
          for (const entry of [...listeners]) {
            entry.observer(event);
          }
        }
      };

      const projectOarEvent = (
        oarEvent: OarEvent,
        rawRecord: OarRawEvent,
        suppressOpaqueCompactionEnded: boolean
      ): RuntimeSessionEvent[] => {
        const out: RuntimeSessionEvent[] = [];
        const { seq, agentPath } = oarEvent;

        switch (oarEvent.kind) {
          case 'turn_started':
            out.push({ seq, kind: 'turn_started', turnId: oarEvent.requestId, agentPath });
            break;
          case 'text_delta':
            out.push({
              seq,
              kind: 'text_delta',
              text: oarEvent.text,
              ...(oarEvent.messageId !== undefined ? { messageId: oarEvent.messageId } : {}),
              agentPath
            });
            break;
          case 'reasoning':
            if (oarEvent.content.kind === 'text') {
              out.push({ seq, kind: 'reasoning_delta', text: oarEvent.content.text, agentPath });
            }
            break;
          case 'tool_call_started': {
            const toolName = oarEvent.toolName ?? oarEvent.tool;
            toolCache.set(callKey(agentPath, oarEvent.callId), {
              toolName,
              ...(oarEvent.input !== undefined ? { input: oarEvent.input } : {})
            });
            out.push({
              seq,
              kind: 'tool_call',
              callId: oarEvent.callId,
              toolName,
              ...(oarEvent.input !== undefined ? { input: oarEvent.input } : {}),
              status: 'started',
              agentPath
            });
            break;
          }
          case 'tool_call_input': {
            const existing = toolCache.get(callKey(agentPath, oarEvent.callId));
            if (existing) {
              existing.input = oarEvent.input;
            }
            break;
          }
          case 'tool_call_ended': {
            const key = callKey(agentPath, oarEvent.callId);
            const cached = toolCache.get(key);
            toolCache.delete(key);
            const outputText = toolResultText(oarEvent.content);
            const fileChanges = mapFileChanges(oarEvent.fileChanges);
            out.push({
              seq,
              kind: 'tool_call',
              callId: oarEvent.callId,
              toolName: cached?.toolName ?? oarEvent.callId,
              ...(cached?.input !== undefined ? { input: cached.input } : {}),
              status: oarEvent.result === 'failed' ? 'failed' : 'completed',
              ...(outputText !== undefined ? { outputText } : {}),
              ...(fileChanges ? { fileChanges } : {}),
              agentPath
            });
            break;
          }
          case 'task_started':
            out.push({
              seq,
              kind: 'task_lifecycle',
              taskId: oarEvent.taskId,
              taskType: oarEvent.taskType,
              status: 'started',
              ...(oarEvent.description !== undefined ? { summary: oarEvent.description } : {}),
              agentPath
            });
            break;
          case 'task_updated':
            if (
              oarEvent.status === 'completed' ||
              oarEvent.status === 'failed' ||
              oarEvent.status === 'stopped'
            ) {
              out.push({
                seq,
                kind: 'task_lifecycle',
                taskId: oarEvent.taskId,
                status: oarEvent.status,
                ...(oarEvent.error ?? oarEvent.description
                  ? { summary: oarEvent.error ?? oarEvent.description }
                  : {}),
                agentPath
              });
            }
            break;
          case 'task_ended':
            out.push({
              seq,
              kind: 'task_lifecycle',
              taskId: oarEvent.taskId,
              status: oarEvent.status,
              ...(oarEvent.summary ?? oarEvent.output
                ? { summary: oarEvent.summary ?? oarEvent.output }
                : {}),
              agentPath
            });
            break;
          case 'app_request':
            if (rawRecord.kind === 'request' && rawRecord.direction === 'toApp') {
              const nativeBody =
                rawRecord.body.kind === 'native' ? rawRecord.body.native : rawRecord.body;
              const prompt = userQuestionOf(oarEvent.type, nativeBody);
              if (prompt) {
                questionPrompts.set(oarEvent.requestId, prompt);
                out.push({
                  seq,
                  kind: 'user_question',
                  requestId: oarEvent.requestId,
                  questions: prompt.questions,
                  agentPath
                });
              }
            }
            break;
          case 'compaction_started':
            out.push(...compactionProjector.flushPending(seq));
            compactionProjector.clearLastCheckpoint();
            out.push({ seq, kind: 'compaction', phase: 'started', agentPath });
            break;
          case 'compaction_ended':
            if (suppressOpaqueCompactionEnded && oarEvent.outcome === 'completed') {
              // Deferred to Claude compaction projector so plaintext Summary emits once.
              break;
            }
            if (oarEvent.outcome === 'completed') {
              const checkpoint: CompactionCheckpoint = compactionProjector.getLastCheckpoint() ?? {
                summaryText: null,
                visibility: 'encrypted_or_opaque'
              };
              out.push({ seq, kind: 'compaction', phase: 'ended', checkpoint, agentPath });
            } else {
              out.push({ seq, kind: 'compaction', phase: 'ended', agentPath });
            }
            break;
          case 'usage': {
            const currentUsage = currentOarSession.usage();
            const ctx = oarEvent.usage.context;
            const contextUsage =
              ctx !== undefined
                ? ctx.tokens !== null && ctx.contextWindow !== null
                  ? { tokens: ctx.tokens, contextWindow: ctx.contextWindow }
                  : null
                : undefined;
            out.push({
              seq,
              kind: 'usage',
              usage: mapUsageSummary(currentUsage.value),
              ...(contextUsage !== undefined ? { contextUsage } : {}),
              agentPath
            });
            break;
          }
          case 'turn_ended':
            out.push({
              seq,
              kind: 'turn_ended',
              outcome: oarEvent.outcome.kind,
              ...(oarEvent.forkAnchor !== undefined ? { forkAnchor: oarEvent.forkAnchor } : {}),
              ...(oarEvent.outcome.kind === 'failed'
                ? {
                    errorMessage: oarEvent.outcome.reason,
                    failureClass: oarEvent.outcome.failure
                  }
                : {}),
              agentPath
            });
            break;
          case 'control_rejected':
            out.push({
              seq,
              kind: 'warning',
              code: oarEvent.code,
              message: oarEvent.reason,
              agentPath
            });
            break;
          case 'exited':
            if (oarEvent.code !== 0 && oarEvent.code !== null) {
              out.push({
                seq,
                kind: 'warning',
                code: 'runtime_exited',
                message: oarEvent.reason ?? `Runtime exited with code ${oarEvent.code}`,
                agentPath
              });
            }
            break;
          default:
            break;
        }

        return out;
      };

      const projectRawRecord = (
        record: OarRawEvent,
        actions: Map<string, ControlAction | { readonly kind: 'withdraw'; readonly inputId: string }>
      ): RuntimeSessionEvent[] => {
        rememberToRuntimeAction(actions, record);
        const projected: RuntimeSessionEvent[] = [];
        let suppressOpaqueCompactionEnded = false;

        if (record.kind === 'frame') {
          const result = compactionProjector.processFrame(
            record.body.type,
            record.body.native,
            record.agentPath,
            record.seq
          );
          suppressOpaqueCompactionEnded = result.suppressOpaqueCompactionEnded;
          projected.push(...result.emit);
        }

        const oarEvents = eventsOf(record, actions);
        for (const oarEvent of oarEvents) {
          projected.push(...projectOarEvent(oarEvent, record, suppressOpaqueCompactionEnded));
        }

        if (record.kind === 'response') {
          actions.delete(record.requestId);
        }
        return projected;
      };

      const attachListener = (entry: ListenerEntry, target: OarSession, afterSeq: number): void => {
        entry.actions = new Map();
        entry.unsub = target.rawEvents(
          (record) => {
            if (rebinding) return;
            const projected = projectRawRecord(record, entry.actions);
            if (record.seq <= afterSeq) return;
            for (const event of projected) {
              entry.observer(event);
            }
          },
          { sessionId: target.id, afterSeq }
        );
      };

      const detachAllListeners = (): void => {
        for (const entry of listeners) {
          entry.unsub();
          entry.unsub = () => {};
        }
      };

      const rebindSession = (nextSession: OarSession): void => {
        detachAllListeners();
        toolCache.clear();
        questionPrompts.clear();
        compactionProjector.reset();
        currentOarSession = nextSession;
        for (const entry of listeners) {
          attachListener(entry, currentOarSession, -1);
        }
      };

      const reopenOarSession = async (resumeId?: string): Promise<OarSession> => {
        const reopenOptions: OarSessionOptions = {
          ...baseOarOptions,
          ...(resumeId !== undefined ? { resume: resumeId } : {})
        };
        return runtime.session(installation, reopenOptions);
      };

      const driverSession: {
        -readonly [K in keyof DriverSession]: DriverSession[K];
      } = {
        get id(): string {
          return currentOarSession.id;
        },
        runtimeId: mountOpts.runtimeId,
        capabilities: {
          durableQueue: currentOarSession.capabilities.queue.durable,
          attribution: currentOarSession.capabilities.attribution,
          images: currentOarSession.capabilities.images,
          ...(currentOarSession.capabilities.nativeMemory !== undefined
            ? { nativeMemory: currentOarSession.capabilities.nativeMemory }
            : {})
        },

        async prompt(text: string, promptOpts?: SessionInputOptions): Promise<SessionControlOutcome> {
          const res = await currentOarSession.prompt(text, buildInputOptions(promptOpts));
          return res.kind === 'accepted'
            ? { accepted: true }
            : { accepted: false, code: res.code, reason: input.redact(res.reason) };
        },

        async queue(text: string, queueOpts?: SessionInputOptions): Promise<SessionControlOutcome> {
          const res = await currentOarSession.queue(text, buildInputOptions(queueOpts));
          return res.kind === 'accepted'
            ? { accepted: true }
            : { accepted: false, code: res.code, reason: input.redact(res.reason) };
        },

        async deliver(
          text: string,
          deliverOpts?: SessionDeliverOptions
        ): Promise<SessionDeliverOutcome> {
          const base = buildInputOptions(deliverOpts) ?? {};
          const when = deliverOpts?.when ?? 'now';
          const res =
            when === 'interrupt'
              ? await currentOarSession.deliver(text, { ...base, when: 'interrupt', maxWaitMs: 5_000 })
              : await currentOarSession.deliver(text, {
                  ...base,
                  when: when === 'next_turn' ? 'after_turn' : 'now'
                });
          if (res.landed === 'rejected') {
            return {
              accepted: false,
              landed: 'rejected',
              code: res.code,
              reason: input.redact(res.reason)
            };
          }
          return { accepted: true, landed: res.landed };
        },

        async abort(): Promise<SessionControlOutcome> {
          const res = await currentOarSession.abort();
          return res.kind === 'accepted'
            ? { accepted: true }
            : { accepted: false, code: res.code, reason: input.redact(res.reason) };
        },

        async dispose(): Promise<void> {
          emitToListeners(compactionProjector.flushPending(-1));
          detachAllListeners();
          listeners.clear();
          await currentOarSession.dispose();
        },

        events(observer: (event: RuntimeSessionEvent) => void, evOptions?: DriverEventsOptions) {
          const entry: ListenerEntry = {
            observer,
            actions: new Map(),
            unsub: () => {}
          };
          listeners.add(entry);
          attachListener(entry, currentOarSession, evOptions?.afterSeq ?? -1);
          return () => {
            entry.unsub();
            listeners.delete(entry);
          };
        },

        status(): QueryFold<'idle' | 'running'> {
          const fold = currentOarSession.status();
          return { value: fold.value.kind, seq: fold.seq };
        },

        model(): QueryFold<string | null> {
          return currentOarSession.model();
        },

        effort(): QueryFold<string | null> {
          return currentOarSession.effort();
        },

        usage(): QueryFold<RuntimeUsageSummary> {
          const fold = currentOarSession.usage();
          return { value: mapUsageSummary(fold.value), seq: fold.seq };
        },

        contextUsage(): QueryFold<{ readonly tokens: number; readonly contextWindow: number } | null> {
          const fold = currentOarSession.contextUsage();
          const ctx = fold.value;
          if (!ctx || ctx.tokens === null || ctx.contextWindow === null) {
            return { value: null, seq: fold.seq };
          }
          return {
            value: { tokens: ctx.tokens, contextWindow: ctx.contextWindow },
            seq: fold.seq
          };
        }
      };

      // Presence-as-Capability bindings (always dispatch through live `currentOarSession`!)
      if (typeof currentOarSession.steer === 'function') {
        driverSession.steer = async (text: string, steerOpts?: SessionInputOptions) => {
          const fn = currentOarSession.steer;
          if (!fn) {
            return { accepted: false, code: 'unsupported', reason: 'steer unavailable' };
          }
          const res = await fn.call(currentOarSession, text, buildInputOptions(steerOpts));
          return res.kind === 'accepted'
            ? { accepted: true }
            : { accepted: false, code: res.code, reason: input.redact(res.reason) };
        };
      }

      if (typeof currentOarSession.withdraw === 'function') {
        driverSession.withdraw = async (inputId: string) => {
          const fn = currentOarSession.withdraw;
          if (!fn) {
            return { accepted: false, code: 'unsupported', reason: 'withdraw unavailable' };
          }
          const res = await fn.call(currentOarSession, inputId);
          return res.kind === 'accepted'
            ? { accepted: true }
            : { accepted: false, code: res.code, reason: input.redact(res.reason) };
        };
      }

      if (typeof currentOarSession.stopTask === 'function') {
        driverSession.stopTask = async (taskId: string) => {
          const fn = currentOarSession.stopTask;
          if (!fn) {
            return { accepted: false, code: 'unsupported', reason: 'stopTask unavailable' };
          }
          const res = await fn.call(currentOarSession, taskId);
          return res.kind === 'accepted'
            ? { accepted: true }
            : { accepted: false, code: res.code, reason: input.redact(res.reason) };
        };
      }

      if (typeof currentOarSession.compact === 'function') {
        driverSession.compact = async (compactOptions?: {
          readonly timeoutMs?: number;
          readonly signal?: AbortSignal;
        }): Promise<SessionCompactionOutcome> => {
          const fn = currentOarSession.compact;
          if (!fn) {
            return { accepted: false, reason: 'compact unavailable' };
          }
          compactionProjector.clearLastCheckpoint();
          const res = await fn.call(currentOarSession, compactOptions);
          emitToListeners(compactionProjector.flushPending(-1));
          if (res.kind === 'completed') {
            return {
              accepted: true,
              checkpoint: compactionProjector.getLastCheckpoint() ?? {
                summaryText: null,
                visibility: 'encrypted_or_opaque'
              }
            };
          }
          if (res.kind === 'aborted') {
            return { accepted: false, reason: 'Compaction aborted' };
          }
          return {
            accepted: false,
            reason: input.redact(res.reason)
          };
        };
      }

      if (mountOpts.runtimeId === 'codex' && installation.via === 'executable') {
        const codexCommand = installation.command;
        driverSession.injectHistory = async (
          items: readonly HistoryInjectionItem[]
        ): Promise<HistoryInjectionResult> => {
          if (currentOarSession.status().value.kind === 'running') {
            throw new RuntimeError('session_busy', 'Cannot inject history while a turn is running');
          }

          const existingFile =
            (await currentOarSession.nativeSessionFile?.().catch(() => null)) ?? null;
          if (items.length === 0) {
            return {
              supported: true,
              injectedCount: 0,
              threadId: currentOarSession.id,
              nativeSessionFile: existingFile
            };
          }

          const hasRollout = Boolean(existingFile && fs.existsSync(existingFile));
          const previousId = currentOarSession.id;

          rebinding = true;
          detachAllListeners();
          try {
            await currentOarSession.dispose();
          } catch (err) {
            rebinding = false;
            throw err;
          }

          let injected: HistoryInjectionResult;
          try {
            injected = await injectCodexHistory({
              codexCommand,
              cwd: mountOpts.cwd,
              env: input.env,
              threadId: hasRollout ? previousId : undefined,
              items,
              nativeSessionFile: hasRollout ? existingFile : null,
              timeoutMs: options.codexInjectHistoryTimeoutMs,
              redact: input.redact
            });
          } catch (err) {
            try {
              const recovered = await reopenOarSession(hasRollout ? previousId : undefined);
              rebindSession(recovered);
            } catch {
              // Preserve the primary injection error.
            } finally {
              rebinding = false;
            }
            throw err;
          }

          const targetResumeId =
            injected.supported && injected.threadId
              ? injected.threadId
              : hasRollout
                ? previousId
                : undefined;

          try {
            const nextSession = await reopenOarSession(targetResumeId);
            rebindSession(nextSession);
          } finally {
            rebinding = false;
          }

          const resolvedFile =
            injected.nativeSessionFile ??
            (await currentOarSession.nativeSessionFile?.().catch(() => null)) ??
            null;

          return {
            ...injected,
            threadId: injected.threadId ?? currentOarSession.id,
            nativeSessionFile: resolvedFile
          };
        };
      }

      if (typeof currentOarSession.answerQuestion === 'function') {
        driverSession.answerQuestion = async (
          requestId: string,
          answers: Readonly<Record<string, string | readonly string[]>>
        ) => {
          const fn = currentOarSession.answerQuestion;
          if (!fn) {
            throw new RuntimeError('unsupported', 'answerQuestion unavailable');
          }
          const prompt = questionPrompts.get(requestId);
          const mapped: Record<
            string,
            { readonly selected?: readonly string[]; readonly text?: string }
          > = {};
          for (const [qId, value] of Object.entries(answers)) {
            if (Array.isArray(value)) {
              mapped[qId] = { selected: value };
            } else if (typeof value === 'string') {
              const item = prompt?.questions.find((q) => q.id === qId);
              const matchesOption = item?.options?.some((opt) => opt.label === value) ?? false;
              mapped[qId] = matchesOption ? { selected: [value] } : { text: value };
            }
          }
          const outcome = await fn.call(currentOarSession, requestId, {
            kind: 'answered',
            answers: mapped
          });
          if (outcome.kind === 'rejected') {
            throw new RuntimeError(outcome.code, input.redact(outcome.reason));
          }
          questionPrompts.delete(requestId);
        };
      }

      if (
        typeof currentOarSession.nativeSessionFile === 'function' ||
        (mountOpts.runtimeId === 'codex' && installation.via === 'executable')
      ) {
        driverSession.nativeSessionFile = async () =>
          (await currentOarSession.nativeSessionFile?.()) ?? null;
      }

      if (typeof currentOarSession.resources === 'function') {
        driverSession.resources = async () => (await currentOarSession.resources?.()) ?? null;
      }

      const nativeSideQuestion =
        typeof runtime.sideQuestion === 'function' ? runtime.sideQuestion : undefined;
      if (nativeSideQuestion) {
        driverSession.askSideQuestion = async (
          sideInput: SideQuestionInput
        ): Promise<SideQuestionOutcome> => {
          try {
            const result = await nativeSideQuestion.call(runtime, installation, {
              sessionId: currentOarSession.id,
              cwd: mountOpts.cwd,
              question: sideInput.question,
              env: input.env,
              ...(sideInput.model ?? mountOpts.model
                ? { model: sideInput.model ?? mountOpts.model }
                : {}),
              ...(sideInput.timeoutMs !== undefined
                ? { timeoutMs: sideInput.timeoutMs }
                : {}),
              ...(sideInput.signal ? { signal: sideInput.signal } : {})
            });
            if (result.kind === 'ok') {
              return {
                ok: true,
                answer: input.redact(result.answer),
                ...(result.usage ? { usage: mapTokenTotals(result.usage) } : {}),
                mechanism: 'native_fork'
              };
            }
            return {
              ok: false,
              ...(result.reason !== undefined ? { reason: input.redact(result.reason) } : {}),
              ...(result.usage ? { usage: mapTokenTotals(result.usage) } : {}),
              mechanism: 'native_fork'
            };
          } catch (err) {
            throw new RuntimeError(
              'side_question_failed',
              input.redact(err instanceof Error ? err.message : String(err)),
              { cause: err }
            );
          }
        };
      }

      return driverSession;
    }
  };
}

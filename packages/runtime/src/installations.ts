import { randomUUID } from 'node:crypto';
import path from 'node:path';

import {
  installedSessionCapabilities,
  type AvailableInstallation,
  type SessionCapabilityDeclaration
} from '@botiverse/oar/capabilities';
import type { Runtime } from '@botiverse/oar';
import { antigravityRuntime } from '@botiverse/oar/runtimes/antigravity';
import { bottegaRuntime } from '@botiverse/oar/runtimes/bottega';
import { claudeRuntime } from '@botiverse/oar/runtimes/claude';
import { codebuddyRuntime } from '@botiverse/oar/runtimes/codebuddy';
import { codexRuntime } from '@botiverse/oar/runtimes/codex';
import { createCursorRuntime } from '@botiverse/oar/runtimes/cursor';
import { devinRuntime } from '@botiverse/oar/runtimes/devin';
import { dshRuntime } from '@botiverse/oar/runtimes/dsh';
import { factoryRuntime } from '@botiverse/oar/runtimes/factory';
import { grokRuntime } from '@botiverse/oar/runtimes/grok';
import { kimiRuntime } from '@botiverse/oar/runtimes/kimi';
import { opencodeRuntime } from '@botiverse/oar/runtimes/opencode';
import { createPiRuntime } from '@botiverse/oar/runtimes/pi';
import { qoderRuntime } from '@botiverse/oar/runtimes/qoder';
import { qwenRuntime } from '@botiverse/oar/runtimes/qwen';

import type {
  CapabilitySupport,
  ExecutionPermissionMode,
  RegisterInstallationRequest,
  RuntimeAuthorizer,
  RuntimeDiscoveryService,
  RuntimeInstallation,
  RuntimeInstallationRegistry,
  RuntimeSyncOptions,
  RuntimeSyncResult,
  RuntimeSyncWarning,
  Uuid
} from './contracts.js';
import { RuntimeModuleError } from './errors.js';
import { trustedNodeProbeEnvironment } from './host-node-path.js';
import {
  createDefaultOarRuntimeAdapter,
  type OarRuntimeAdapter
} from './oar/adapter.js';
import {
  compareSemver,
  evaluateOarVersionFloor,
  getOarRuntimeCatalogEntry,
  isOarRuntimeKind,
  normalizeRuntimeVersion,
  parseSemver,
  stripLeadingV,
  type OarRuntimeKind,
  type OarVersionCheckFailure
} from './oar/catalog.js';
import { RuntimeStore } from './store.js';

function capability(
  status: CapabilitySupport['status'],
  reasonCode: string,
  constraints: Readonly<Record<string, unknown>> = {}
): CapabilitySupport {
  return { status, reasonCode, constraints };
}

export function interactiveTerminalCapabilityFor(
  kind: string,
  backendAvailable: boolean
): CapabilitySupport {
  if (kind === 'codex') {
    return backendAvailable
      ? capability('supported', 'codex_interactive_herdr_core', {
          backend: 'herdr-core',
          requiresNoDaemon: true
        })
      : capability('unsupported', 'interactive_terminal_backend_unavailable');
  }
  return capability('unsupported', 'protocol_adapter_no_pty');
}

const STATIC_OAR_RUNTIMES: Readonly<Record<Exclude<OarRuntimeKind, 'pi'>, Runtime>> = {
  opencode: opencodeRuntime,
  codex: codexRuntime,
  claude: claudeRuntime,
  antigravity: antigravityRuntime,
  kimi: kimiRuntime,
  grok: grokRuntime,
  qwen: qwenRuntime,
  dsh: dshRuntime,
  factory: factoryRuntime,
  qoder: qoderRuntime,
  codebuddy: codebuddyRuntime,
  devin: devinRuntime,
  bottega: bottegaRuntime
};

let cachedCursorSubprocessRuntime: Runtime | undefined;

function getStaticCursorSubprocessRuntime(): Runtime {
  cachedCursorSubprocessRuntime ??= createCursorRuntime({
    execution: 'subprocess',
    sdkModule: '@cursor/sdk'
  });
  return cachedCursorSubprocessRuntime;
}

/**
 * Pure synchronous in-memory capability computation derived directly from pinned
 * `@botiverse/oar@0.143.0` runtime definitions (zero subprocesses, zero I/O).
 * Supports all 14 CLI runtimes plus legacy `'cursor'` rows (`R2-12`).
 */
function staticSessionCapabilitiesForInstallation(
  kind: OarRuntimeKind | 'cursor',
  executablePath: string,
  version: string
): SessionCapabilityDeclaration {
  const available: AvailableInstallation = {
    kind: 'available',
    via: 'executable',
    command: executablePath,
    version: stripLeadingV(version)
  };
  if (kind === 'cursor') {
    return installedSessionCapabilities(getStaticCursorSubprocessRuntime(), available);
  }
  if (kind === 'pi') {
    const piSubprocessRuntime = createPiRuntime({
      execution: 'subprocess',
      command: executablePath,
      projectTrusted: false,
      allowProjectPackageInstall: false
    });
    return installedSessionCapabilities(piSubprocessRuntime, available);
  }
  return installedSessionCapabilities(STATIC_OAR_RUNTIMES[kind], available);
}

function refreshHistoricalPlanCapability(
  installation: RuntimeInstallation
): RuntimeInstallation {
  if (installation.kind !== 'opencode' && installation.kind !== 'pi') return installation;
  const current = installation.capabilities.permissionModes;
  if (current?.status !== 'supported') return installation;
  const modes = current.constraints.supportedModes;
  if (Array.isArray(modes) && modes.includes('plan')) return installation;
  const staticCaps = staticSessionCapabilitiesForInstallation(
    installation.kind,
    installation.executablePath,
    installation.version
  );
  return {
    ...installation,
    capabilities: {
      ...installation.capabilities,
      permissionModes: permissionModesForOar(installation.kind, staticCaps)
    }
  };
}

/**
 * Smoothly upgrades persisted OAR-1 installation rows carrying the transitional
 * `oar_session_pending_cutover` marker to truthful OAR-2 capabilities using the
 * exact pinned OAR capability declarations without spawning subprocesses, while
 * strictly preserving `pi_sdk_dependency_missing` and `evaluateOarVersionFloor`
 * rejection gates (`R1-17`, `R2-12`).
 */
export function upgradeTransitionalOarCapabilities(
  installation: RuntimeInstallation
): RuntimeInstallation {
  const hasPendingCutover = Object.values(installation.capabilities).some(
    (entry) => entry?.reasonCode === 'oar_session_pending_cutover'
  );
  if (!hasPendingCutover) {
    const normalized = stripUnsupportedBuilderReadOnly(
      installation.kind,
      installation.capabilities
    );
    return refreshHistoricalPlanCapability(
      normalized === installation.capabilities
        ? installation
        : { ...installation, capabilities: normalized }
    );
  }
  if (!isOarRuntimeKind(installation.kind) && installation.kind !== 'cursor') {
    return installation;
  }

  const hasSdkMissing = Object.values(installation.capabilities).some(
    (entry) => entry?.reasonCode === 'pi_sdk_dependency_missing'
  );
  if (hasSdkMissing) return installation;

  const versionFailure =
    installation.kind === 'cursor'
      ? null
      : evaluateOarVersionFloor(installation.kind, installation.version);
  const upgraded = capabilitiesFromOar(
    installation.kind,
    versionFailure === null
      ? staticSessionCapabilitiesForInstallation(
          installation.kind,
          installation.executablePath,
          installation.version
        )
      : {},
    versionFailure,
    false
  );
  return refreshHistoricalPlanCapability({
    ...installation,
    capabilities: {
      ...upgraded,
      ...(installation.capabilities.interactiveTerminal === undefined
        ? {}
        : { interactiveTerminal: installation.capabilities.interactiveTerminal })
    }
  });
}

export const BUILDER_READONLY_KINDS: ReadonlySet<string> = new Set([
  'claude',
  'codex',
  'opencode',
  'antigravity',
  'pi',
  'dsh'
]);

function stripUnsupportedBuilderReadOnly(
  kind: string,
  capabilities: RuntimeInstallation['capabilities']
): RuntimeInstallation['capabilities'] {
  const execution = capabilities.execution;
  if (BUILDER_READONLY_KINDS.has(kind) || execution?.constraints?.builderReadOnly === undefined) {
    return capabilities;
  }
  const restConstraints = { ...execution.constraints };
  delete restConstraints.builderReadOnly;
  return {
    ...capabilities,
    execution: {
      ...execution,
      constraints: restConstraints
    }
  };
}

function withBuilderReadOnlyConstraint(
  kind: string,
  capabilities: RuntimeInstallation['capabilities'],
  options?: { readonly addClaudeIfMissing?: boolean }
): RuntimeInstallation['capabilities'] {
  const stripped = stripUnsupportedBuilderReadOnly(kind, capabilities);
  if (!BUILDER_READONLY_KINDS.has(kind)) {
    return stripped;
  }
  if (kind === 'claude' && options?.addClaudeIfMissing === false) {
    return stripped;
  }
  const execution = stripped.execution;
  if (execution?.status !== 'supported' || execution.constraints?.builderReadOnly === true) {
    return stripped;
  }
  if (kind === 'claude') {
    const staticCaps = staticSessionCapabilitiesForInstallation('claude', '/usr/bin/claude', '2.0.0');
    if (staticCaps.refusedSessionOptions?.userConfiguration !== undefined) {
      return stripped;
    }
  }
  return {
    ...stripped,
    execution: {
      ...execution,
      constraints: {
        ...execution.constraints,
        builderReadOnly: true
      }
    }
  };
}

function withMissingDsxCapabilities(
  kind: string,
  executablePath: string,
  version: string,
  capabilities: RuntimeInstallation['capabilities']
): RuntimeInstallation['capabilities'] {
  if (
    (capabilities.permissionModes !== undefined && capabilities.manualCompaction !== undefined) ||
    (!isOarRuntimeKind(kind) && kind !== 'cursor')
  ) {
    return capabilities;
  }
  const execution = capabilities.execution;
  if (execution?.status !== 'supported') {
    const reasonCode = execution?.reasonCode ?? 'runtime_unavailable';
    const constraints = execution?.constraints ?? {};
    return {
      ...capabilities,
      ...(capabilities.permissionModes === undefined
        ? { permissionModes: capability('unsupported', reasonCode, constraints) }
        : {}),
      ...(capabilities.manualCompaction === undefined
        ? { manualCompaction: capability('unsupported', reasonCode, constraints) }
        : {})
    };
  }
  const staticCaps = staticSessionCapabilitiesForInstallation(kind, executablePath, version);
  return {
    ...capabilities,
    ...(capabilities.permissionModes === undefined
      ? { permissionModes: permissionModesForOar(kind, staticCaps) }
      : {}),
    ...(capabilities.manualCompaction === undefined
      ? { manualCompaction: manualCompactionForOar(staticCaps) }
      : {})
  };
}

export function projectInteractiveTerminalCapability(
  installation: RuntimeInstallation,
  backendAvailable: boolean,
  options?: { readonly addClaudeIfMissing?: boolean }
): RuntimeInstallation {
  const normalized = upgradeTransitionalOarCapabilities(installation);
  const catalog = getOarRuntimeCatalogEntry(normalized.kind);
  const withTerminal = {
    ...normalized.capabilities,
    interactiveTerminal: interactiveTerminalCapabilityFor(normalized.kind, backendAvailable)
  };
  const capabilities = withMissingDsxCapabilities(
    normalized.kind,
    normalized.executablePath,
    normalized.version,
    withBuilderReadOnlyConstraint(normalized.kind, withTerminal, options)
  );
  return {
    ...normalized,
    ...(catalog === undefined ? {} : { brand: catalog.brand }),
    ...(catalog?.suggestedMinVersion === undefined
      ? {}
      : { suggestedMinVersion: catalog.suggestedMinVersion }),
    capabilities
  };
}

export interface InstallationRegistryOptions {
  readonly store: RuntimeStore;
  readonly discovery?: RuntimeDiscoveryService;
  readonly authorizer?: RuntimeAuthorizer;
  readonly probeVersion?: (executablePath: string, kind?: string) => Promise<string>;
  readonly oarAdapter?: OarRuntimeAdapter;
  readonly idFactory?: () => string;
  readonly now?: () => string;
  readonly interactiveTerminalAvailable?: () => boolean;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const GLOBAL_INSTALLATION_SCOPE_ID = '00000000-0000-4000-8000-000000000000';
const DEFAULT_SYNC_CONCURRENCY = 4;
const MAX_SYNC_CONCURRENCY = 16;

const FAIL_CLOSED_INSTALLATION_AUTHORIZER: RuntimeAuthorizer = {
  authorize() {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'Runtime installation mutation is not authorized for this caller.',
      'runtime_preparation_denied'
    );
  }
};

function compareSemverDescending(leftVersion: string, rightVersion: string): number {
  const left = leftVersion.trim().replace(/^V/, 'v');
  const right = rightVersion.trim().replace(/^V/, 'v');
  const cmp = compareSemver(left, right);
  if (cmp !== null) return -cmp;
  const leftValid = parseSemver(left) !== null;
  const rightValid = parseSemver(right) !== null;
  if (leftValid === rightValid) return 0;
  return leftValid ? -1 : 1;
}

function installationOriginTier(executablePath: string): number {
  const normalized = executablePath.replace(/\\/g, '/');
  // Tier 1: Desktop application embedded binaries
  if (
    normalized.includes('.app/Contents/') ||
    normalized.startsWith('/Applications/') ||
    normalized.includes('/Application Support/Claude/')
  ) {
    return 1;
  }
  // Tier 2: Node version managers and package-manager global bins
  if (
    /\/(?:\.nvm|\.fnm|\.volta|\.asdf|\.mise|\.nodenv|\.n|\.npm-global|\.bun)\//.test(normalized) ||
    normalized.includes('/pnpm/') ||
    normalized.includes('/.local/share/pnpm/')
  ) {
    return 2;
  }
  // Tier 3: Homebrew, system paths, official standalone installers, user local bin
  return 3;
}

function compareIsoDescending(left: string, right: string): number {
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  const leftValid = Number.isFinite(leftMs);
  const rightValid = Number.isFinite(rightMs);
  if (leftValid && rightValid && rightMs !== leftMs) return rightMs - leftMs;
  if (leftValid !== rightValid) return leftValid ? -1 : 1;
  if (left === right) return 0;
  return right < left ? -1 : 1;
}

/**
 * Deterministic preferred installation selector for a runtime brand (`kind`).
 * Order: explicit pinned `runtimeId` > execution supported > semver descending
 * (stable over prerelease) > installation origin tier (Homebrew/system >
 * version managers > desktop-embedded) > newest `registeredAt` > `executablePath`
 * > `runtimeId`.
 */
export function resolvePreferredRuntimeInstallation(
  kind: string,
  installations: readonly RuntimeInstallation[],
  pinnedRuntimeId?: Uuid
): RuntimeInstallation | undefined {
  const matching = installations.filter((item) => item.kind === kind);
  if (matching.length === 0) return undefined;
  if (pinnedRuntimeId !== undefined) {
    const pinned = matching.find((item) => item.runtimeId === pinnedRuntimeId);
    if (pinned !== undefined) return pinned;
  }
  const sorted = [...matching].sort((left, right) => {
    const leftSupported = left.capabilities.execution?.status === 'supported' ? 1 : 0;
    const rightSupported = right.capabilities.execution?.status === 'supported' ? 1 : 0;
    if (rightSupported !== leftSupported) return rightSupported - leftSupported;
    const semverDiff = compareSemverDescending(left.version, right.version);
    if (semverDiff !== 0) return semverDiff;
    const tierDiff =
      installationOriginTier(right.executablePath) - installationOriginTier(left.executablePath);
    if (tierDiff !== 0) return tierDiff;
    const regDiff = compareIsoDescending(left.registeredAt, right.registeredAt);
    if (regDiff !== 0) return regDiff;
    if (left.executablePath !== right.executablePath) {
      return left.executablePath < right.executablePath ? -1 : 1;
    }
    if (left.runtimeId !== right.runtimeId) {
      return left.runtimeId < right.runtimeId ? -1 : 1;
    }
    return 0;
  });
  return sorted[0];
}

export function permissionModesForOar(
  kind: OarRuntimeKind | 'cursor',
  sessionCaps: SessionCapabilityDeclaration
): CapabilitySupport {
  const refused = sessionCaps.refusedSessionOptions ?? {};
  let supportedModes: readonly ExecutionPermissionMode[];
  if (kind === 'codex') {
    supportedModes = [
      'full-access',
      ...(refused.nativePermissions === undefined && refused.launchArgs === undefined
        ? (['auto'] as const)
        : []),
      'accept-edits',
      'plan',
      ...(refused.nativePermissions === undefined ? (['inherit'] as const) : [])
    ];
  } else if (kind === 'claude') {
    supportedModes = [
      'full-access',
      ...(refused.launchArgs === undefined
        ? ([
            'auto',
            'accept-edits',
            ...(refused.disallowedTools === undefined ? (['plan'] as const) : [])
          ] as const)
        : [])
    ];
  } else if (kind === 'opencode') {
    supportedModes = [
      'full-access',
      ...(refused.env === undefined ? (['plan'] as const) : [])
    ];
  } else if (kind === 'antigravity' || kind === 'pi') {
    supportedModes = [
      'full-access',
      ...(refused.disallowedTools === undefined ? (['plan'] as const) : [])
    ];
  } else {
    supportedModes = ['full-access'];
  }
  return capability('supported', 'oar-permission-modes', {
    supportedModes,
    defaultMode: 'full-access'
  });
}

export function manualCompactionForOar(
  sessionCaps: SessionCapabilityDeclaration
): CapabilitySupport {
  const manual = sessionCaps.manualCompaction;
  if (manual?.kind === 'supported') {
    return capability('supported', 'oar-manual-compaction', { activeTurn: manual.activeTurn });
  }
  if (manual?.kind === 'unsupported') {
    return capability('unsupported', 'compaction_unsupported', { reason: manual.reason });
  }
  return capability('unsupported', 'compaction_unsupported');
}

export function readSessionContextUsage(session: {
  readonly contextUsage?: () => {
    readonly value: {
      readonly tokens: number | null;
      readonly contextWindow: number | null;
    } | null;
  };
}): {
  readonly contextTokens?: number;
  readonly contextWindow?: number;
} | undefined {
  if (typeof session.contextUsage !== 'function') return undefined;
  try {
    const value = session.contextUsage()?.value;
    if (!value) return undefined;
    const contextTokens =
      typeof value.tokens === 'number' && Number.isFinite(value.tokens) ? value.tokens : undefined;
    const contextWindow =
      typeof value.contextWindow === 'number' && Number.isFinite(value.contextWindow)
        ? value.contextWindow
        : undefined;
    if (contextTokens === undefined && contextWindow === undefined) return undefined;
    return {
      ...(contextTokens === undefined ? {} : { contextTokens }),
      ...(contextWindow === undefined ? {} : { contextWindow })
    };
  } catch {
    return undefined;
  }
}

function capabilitiesFromOar(
  kind: OarRuntimeKind | 'cursor',
  sessionCaps: SessionCapabilityDeclaration,
  versionFailure: OarVersionCheckFailure | null,
  sdkDependencyMissing: boolean
): RuntimeInstallation['capabilities'] {
  if (versionFailure !== null) {
    const constraints = { requiredVersion: versionFailure.requiredVersion };
    return {
      version: capability('supported', 'version-probed'),
      metadata: capability('unsupported', versionFailure.reasonCode, constraints),
      session: capability('unsupported', versionFailure.reasonCode, constraints),
      move: capability('unsupported', versionFailure.reasonCode, constraints),
      execution: capability('unsupported', versionFailure.reasonCode, constraints),
      approvals: capability('unsupported', 'oar_noninteractive_permissions'),
      resources: capability('unsupported', versionFailure.reasonCode, constraints),
      permissionModes: capability('unsupported', versionFailure.reasonCode, constraints),
      manualCompaction: capability('unsupported', versionFailure.reasonCode, constraints)
    };
  }

  if (sdkDependencyMissing) {
    return {
      version: capability('supported', 'version-probed'),
      metadata: capability('unsupported', 'pi_sdk_dependency_missing'),
      session: capability('unsupported', 'pi_sdk_dependency_missing'),
      move: capability('unsupported', 'pi_sdk_dependency_missing'),
      execution: capability('unsupported', 'pi_sdk_dependency_missing'),
      approvals: capability('unsupported', 'oar_noninteractive_permissions'),
      resources: capability('unsupported', 'pi_sdk_dependency_missing'),
      permissionModes: capability('unsupported', 'pi_sdk_dependency_missing'),
      manualCompaction: capability('unsupported', 'pi_sdk_dependency_missing')
    };
  }

  const catalog = getOarRuntimeCatalogEntry(kind);
  const mcpTransports = sessionCaps.mcpTransports ?? [];
  const hasMcpTransports = mcpTransports.length > 0;
  const executionConstraints: Record<string, unknown> = {
    ...(sessionCaps.steer === undefined ? {} : { steer: sessionCaps.steer }),
    ...(sessionCaps.images === undefined ? {} : { images: sessionCaps.images }),
    ...(BUILDER_READONLY_KINDS.has(kind) &&
    (kind !== 'claude' || sessionCaps.refusedSessionOptions?.userConfiguration === undefined)
      ? { builderReadOnly: true }
      : {})
  };
  const resourceConstraints: Record<string, unknown> = hasMcpTransports
    ? {
        mcpTransports: [...mcpTransports],
        ...(sessionCaps.refusedSessionOptions?.mcpServerCredentials === undefined
          ? {}
          : { mcpServerCredentialsRefused: true }),
        ...(sessionCaps.refusedSessionOptions?.appendSystemPrompt === undefined
          ? {}
          : { appendSystemPromptRefused: true })
      }
    : {};

  return {
    version: capability('supported', 'version-probed'),
    metadata: capability('supported', 'oar-native-metadata'),
    session: capability('supported', 'oar-session'),
    move: catalog?.supportsCrossCwdResume
      ? capability('supported', 'oar_cross_cwd_resume')
      : capability('unsupported', 'oar_resume_cwd_unsupported'),
    execution: capability('supported', 'oar-execution', executionConstraints),
    approvals: capability('unsupported', 'oar_noninteractive_permissions'),
    resources: hasMcpTransports
      ? capability('supported', 'oar_mcp_transports', resourceConstraints)
      : capability('unsupported', 'oar_mcp_transports_unsupported'),
    permissionModes: permissionModesForOar(kind, sessionCaps),
    manualCompaction: manualCompactionForOar(sessionCaps)
  };
}

interface ProbedInstallation {
  readonly version: string;
  readonly versionFailure: OarVersionCheckFailure | null;
  readonly sdkDependencyMissing: boolean;
}

export class OpenCodeInstallationRegistry implements RuntimeInstallationRegistry {
  readonly #store: RuntimeStore;
  readonly #discovery: RuntimeDiscoveryService | undefined;
  readonly #authorizer: RuntimeAuthorizer;
  readonly #probeVersion: ((executablePath: string, kind?: string) => Promise<string>) | undefined;
  readonly #oarAdapter: OarRuntimeAdapter;
  readonly #hasCustomOarAdapter: boolean;
  readonly #idFactory: () => string;
  readonly #now: () => string;
  readonly #interactiveTerminalAvailable: () => boolean;
  #closing = false;
  #inFlightSync: Promise<RuntimeSyncResult> | undefined;

  constructor(options: InstallationRegistryOptions) {
    this.#store = options.store;
    this.#discovery = options.discovery;
    this.#authorizer = options.authorizer ?? FAIL_CLOSED_INSTALLATION_AUTHORIZER;
    this.#probeVersion = options.probeVersion;
    this.#hasCustomOarAdapter = options.oarAdapter !== undefined;
    this.#oarAdapter = options.oarAdapter ?? createDefaultOarRuntimeAdapter();
    this.#idFactory = options.idFactory ?? randomUUID;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#interactiveTerminalAvailable = options.interactiveTerminalAvailable ?? (() => false);
  }

  #assertOpen(): void {
    if (this.#closing) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The runtime installation registry is closing.',
        'runtime_closed'
      );
    }
  }

  #project(installation: RuntimeInstallation): RuntimeInstallation {
    return projectInteractiveTerminalCapability(
      installation,
      this.#interactiveTerminalAvailable(),
      { addClaudeIfMissing: !this.#hasCustomOarAdapter }
    );
  }

  async #probe(executablePath: string, kind: OarRuntimeKind): Promise<ProbedInstallation> {
    if (this.#probeVersion !== undefined) {
      let version: string;
      try {
        version = await this.#probeVersion(executablePath, kind);
      } catch (error) {
        if (error instanceof RuntimeModuleError) throw error;
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Could not probe the runtime at '${executablePath}'.`,
          'installation_probe_failed'
        );
      }
      if (!/^v\d+\.\d+\.\d+/.test(version)) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The executable did not report a usable version.',
          'installation_version_invalid'
        );
      }
      return {
        version,
        versionFailure: evaluateOarVersionFloor(kind, version),
        sdkDependencyMissing: false
      };
    }

    let snapshot;
    try {
      snapshot = await this.#oarAdapter.probeInstallation(
        kind,
        executablePath,
        trustedNodeProbeEnvironment()
      );
    } catch (error) {
      if (error instanceof RuntimeModuleError) throw error;
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Could not probe the runtime at '${executablePath}': ${
          error instanceof Error ? error.message : String(error)
        }`,
        'installation_probe_failed'
      );
    }

    if (snapshot.kind === 'available') {
      if (snapshot.via !== 'executable') {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Runtime '${kind}' did not resolve to the selected executable '${executablePath}'.`,
          'installation_probe_failed'
        );
      }
      const normalized =
        snapshot.version === undefined ? undefined : normalizeRuntimeVersion(snapshot.version);
      if (normalized === undefined) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The executable did not report a usable version.',
          'installation_version_invalid'
        );
      }
      return {
        version: normalized,
        versionFailure: evaluateOarVersionFloor(kind, normalized),
        sdkDependencyMissing: snapshot.sdkDependencyMissing === true
      };
    }

    if (snapshot.kind === 'unsupported') {
      if (snapshot.code === 'version_unsupported') {
        const normalized =
          snapshot.installedVersion === undefined
            ? undefined
            : normalizeRuntimeVersion(snapshot.installedVersion);
        if (normalized === undefined) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            snapshot.reason,
            'installation_version_invalid'
          );
        }
        return {
          version: normalized,
          versionFailure: {
            reasonCode: `${kind}_version_unsupported`,
            requiredVersion: snapshot.requiredVersion ?? getOarRuntimeCatalogEntry(kind)?.minVersion ?? 'supported',
            reason: snapshot.reason
          },
          sdkDependencyMissing: false
        };
      }
      if (snapshot.code === 'unrecognized_executable') {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          snapshot.reason,
          'unrecognized_executable'
        );
      }
      throw new RuntimeModuleError(
        'runtime_unavailable',
        snapshot.reason,
        'installation_probe_failed'
      );
    }

    throw new RuntimeModuleError(
      'runtime_unavailable',
      `Could not find or verify the '${kind}' runtime at '${executablePath}'.`,
      'installation_probe_failed'
    );
  }

  async #capabilitiesFor(
    kind: OarRuntimeKind,
    executablePath: string,
    version: string,
    versionFailure: OarVersionCheckFailure | null,
    sdkDependencyMissing: boolean
  ): Promise<RuntimeInstallation['capabilities']> {
    let sessionCaps: SessionCapabilityDeclaration = {};
    if (versionFailure === null && !sdkDependencyMissing) {
      const available: AvailableInstallation = {
        kind: 'available',
        via: 'executable',
        command: executablePath,
        version: stripLeadingV(version)
      };
      sessionCaps = await this.#oarAdapter.sessionCapabilities(kind, available);
    }
    return {
      ...capabilitiesFromOar(kind, sessionCaps, versionFailure, sdkDependencyMissing),
      interactiveTerminal: interactiveTerminalCapabilityFor(
        kind,
        this.#interactiveTerminalAvailable()
      )
    };
  }

  async list(): Promise<readonly RuntimeInstallation[]> {
    return this.#store.listInstallations().map((item) => this.#project(item));
  }

  async register(request: RegisterInstallationRequest): Promise<RuntimeInstallation> {
    this.#assertOpen();
    if (!path.isAbsolute(request.executablePath)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'An explicit absolute executable path is required.',
        'invalid_executable_path'
      );
    }
    const executablePath = path.resolve(request.executablePath);
    const kind = request.kind?.trim() || 'opencode';
    if (!isOarRuntimeKind(kind)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime kind '${kind}' is not supported by this build.`,
        'unsupported_runtime_kind'
      );
    }
    const existing = this.#store.findInstallationByPath(executablePath);
    if (existing !== undefined && existing.kind !== kind) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `The executable at '${executablePath}' is already registered as '${existing.kind}'.`,
        'runtime_kind_conflict'
      );
    }
    // An explicit register is also the re-check point for a same-path upgrade.
    // Never return a cached version as if it had just been probed.
    const { version, versionFailure, sdkDependencyMissing } = await this.#probe(executablePath, kind);
    this.#assertOpen();
    const capabilities = await this.#capabilitiesFor(
      kind,
      executablePath,
      version,
      versionFailure,
      sdkDependencyMissing
    );
    this.#assertOpen();
    // Re-converge synchronously by canonical executablePath inside a SQLite
    // transaction so concurrent syncDiscovered() and manual register() calls
    // never insert duplicate runtimeIds for the same executablePath.
    const upserted = this.#store.upsertInstallationByPath({
      runtimeId: this.#idFactory(),
      kind,
      executablePath,
      version,
      capabilities,
      registeredAt: this.#now()
    });
    if ('conflictKind' in upserted) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `The executable at '${executablePath}' is already registered as '${upserted.conflictKind}'.`,
        'runtime_kind_conflict'
      );
    }
    return this.#project(upserted.installation);
  }

  async describe(runtimeId: string): Promise<RuntimeInstallation> {
    const installation = this.#store.getInstallation(runtimeId);
    if (!installation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        `Runtime installation '${runtimeId}' is not registered.`,
        'runtime_not_registered'
      );
    }
    return this.#project(installation);
  }

  async syncDiscovered(options?: RuntimeSyncOptions): Promise<RuntimeSyncResult> {
    this.#assertOpen();
    this.#authorizer.authorize('register_installation', {
      actor: 'local-owner',
      scopeId: GLOBAL_INSTALLATION_SCOPE_ID
    });
    const rawConcurrency = options?.concurrency ?? DEFAULT_SYNC_CONCURRENCY;
    if (
      !Number.isInteger(rawConcurrency) ||
      rawConcurrency < 1 ||
      rawConcurrency > MAX_SYNC_CONCURRENCY
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `'concurrency' must be an integer between 1 and ${MAX_SYNC_CONCURRENCY}.`,
        'invalid_request'
      );
    }
    if (this.#discovery === undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Runtime discovery is not configured.',
        'not_implemented'
      );
    }
    if (this.#inFlightSync !== undefined) {
      return this.#inFlightSync;
    }
    const run = this.#runSyncDiscovered(rawConcurrency);
    this.#inFlightSync = run;
    try {
      return await run;
    } finally {
      if (this.#inFlightSync === run) {
        this.#inFlightSync = undefined;
      }
    }
  }

  async #runSyncDiscovered(concurrency: number): Promise<RuntimeSyncResult> {
    const discoveryResult = await this.#discovery!.discover();
    this.#assertOpen();

    const seen = new Set<string>();
    const candidates: Array<{ readonly kind: OarRuntimeKind; readonly executablePath: string }> = [];
    for (const candidate of discoveryResult.candidates) {
      if (candidate.adapter.status !== 'available') continue;
      if (!isOarRuntimeKind(candidate.kind)) continue;
      if (!path.isAbsolute(candidate.executablePath)) continue;
      const resolvedPath = path.resolve(candidate.executablePath);
      const dedupeKey = `${candidate.kind}\0${resolvedPath}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      candidates.push({ kind: candidate.kind, executablePath: resolvedPath });
    }

    const warnings: RuntimeSyncWarning[] = [];
    let nextIndex = 0;
    const workerCount = Math.min(concurrency, candidates.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (!this.#closing) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= candidates.length) break;
        const candidate = candidates[index]!;
        try {
          await this.register({
            kind: candidate.kind,
            executablePath: candidate.executablePath
          });
        } catch (error) {
          if (
            this.#closing ||
            (error instanceof RuntimeModuleError && error.reasonCode === 'runtime_closed')
          ) {
            break;
          }
          warnings.push({
            kind: candidate.kind,
            executablePath: candidate.executablePath,
            reasonCode:
              error instanceof RuntimeModuleError && error.reasonCode !== undefined
                ? error.reasonCode
                : 'installation_sync_failed',
            message: error instanceof Error ? error.message : String(error)
          });
        }
      }
    });
    await Promise.all(workers);
    this.#assertOpen();

    warnings.sort(
      (left, right) =>
        (left.kind < right.kind ? -1 : left.kind > right.kind ? 1 : 0) ||
        (left.executablePath < right.executablePath
          ? -1
          : left.executablePath > right.executablePath
            ? 1
            : 0)
    );
    const installations = await this.list();
    return {
      installations,
      discoveryStatus: discoveryResult.status,
      warnings,
      syncedAt: this.#now()
    };
  }

  async getPreferences(): Promise<Readonly<Record<string, Uuid>>> {
    return this.#store.getKindPreferences();
  }

  async setPreferred(kind: string, runtimeId: Uuid): Promise<void> {
    this.#assertOpen();
    const normalizedKind = typeof kind === 'string' ? kind.trim() : '';
    if (!isOarRuntimeKind(normalizedKind)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime kind '${String(kind)}' is not supported by this build.`,
        'invalid_request'
      );
    }
    if (typeof runtimeId !== 'string' || !UUID_PATTERN.test(runtimeId)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'runtimeId' must be a UUID.",
        'invalid_request'
      );
    }
    this.#authorizer.authorize('register_installation', {
      actor: 'local-owner',
      scopeId: runtimeId,
      runtimeId
    });
    const installation = this.#store.getInstallation(runtimeId);
    if (!installation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        `Runtime installation '${runtimeId}' is not registered.`,
        'runtime_not_registered'
      );
    }
    if (installation.kind !== normalizedKind) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime installation '${runtimeId}' has kind '${installation.kind}', not '${normalizedKind}'.`,
        'invalid_request'
      );
    }
    this.#store.setKindPreference(normalizedKind, runtimeId, this.#now());
  }

  async dispose(): Promise<void> {
    this.#closing = true;
    const pending = this.#inFlightSync;
    if (pending !== undefined) {
      await pending.catch(() => undefined);
    }
  }
}

export { OpenCodeInstallationRegistry as OarInstallationRegistry };

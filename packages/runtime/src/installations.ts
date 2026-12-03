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
  RegisterInstallationRequest,
  RuntimeInstallation,
  RuntimeInstallationRegistry
} from './contracts.js';
import { RuntimeModuleError } from './errors.js';
import { trustedNodeProbeEnvironment } from './host-node-path.js';
import {
  createDefaultOarRuntimeAdapter,
  type OarRuntimeAdapter
} from './oar/adapter.js';
import {
  evaluateOarVersionFloor,
  getOarRuntimeCatalogEntry,
  isOarRuntimeKind,
  normalizeRuntimeVersion,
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
  if (!hasPendingCutover) return installation;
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
  return {
    ...installation,
    capabilities: {
      ...upgraded,
      ...(installation.capabilities.interactiveTerminal === undefined
        ? {}
        : { interactiveTerminal: installation.capabilities.interactiveTerminal })
    }
  };
}

export function projectInteractiveTerminalCapability(
  installation: RuntimeInstallation,
  backendAvailable: boolean
): RuntimeInstallation {
  const normalized = upgradeTransitionalOarCapabilities(installation);
  const catalog = getOarRuntimeCatalogEntry(normalized.kind);
  return {
    ...normalized,
    ...(catalog === undefined ? {} : { brand: catalog.brand }),
    ...(catalog?.suggestedMinVersion === undefined
      ? {}
      : { suggestedMinVersion: catalog.suggestedMinVersion }),
    capabilities: {
      ...normalized.capabilities,
      interactiveTerminal: interactiveTerminalCapabilityFor(normalized.kind, backendAvailable)
    }
  };
}

export interface InstallationRegistryOptions {
  readonly store: RuntimeStore;
  readonly probeVersion?: (executablePath: string, kind?: string) => Promise<string>;
  readonly oarAdapter?: OarRuntimeAdapter;
  readonly idFactory?: () => string;
  readonly now?: () => string;
  readonly interactiveTerminalAvailable?: () => boolean;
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
      resources: capability('unsupported', versionFailure.reasonCode, constraints)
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
      resources: capability('unsupported', 'pi_sdk_dependency_missing')
    };
  }

  const catalog = getOarRuntimeCatalogEntry(kind);
  const mcpTransports = sessionCaps.mcpTransports ?? [];
  const hasMcpTransports = mcpTransports.length > 0;
  const executionConstraints: Record<string, unknown> = {
    ...(sessionCaps.steer === undefined ? {} : { steer: sessionCaps.steer }),
    ...(sessionCaps.images === undefined ? {} : { images: sessionCaps.images })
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
      : capability('unsupported', 'oar_mcp_transports_unsupported')
  };
}

interface ProbedInstallation {
  readonly version: string;
  readonly versionFailure: OarVersionCheckFailure | null;
  readonly sdkDependencyMissing: boolean;
}

export class OpenCodeInstallationRegistry implements RuntimeInstallationRegistry {
  readonly #store: RuntimeStore;
  readonly #probeVersion: ((executablePath: string, kind?: string) => Promise<string>) | undefined;
  readonly #oarAdapter: OarRuntimeAdapter;
  readonly #idFactory: () => string;
  readonly #now: () => string;
  readonly #interactiveTerminalAvailable: () => boolean;

  constructor(options: InstallationRegistryOptions) {
    this.#store = options.store;
    this.#probeVersion = options.probeVersion;
    this.#oarAdapter = options.oarAdapter ?? createDefaultOarRuntimeAdapter();
    this.#idFactory = options.idFactory ?? randomUUID;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#interactiveTerminalAvailable = options.interactiveTerminalAvailable ?? (() => false);
  }

  #project(installation: RuntimeInstallation): RuntimeInstallation {
    return projectInteractiveTerminalCapability(
      installation,
      this.#interactiveTerminalAvailable()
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
    // An explicit register is also the re-check point for a same-path upgrade.
    // Never return a cached version as if it had just been probed.
    const { version, versionFailure, sdkDependencyMissing } = await this.#probe(executablePath, kind);
    if (existing) {
      if (existing.kind !== kind) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `The executable at '${executablePath}' is already registered as '${existing.kind}'.`,
          'runtime_kind_conflict'
        );
      }
      const capabilities = await this.#capabilitiesFor(
        kind,
        executablePath,
        version,
        versionFailure,
        sdkDependencyMissing
      );
      if (
        existing.version === version &&
        JSON.stringify(existing.capabilities) === JSON.stringify(capabilities)
      ) {
        return this.#project(existing);
      }
      const updated = this.#store.updateInstallationVersion(
        existing.runtimeId,
        version,
        capabilities
      );
      return this.#project(updated ?? existing);
    }
    const capabilities = await this.#capabilitiesFor(
      kind,
      executablePath,
      version,
      versionFailure,
      sdkDependencyMissing
    );
    const installation: RuntimeInstallation = {
      runtimeId: this.#idFactory(),
      kind,
      executablePath,
      version,
      capabilities,
      registeredAt: this.#now()
    };
    return this.#project(this.#store.createInstallation(installation));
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
}

export { OpenCodeInstallationRegistry as OarInstallationRegistry };

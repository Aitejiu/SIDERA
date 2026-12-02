import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

import type {
  CapabilitySupport,
  RegisterInstallationRequest,
  RuntimeInstallation,
  RuntimeInstallationRegistry
} from './contracts.js';
import { RuntimeModuleError } from './errors.js';
import { RuntimeStore } from './store.js';
import { trustedNodeProbeEnvironment } from './host-node-path.js';

const execFileAsync = promisify(execFile);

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

export function projectInteractiveTerminalCapability(
  installation: RuntimeInstallation,
  backendAvailable: boolean
): RuntimeInstallation {
  return {
    ...installation,
    capabilities: {
      ...installation.capabilities,
      interactiveTerminal: interactiveTerminalCapabilityFor(installation.kind, backendAvailable)
    }
  };
}

export interface InstallationRegistryOptions {
  readonly store: RuntimeStore;
  readonly probeVersion?: (executablePath: string, kind?: string) => Promise<string>;
  readonly idFactory?: () => string;
  readonly now?: () => string;
  readonly interactiveTerminalAvailable?: () => boolean;
}

async function runVersion(executablePath: string, kind?: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync(executablePath, ['--version'], {
      timeout: 10_000,
      windowsHide: true,
      ...(kind === 'codex' || kind === 'pi' ? { env: trustedNodeProbeEnvironment() } : {})
    });
    const match = stdout.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/);
    if (!match) throw new Error('version not reported');
    return `v${match[1]}`;
  } catch (error) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `Could not read the runtime version at '${executablePath}': ${
        error instanceof Error ? error.message : String(error)
      }`,
      'installation_probe_failed'
    );
  }
}

export function openCodeAdapterVersionSupported(version: string | undefined): boolean {
  const major = Number.parseInt(/^v?(\d+)/.exec(version ?? '')?.[1] ?? '', 10);
  return Number.isInteger(major) && major >= 2;
}

function capabilitiesFor(kind: string, version?: string): RuntimeInstallation['capabilities'] {
  if (kind === 'pi') {
    return {
      version: capability('supported', 'version-probed'),
      metadata: capability('supported', 'pi-native-metadata'),
      session: capability('supported', 'pi-rpc-session'),
      move: capability('unsupported', 'pi_session_move_unsupported'),
      execution: capability('supported', 'pi-rpc-turn'),
      approvals: capability('unsupported', 'pi_approvals_unsupported'),
      resources: capability('unsupported', 'pi_resources_unsupported')
    };
  }
  if (kind === 'claude') {
    return {
      version: capability('supported', 'version-probed'),
      metadata: capability('supported', 'claude-native-metadata'),
      session: capability('supported', 'claude-stream-json-session'),
      move: capability('unsupported', 'claude_session_move_unsupported'),
      execution: capability('supported', 'claude-stream-json-turn'),
      approvals: capability('unsupported', 'claude_approvals_unsupported'),
      resources: capability('unsupported', 'claude_resources_unsupported')
    };
  }
  if (kind === 'codex') {
    return {
      version: capability('supported', 'version-probed'),
      metadata: capability('supported', 'codex-native-metadata'),
      session: capability('supported', 'codex-app-server-thread'),
      move: capability('unsupported', 'codex_session_move_unsupported'),
      execution: capability('supported', 'codex-app-server-turn'),
      approvals: capability('unsupported', 'codex_approvals_unsupported'),
      resources: capability('unsupported', 'codex_resources_unsupported')
    };
  }
  if (kind === 'opencode') {
    if (!openCodeAdapterVersionSupported(version)) {
      return {
        version: capability('supported', 'version-probed'),
        metadata: capability('unsupported', 'opencode_version_unsupported'),
        session: capability('unsupported', 'opencode_version_unsupported'),
        move: capability('unsupported', 'opencode_version_unsupported'),
        execution: capability('unsupported', 'opencode_version_unsupported'),
        approvals: capability('unsupported', 'opencode_version_unsupported'),
        resources: capability('unsupported', 'opencode_version_unsupported')
      };
    }
  }
  return {
    version: capability('supported', 'version-probed'),
    metadata: capability('supported', 'w04a'),
    session: capability('supported', 'w04a'),
    move: capability('supported', 'w04a'),
    execution: capability('unconfirmed', 'w04b-pending'),
    approvals: capability('unconfirmed', 'w04b-pending')
  };
}

export class OpenCodeInstallationRegistry implements RuntimeInstallationRegistry {
  readonly #store: RuntimeStore;
  readonly #probeVersion: (executablePath: string, kind?: string) => Promise<string>;
  readonly #idFactory: () => string;
  readonly #now: () => string;
  readonly #interactiveTerminalAvailable: () => boolean;

  constructor(options: InstallationRegistryOptions) {
    this.#store = options.store;
    this.#probeVersion = options.probeVersion ?? runVersion;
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
    if (kind !== 'opencode' && kind !== 'codex' && kind !== 'claude' && kind !== 'pi') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime kind '${kind}' is not supported by this build.`,
        'unsupported_runtime_kind'
      );
    }
    const existing = this.#store.findInstallationByPath(executablePath);
    // An explicit register is also the re-check point for a same-path upgrade.
    // Never return a cached version as if it had just been probed.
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
    if (existing) {
      if (existing.kind !== kind) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `The executable at '${executablePath}' is already registered as '${existing.kind}'.`,
          'runtime_kind_conflict'
        );
      }
      const capabilities = {
        ...capabilitiesFor(kind, version),
        interactiveTerminal: interactiveTerminalCapabilityFor(
          kind,
          this.#interactiveTerminalAvailable()
        )
      };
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
    const installation: RuntimeInstallation = {
      runtimeId: this.#idFactory(),
      kind,
      executablePath,
      version,
      capabilities: {
        ...capabilitiesFor(kind, version),
        interactiveTerminal: interactiveTerminalCapabilityFor(
          kind,
          this.#interactiveTerminalAvailable()
        )
      },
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


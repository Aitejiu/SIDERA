import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

import type {
  AccountUsageSnapshot,
  AuthStatus,
  AvailableInstallation,
  InstallationSnapshot,
  ListModelsResult,
  ProviderAuthStatus,
  Runtime,
  RuntimeCredentials,
  SessionCapabilityDeclaration
} from '@botiverse/oar';
import { installedSessionCapabilities } from '@botiverse/oar/capabilities';

import { trustedNodeProbeEnvironment } from '../host-node-path.js';
import {
  evaluateOarVersionFloor,
  getOarRuntimeCatalogEntry,
  type OarRuntimeKind
} from './catalog.js';

const execFileAsync = promisify(execFile);

const PI_STRICT_VERSION_PATTERN =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[A-Za-z\d.-]+)?$/u;

export type OarEnvOverlay = Readonly<Record<string, string | null | undefined>>;

export type OarInstallationProbeResult = InstallationSnapshot & {
  /**
   * True when the Pi executable itself was verified by fallback probing but
   * OAR's optional Pi RPC SDK packages are absent from the host.
   */
  readonly sdkDependencyMissing?: boolean;
};

export interface OarRuntimeAdapter {
  probeInstallation(
    kind: OarRuntimeKind,
    executablePath: string,
    env?: OarEnvOverlay
  ): Promise<OarInstallationProbeResult>;

  sessionCapabilities(
    kind: OarRuntimeKind,
    installation: AvailableInstallation
  ): Promise<SessionCapabilityDeclaration>;

  credentialsOf(kind: OarRuntimeKind): Promise<RuntimeCredentials | undefined>;

  authStatus(
    kind: OarRuntimeKind,
    installation: AvailableInstallation,
    options?: { readonly env?: OarEnvOverlay; readonly timeoutMs?: number }
  ): Promise<AuthStatus | undefined>;

  providers(
    kind: OarRuntimeKind,
    installation: AvailableInstallation,
    options: {
      readonly env?: OarEnvOverlay;
      readonly resolve: boolean;
      readonly timeoutMs?: number;
      readonly piAgentDirectory?: string;
    }
  ): Promise<readonly ProviderAuthStatus[] | undefined>;

  listModels(
    kind: OarRuntimeKind,
    installation: AvailableInstallation,
    options?: {
      readonly cwd?: string;
      readonly env?: OarEnvOverlay;
      readonly timeoutMs?: number;
    }
  ): Promise<ListModelsResult | undefined>;

  accountUsage(
    kind: OarRuntimeKind,
    installation: AvailableInstallation,
    options?: { readonly env?: OarEnvOverlay; readonly timeoutMs?: number }
  ): Promise<AccountUsageSnapshot | undefined>;
}

function toOarEnv(overlay?: OarEnvOverlay): Record<string, string | null> | undefined {
  if (!overlay) return undefined;
  const result: Record<string, string | null> = {};
  for (const key of Object.keys(process.env)) {
    result[key] = null;
  }
  for (const [key, value] of Object.entries(overlay)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

export type PiFallbackExecFile = (
  file: string,
  args: readonly string[],
  options: { readonly timeout: number; readonly windowsHide: boolean; readonly env: NodeJS.ProcessEnv }
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

/**
 * Fallback probe used only when OAR's Pi runtime reports `dependency_missing`
 * (missing `@earendil-works/pi-coding-agent` / `@earendil-works/pi-ai`).
 *
 * Aligns strictly with OAR's `parsePiVersion` (single-line bare semver) and
 * confirms Pi RPC CLI identity via `--help` before accepting the executable.
 * Preserves `sdkDependencyMissing: true` so registration marks metadata and
 * execution capabilities unsupported rather than claiming full readiness.
 */
export async function probePiExecutableFallback(
  executablePath: string,
  env?: OarEnvOverlay,
  execImpl: PiFallbackExecFile = execFileAsync
): Promise<OarInstallationProbeResult> {
  const baseEnv = trustedNodeProbeEnvironment();
  const childEnv: NodeJS.ProcessEnv = { ...baseEnv };
  for (const [key, value] of Object.entries(env ?? {})) {
    if (value === null) delete childEnv[key];
    else if (value !== undefined) childEnv[key] = value;
  }
  try {
    const { stdout } = await execImpl(executablePath, ['--version'], {
      timeout: 15_000,
      windowsHide: true,
      env: childEnv
    });
    const bareVersion = stdout.trim();
    if (!PI_STRICT_VERSION_PATTERN.test(bareVersion)) {
      return {
        kind: 'unsupported',
        code: 'unrecognized_executable',
        via: 'executable',
        command: executablePath,
        reason: 'Executable did not match Pi CLI bare semantic version format.'
      };
    }

    const help = await execImpl(executablePath, ['--help'], {
      timeout: 15_000,
      windowsHide: true,
      env: childEnv
    });
    const helpText = `${help.stdout}\n${help.stderr}`;
    if (!/(?:^|[\s[\](),"'])--mode\b/i.test(helpText) || !/\brpc\b/i.test(helpText)) {
      return {
        kind: 'unsupported',
        code: 'unrecognized_executable',
        via: 'executable',
        command: executablePath,
        reason: 'Executable did not identify as a Pi RPC CLI in --help output.'
      };
    }

    const floorFailure = evaluateOarVersionFloor('pi', bareVersion);
    if (floorFailure !== null) {
      return {
        kind: 'unsupported',
        code: 'version_unsupported',
        via: 'executable',
        command: executablePath,
        installedVersion: bareVersion,
        requiredVersion: floorFailure.requiredVersion,
        reason: floorFailure.reason
      };
    }
    return {
      kind: 'available',
      via: 'executable',
      command: executablePath,
      version: bareVersion,
      sdkDependencyMissing: true
    };
  } catch (error) {
    return {
      kind: 'unsupported',
      code: 'readiness_failed',
      via: 'executable',
      command: executablePath,
      reason: error instanceof Error ? error.message : String(error)
    };
  }
}

/**
 * Default adapter backed by lazy-loaded `@botiverse/oar/runtimes/<kind>` subpaths.
 * Importing this module performs zero I/O and spawns no subprocesses.
 */
export class DefaultOarRuntimeAdapter implements OarRuntimeAdapter {
  readonly #runtimeCache = new Map<string, Promise<Runtime>>();

  async #loadRuntime(kind: OarRuntimeKind, executablePath?: string): Promise<Runtime> {
    if (kind === 'pi') {
      const cacheKey = `pi:${executablePath ?? 'pi'}`;
      let cached = this.#runtimeCache.get(cacheKey);
      if (cached === undefined) {
        cached = import('@botiverse/oar/runtimes/pi').then((mod) =>
          mod.createPiRuntime({
            execution: 'subprocess',
            command: executablePath ?? 'pi',
            projectTrusted: false,
            allowProjectPackageInstall: false
          })
        );
        this.#runtimeCache.set(cacheKey, cached);
      }
      return cached;
    }

    let cached = this.#runtimeCache.get(kind);
    if (cached === undefined) {
      cached = this.#importStaticRuntime(kind);
      this.#runtimeCache.set(kind, cached);
    }
    return cached;
  }

  async #importStaticRuntime(kind: Exclude<OarRuntimeKind, 'pi'>): Promise<Runtime> {
    switch (kind) {
      case 'opencode':
        return (await import('@botiverse/oar/runtimes/opencode')).opencodeRuntime;
      case 'codex':
        return (await import('@botiverse/oar/runtimes/codex')).codexRuntime;
      case 'claude':
        return (await import('@botiverse/oar/runtimes/claude')).claudeRuntime;
      case 'antigravity':
        return (await import('@botiverse/oar/runtimes/antigravity')).antigravityRuntime;
      case 'kimi':
        return (await import('@botiverse/oar/runtimes/kimi')).kimiRuntime;
      case 'grok':
        return (await import('@botiverse/oar/runtimes/grok')).grokRuntime;
      case 'qwen':
        return (await import('@botiverse/oar/runtimes/qwen')).qwenRuntime;
      case 'dsh':
        return (await import('@botiverse/oar/runtimes/dsh')).dshRuntime;
      case 'factory':
        return (await import('@botiverse/oar/runtimes/factory')).factoryRuntime;
      case 'qoder':
        return (await import('@botiverse/oar/runtimes/qoder')).qoderRuntime;
      case 'codebuddy':
        return (await import('@botiverse/oar/runtimes/codebuddy')).codebuddyRuntime;
      case 'devin':
        return (await import('@botiverse/oar/runtimes/devin')).devinRuntime;
      case 'bottega':
        return (await import('@botiverse/oar/runtimes/bottega')).bottegaRuntime;
    }
  }

  async probeInstallation(
    kind: OarRuntimeKind,
    executablePath: string,
    env?: OarEnvOverlay
  ): Promise<OarInstallationProbeResult> {
    const catalog = getOarRuntimeCatalogEntry(kind);
    const runtime = await this.#loadRuntime(kind, executablePath);
    if (!runtime.installation) {
      return { kind: 'not_found' };
    }
    const probeEnv: Record<string, string | null> = {
      ...(toOarEnv(env ?? trustedNodeProbeEnvironment()) ?? {}),
      ...(catalog && kind !== 'pi' ? { [catalog.binEnvVar]: executablePath } : {})
    };
    const snapshot = await runtime.installation({ env: probeEnv });
    if (
      kind === 'pi' &&
      snapshot.kind === 'unsupported' &&
      snapshot.code === 'dependency_missing'
    ) {
      return probePiExecutableFallback(executablePath, env);
    }
    return snapshot;
  }

  async sessionCapabilities(
    kind: OarRuntimeKind,
    installation: AvailableInstallation
  ): Promise<SessionCapabilityDeclaration> {
    const command = installation.via === 'executable' ? installation.command : undefined;
    const runtime = await this.#loadRuntime(kind, command);
    return installedSessionCapabilities(runtime, installation);
  }

  async credentialsOf(kind: OarRuntimeKind): Promise<RuntimeCredentials | undefined> {
    const runtime = await this.#loadRuntime(kind);
    return runtime.credentials;
  }

  async authStatus(
    kind: OarRuntimeKind,
    installation: AvailableInstallation,
    options?: { readonly env?: OarEnvOverlay; readonly timeoutMs?: number }
  ): Promise<AuthStatus | undefined> {
    const command = installation.via === 'executable' ? installation.command : undefined;
    const runtime = await this.#loadRuntime(kind, command);
    if (!runtime.authStatus) return undefined;
    const oarEnv = toOarEnv(options?.env);
    return runtime.authStatus(installation, {
      ...(oarEnv === undefined ? {} : { env: oarEnv }),
      ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs })
    });
  }

  async providers(
    kind: OarRuntimeKind,
    installation: AvailableInstallation,
    options: {
      readonly env?: OarEnvOverlay;
      readonly resolve: boolean;
      readonly timeoutMs?: number;
      readonly piAgentDirectory?: string;
    }
  ): Promise<readonly ProviderAuthStatus[] | undefined> {
    const oarEnv = toOarEnv(options.env);
    if (kind === 'opencode') {
      const mod = await import('@botiverse/oar/runtimes/opencode');
      let auth: Awaited<ReturnType<typeof mod.createOpencodeProviderAuth>> | undefined;
      try {
        auth = await mod.createOpencodeProviderAuth(installation, {
          ...(oarEnv === undefined ? {} : { env: oarEnv }),
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs })
        });
        return await auth.listProviders({ resolve: options.resolve });
      } catch (error) {
        if (
          error instanceof mod.OpencodeProviderAuthError &&
          error.kind === 'version_unsupported'
        ) {
          return undefined;
        }
        throw error;
      } finally {
        await auth?.close().catch(() => undefined);
      }
    }

    if (kind === 'pi') {
      const mod = await import('@botiverse/oar/runtimes/pi');
      const agentDir =
        options.piAgentDirectory ??
        (typeof options.env?.PI_CODING_AGENT_DIR === 'string'
          ? options.env.PI_CODING_AGENT_DIR
          : undefined);
      const auth = await mod.createPiProviderAuth(
        agentDir === undefined
          ? {}
          : {
              authPath: path.join(agentDir, 'auth.json'),
              modelsPath: path.join(agentDir, 'models.json')
            }
      );
      return auth.listProviders({ resolve: options.resolve });
    }

    const command = installation.via === 'executable' ? installation.command : undefined;
    const runtime = await this.#loadRuntime(kind, command);
    if (!runtime.providers) return undefined;
    return runtime.providers(installation, {
      ...(oarEnv === undefined ? {} : { env: oarEnv }),
      resolve: options.resolve,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs })
    });
  }

  async listModels(
    kind: OarRuntimeKind,
    installation: AvailableInstallation,
    options?: {
      readonly cwd?: string;
      readonly env?: OarEnvOverlay;
      readonly timeoutMs?: number;
    }
  ): Promise<ListModelsResult | undefined> {
    const command = installation.via === 'executable' ? installation.command : undefined;
    const runtime = await this.#loadRuntime(kind, command);
    if (!runtime.listModels) return undefined;
    const oarEnv = toOarEnv(options?.env);
    return runtime.listModels(installation, {
      ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(oarEnv === undefined ? {} : { env: oarEnv }),
      ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs })
    });
  }

  async accountUsage(
    kind: OarRuntimeKind,
    installation: AvailableInstallation,
    options?: { readonly env?: OarEnvOverlay; readonly timeoutMs?: number }
  ): Promise<AccountUsageSnapshot | undefined> {
    const command = installation.via === 'executable' ? installation.command : undefined;
    const runtime = await this.#loadRuntime(kind, command);
    if (!runtime.accountUsage) return undefined;
    const oarEnv = toOarEnv(options?.env);
    return runtime.accountUsage(installation, {
      ...(oarEnv === undefined ? {} : { env: oarEnv }),
      ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      limitResetDetails: false
    });
  }
}

export function createDefaultOarRuntimeAdapter(): OarRuntimeAdapter {
  return new DefaultOarRuntimeAdapter();
}

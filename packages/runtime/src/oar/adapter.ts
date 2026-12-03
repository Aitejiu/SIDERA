import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

import type {
  AccountUsageSnapshot,
  AuthStatus,
  AvailableInstallation,
  InstallationSnapshot,
  ListModelsResult,
  ModelEntry,
  ProviderAuthStatus,
  RefusedSessionOptions,
  Runtime,
  RuntimeCredentials,
  Session,
  SessionCapabilityDeclaration,
  SessionOpenContext,
  SessionOptions
} from '@botiverse/oar';
import { installedSessionCapabilities } from '@botiverse/oar/capabilities';

import type { ModelSelection } from '../contracts.js';
import { RuntimeModuleError } from '../errors.js';
import { trustedNodeProbeEnvironment } from '../host-node-path.js';
import {
  evaluateOarVersionFloor,
  getOarRuntimeCatalogEntry,
  type OarRuntimeKind
} from './catalog.js';
import {
  createStrictFifoMcpHandoff,
  extractMcpSensitiveValues,
  optionsHasMcpCredentials,
  redactErrorWithSecrets,
  redactValueWithSecrets,
  type MakeFifoFn,
  type StrictFifoMcpHandoff
} from './fifo-mcp-handoff.js';

const execFileAsync = promisify(execFile);

const PI_STRICT_VERSION_PATTERN =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[A-Za-z\d.-]+)?$/u;

export type OarEnvOverlay = Readonly<Record<string, string | null | undefined>>;

export interface OarSessionOpenContext extends Partial<SessionOpenContext> {
  readonly signal?: AbortSignal;
  /** True for verification-only Codex/Claude opens (`moveSessionForAttempt`/`verifyMove`/`reconcileSession`). */
  readonly verificationReadOnly?: boolean;
  /** True when Claude/Qoder MCP config contains credentials and MUST use strict zero-file-fallback FIFO handoff. */
  readonly strictMcpFifoRequired?: boolean;
}

export interface DefaultOarRuntimeAdapterOptions {
  readonly makeFifo?: MakeFifoFn;
}

export type OarModelInputModality = 'text' | 'image';

export interface OarModelEntry extends ModelEntry {
  /** Authoritative input modalities when exposed by the runtime; omitted when unknown. */
  readonly input?: readonly OarModelInputModality[];
}

export type OarListModelsResult =
  | Exclude<ListModelsResult, { readonly kind: 'ok' }>
  | {
      readonly kind: 'ok';
      readonly models: readonly OarModelEntry[];
    };

/**
 * Normalizes authoritative input modality arrays to deduplicated `'text' | 'image'`
 * tokens. Returns `undefined` when missing, non-array, or empty — never fabricates defaults.
 */
export function normalizeModelInputModalities(
  raw: unknown
): readonly OarModelInputModality[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const result: OarModelInputModality[] = [];
  for (const item of raw) {
    if ((item === 'text' || item === 'image') && !result.includes(item)) {
      result.push(item);
    }
  }
  return result.length > 0 ? result : undefined;
}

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

  refusedSessionOptions?(
    kind: OarRuntimeKind,
    installation: AvailableInstallation
  ): Promise<RefusedSessionOptions>;

  openSession?(
    kind: OarRuntimeKind,
    installation: AvailableInstallation,
    options: SessionOptions,
    context?: OarSessionOpenContext
  ): Promise<Session>;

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
  ): Promise<OarListModelsResult | undefined>;

  accountUsage(
    kind: OarRuntimeKind,
    installation: AvailableInstallation,
    options?: { readonly env?: OarEnvOverlay; readonly timeoutMs?: number }
  ): Promise<AccountUsageSnapshot | undefined>;

  /** Wait for any aborted/in-flight native opens or late session disposals to settle (`R2-09`). */
  dispose?(timeoutMs?: number): Promise<void>;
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

function wrapSessionWithFifoAndRedaction(
  session: Session,
  handoff: StrictFifoMcpHandoff | undefined,
  secrets: readonly string[]
): Session {
  if (handoff === undefined && secrets.length === 0) return session;
  const redactAsync = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return redactValueWithSecrets(await fn(), secrets);
    } catch (error) {
      throw redactErrorWithSecrets(error, secrets);
    }
  };
  return {
    ...session,
    events: (observer, opts) =>
      session.events((event) => observer(redactValueWithSecrets(event, secrets)), opts),
    ...(session.rawEvents === undefined
      ? {}
      : {
          rawEvents: (observer, cursor) =>
            session.rawEvents!((rec) => observer(redactValueWithSecrets(rec, secrets)), cursor)
        }),
    records: () => redactValueWithSecrets(session.records(), secrets),
    prompt: (input, opts) => redactAsync(() => session.prompt(input, opts)),
    ...(session.steer === undefined
      ? {}
      : { steer: (input, opts) => redactAsync(() => session.steer!(input, opts)) }),
    queue: (input, opts) => redactAsync(() => session.queue(input, opts)),
    ...(session.withdraw === undefined
      ? {}
      : { withdraw: (inputId) => redactAsync(() => session.withdraw!(inputId)) }),
    abort: () => redactAsync(() => session.abort()),
    dispose: async () => {
      try {
        await redactAsync(() => session.dispose());
      } finally {
        handoff?.end();
      }
    }
  };
}

/**
 * Default adapter backed by lazy-loaded `@botiverse/oar/runtimes/<kind>` subpaths.
 * Importing this module performs zero I/O and spawns no subprocesses.
 */
export class DefaultOarRuntimeAdapter implements OarRuntimeAdapter {
  readonly #runtimeCache = new Map<string, Promise<Runtime>>();
  readonly #makeFifo: MakeFifoFn | undefined;
  readonly #pendingReleases = new Set<Promise<void>>();
  #releaseFailure: unknown = undefined;

  constructor(options: DefaultOarRuntimeAdapterOptions = {}) {
    this.#makeFifo = options.makeFifo;
  }

  #trackLateRelease(
    openPromise: Promise<Session>,
    handoff: StrictFifoMcpHandoff | undefined
  ): void {
    const release = openPromise
      .then(
        async (session) => {
          try {
            await session.dispose();
          } catch (error) {
            this.#releaseFailure ??= error;
          } finally {
            handoff?.end();
          }
        },
        () => {
          handoff?.end();
        }
      )
      .finally(() => {
        this.#pendingReleases.delete(release);
      });
    this.#pendingReleases.add(release);
  }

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

  async refusedSessionOptions(
    kind: OarRuntimeKind,
    installation: AvailableInstallation
  ): Promise<RefusedSessionOptions> {
    const caps = await this.sessionCapabilities(kind, installation);
    return caps.refusedSessionOptions ?? {};
  }

  async openSession(
    kind: OarRuntimeKind,
    installation: AvailableInstallation,
    options: SessionOptions,
    context?: OarSessionOpenContext
  ): Promise<Session> {
    const signal = context?.signal;
    if (signal?.aborted) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Runtime closed while opening native session.',
        'runtime_closed'
      );
    }
    const command = installation.via === 'executable' ? installation.command : undefined;
    const runtime = await this.#loadRuntime(kind, command);
    if (signal?.aborted) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Runtime closed while opening native session.',
        'runtime_closed'
      );
    }

    // R2-02: For Claude/Qoder credential-bearing MCP configs, take over `--mcp-config`
    // using our strict zero-file-fallback FIFO handoff so OAR's internal regular-file
    // fallback (`shared/mcp-config-handoff.js`) can never execute.
    let handoff: StrictFifoMcpHandoff | undefined;
    let effectiveOptions: SessionOptions = options;
    let sensitiveValues: readonly string[] = [];
    if (
      (kind === 'claude' || kind === 'qoder') &&
      options.mcpServers !== undefined &&
      options.mcpServers.length > 0 &&
      (context?.strictMcpFifoRequired === true || optionsHasMcpCredentials(options.mcpServers))
    ) {
      sensitiveValues = extractMcpSensitiveValues(options.mcpServers);
      handoff = await createStrictFifoMcpHandoff(kind, options.mcpServers, {
        ...(this.#makeFifo === undefined ? {} : { makeFifo: this.#makeFifo })
      });
      if (signal?.aborted) {
        handoff.end();
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'Runtime closed while opening native session.',
          'runtime_closed'
        );
      }
      const copy: Record<string, unknown> = { ...options };
      delete copy.mcpServers;
      copy.launchArgs = [...(options.launchArgs ?? []), '--mcp-config', handoff.path];
      effectiveOptions = copy as unknown as SessionOptions;
      handoff.start();
    }

    const nativeContext: SessionOpenContext | undefined =
      context?.requested !== undefined && context?.placement !== undefined
        ? { requested: context.requested, placement: context.placement }
        : undefined;

    // R2-01: OAR's Codex session adapter synchronously reads `process.env.OAR_CODEX_SANDBOX`
    // before its first `await` to compute both CLI overrides and `thread/resume` RPC `sandbox`.
    // Bracket only the synchronous invocation so host env is restored in the exact same tick.
    let openPromise: Promise<Session>;
    try {
      if (kind === 'codex' && context?.verificationReadOnly === true) {
        const hadSandbox = Object.prototype.hasOwnProperty.call(process.env, 'OAR_CODEX_SANDBOX');
        const prevSandbox = process.env.OAR_CODEX_SANDBOX;
        process.env.OAR_CODEX_SANDBOX = 'read-only';
        try {
          openPromise = runtime.session(installation, effectiveOptions, nativeContext);
        } finally {
          if (!hadSandbox || prevSandbox === undefined) {
            delete process.env.OAR_CODEX_SANDBOX;
          } else {
            process.env.OAR_CODEX_SANDBOX = prevSandbox;
          }
        }
      } else {
        openPromise = runtime.session(installation, effectiveOptions, nativeContext);
      }
    } catch (error) {
      handoff?.end();
      throw redactErrorWithSecrets(error, sensitiveValues);
    }

    if (!signal) {
      try {
        const session = await openPromise;
        return wrapSessionWithFifoAndRedaction(session, handoff, sensitiveValues);
      } catch (error) {
        handoff?.end();
        throw redactErrorWithSecrets(error, sensitiveValues);
      }
    }

    return new Promise<Session>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        this.#trackLateRelease(openPromise, handoff);
        reject(
          new RuntimeModuleError(
            'runtime_unavailable',
            'Runtime closed while opening native session.',
            'runtime_closed'
          )
        );
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      openPromise.then(
        (session) => {
          signal.removeEventListener('abort', onAbort);
          if (settled) return;
          if (signal.aborted) {
            settled = true;
            this.#trackLateRelease(Promise.resolve(session), handoff);
            reject(
              new RuntimeModuleError(
                'runtime_unavailable',
                'Runtime closed while opening native session.',
                'runtime_closed'
              )
            );
            return;
          }
          settled = true;
          resolve(wrapSessionWithFifoAndRedaction(session, handoff, sensitiveValues));
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort);
          if (settled) return;
          settled = true;
          handoff?.end();
          reject(redactErrorWithSecrets(error, sensitiveValues));
        }
      );
    });
  }

  async dispose(timeoutMs?: number): Promise<void> {
    if (this.#pendingReleases.size > 0) {
      const pending = Promise.allSettled([...this.#pendingReleases]);
      if (timeoutMs !== undefined && timeoutMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        const timeoutPromise = new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, timeoutMs);
          timer.unref?.();
        });
        try {
          await Promise.race([pending.then(() => undefined), timeoutPromise]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
        if (timedOut || this.#pendingReleases.size > 0) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'Pending native session open or disposal did not complete before shutdown timeout.',
            'runtime_release_incomplete'
          );
        }
      } else {
        await pending;
      }
    }
    if (this.#releaseFailure !== undefined) {
      const failure = this.#releaseFailure;
      this.#releaseFailure = undefined;
      throw new RuntimeModuleError(
        'runtime_unavailable',
        failure instanceof Error
          ? failure.message
          : 'Native session release failed during shutdown.',
        'runtime_release_incomplete'
      );
    }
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
  ): Promise<OarListModelsResult | undefined> {
    const command = installation.via === 'executable' ? installation.command : undefined;
    const runtime = await this.#loadRuntime(kind, command);
    if (!runtime.listModels) return undefined;
    const oarEnv = toOarEnv(options?.env);
    const result = await runtime.listModels(installation, {
      ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(oarEnv === undefined ? {} : { env: oarEnv }),
      ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs })
    });
    if (kind === 'pi' && result?.kind === 'ok') {
      return enrichPiListModelsResult(result, installation, {
        ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(oarEnv === undefined ? {} : { env: oarEnv }),
        ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs })
      });
    }
    return result;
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

export function createDefaultOarRuntimeAdapter(
  options?: DefaultOarRuntimeAdapterOptions
): OarRuntimeAdapter {
  return new DefaultOarRuntimeAdapter(options);
}

const PROVIDER_PREFIXED_MODEL_RUNTIMES = new Set<OarRuntimeKind>([
  'opencode',
  'pi',
  'bottega',
  'dsh'
]);

/**
 * Formats a Workbench `ModelSelection` into the native `SessionOptions.model`
 * identifier expected by the target OAR runtime.
 */
export function formatOarModelSelection(
  kind: OarRuntimeKind,
  model: ModelSelection
): string {
  const modelId = model.modelId.trim();
  const providerId = model.providerId.trim();
  if (
    PROVIDER_PREFIXED_MODEL_RUNTIMES.has(kind) &&
    providerId !== '' &&
    !modelId.startsWith(`${providerId}/`)
  ) {
    return `${providerId}/${modelId}`;
  }
  return modelId;
}

export interface ClassifiedOarError {
  readonly kind:
    | 'session_not_found'
    | 'session_unavailable'
    | 'resume_cwd_unsupported'
    | 'unsupported_option'
    | 'model_confirmation_failed'
    | 'runtime_failure'
    | 'unknown';
  readonly code: RuntimeModuleError['code'];
  readonly reasonCode: string;
  readonly message: string;
  readonly option?: string;
  readonly sessionId?: string;
}

/**
 * Classifies `@botiverse/oar` session/open errors into structured Workbench
 * error codes without eagerly importing `@botiverse/oar`'s root module.
 */
export function classifyOarError(error: unknown): ClassifiedOarError {
  if (error instanceof RuntimeModuleError) {
    const reason = error.reasonCode ?? 'oar_session_open_failed';
    return {
      kind:
        reason === 'session_resume_not_found'
          ? 'session_not_found'
          : reason === 'session_unavailable'
            ? 'session_unavailable'
            : reason === 'oar_resume_cwd_unsupported'
              ? 'resume_cwd_unsupported'
              : 'unknown',
      code: error.code,
      reasonCode: reason,
      message: error.message
    };
  }
  if (error instanceof Error) {
    const record = error as Error & {
      readonly option?: unknown;
      readonly reason?: unknown;
      readonly code?: unknown;
      readonly sessionId?: unknown;
    };
    if (error.name === 'SessionNotFoundError') {
      const sessionId =
        typeof record.sessionId === 'string' && record.sessionId.trim() !== ''
          ? record.sessionId.trim()
          : undefined;
      return {
        kind: 'session_not_found',
        code: 'runtime_not_found',
        reasonCode: 'session_resume_not_found',
        message: error.message,
        ...(sessionId === undefined ? {} : { sessionId })
      };
    }
    if (error.name === 'SessionUnavailableError') {
      return {
        kind: 'session_unavailable',
        code: 'runtime_unavailable',
        reasonCode: 'session_unavailable',
        message: error.message
      };
    }
    if (
      error.name === 'ResumeCwdError' ||
      (error.name === 'UnsupportedOptionError' && record.option === 'cwd')
    ) {
      return {
        kind: 'resume_cwd_unsupported',
        code: 'runtime_unavailable',
        reasonCode: 'oar_resume_cwd_unsupported',
        message: error.message,
        option: 'cwd'
      };
    }
    if (error.name === 'ModelConfirmationError') {
      return {
        kind: 'model_confirmation_failed',
        code: 'runtime_unavailable',
        reasonCode: 'model_confirmation_failed',
        message: error.message
      };
    }
    if (error.name === 'UnsupportedOptionError') {
      const option = typeof record.option === 'string' ? record.option : undefined;
      const reasonCode =
        option === 'effort'
          ? 'effort_unsupported'
          : option === 'mcpServers'
            ? 'mcp_server_unsupported'
            : option === 'appendSystemPrompt' || option === 'systemPrompt'
              ? 'system_prompt_unsupported'
              : option === 'env'
                ? 'session_env_unsupported'
                : 'unsupported_session_option';
      return {
        kind: 'unsupported_option',
        code: 'runtime_unavailable',
        reasonCode,
        message: error.message,
        ...(option === undefined ? {} : { option })
      };
    }
    if (error.name === 'RuntimeFailureError') {
      const failureCode = typeof record.code === 'string' && record.code !== ''
        ? record.code
        : 'oar_runtime_failure';
      return {
        kind: 'runtime_failure',
        code: 'runtime_unavailable',
        reasonCode: failureCode,
        message: error.message
      };
    }
    return {
      kind: 'unknown',
      code: 'runtime_unavailable',
      reasonCode: 'oar_session_open_failed',
      message: error.message
    };
  }
  return {
    kind: 'unknown',
    code: 'runtime_unavailable',
    reasonCode: 'oar_session_open_failed',
    message: String(error)
  };
}

function piModelLookupKey(entry: ModelEntry): string {
  const explicitProvider = entry.provider?.id?.trim();
  if (explicitProvider) {
    const prefix = `${explicitProvider}/`;
    const modelId = entry.id.startsWith(prefix) ? entry.id.slice(prefix.length) : entry.id;
    return `${explicitProvider}\0${modelId || entry.id}`;
  }
  const slash = entry.id.indexOf('/');
  if (slash > 0 && slash < entry.id.length - 1) {
    return `${entry.id.slice(0, slash)}\0${entry.id.slice(slash + 1)}`;
  }
  return `pi\0${entry.id}`;
}

async function readPiModelsJsonModalities(
  env: Readonly<Record<string, string | null>> | undefined
): Promise<ReadonlyMap<string, readonly OarModelInputModality[]>> {
  const map = new Map<string, readonly OarModelInputModality[]>();
  const rawAgentDir =
    (typeof env?.OAR_PI_AGENT_DIR === 'string' && env.OAR_PI_AGENT_DIR.trim() !== ''
      ? env.OAR_PI_AGENT_DIR.trim()
      : undefined) ??
    (typeof env?.PI_CODING_AGENT_DIR === 'string' && env.PI_CODING_AGENT_DIR.trim() !== ''
      ? env.PI_CODING_AGENT_DIR.trim()
      : undefined);
  if (rawAgentDir === undefined) return map;
  let text: string;
  try {
    text = await fs.readFile(path.join(rawAgentDir, 'models.json'), 'utf8');
  } catch {
    return map;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return map;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return map;
  const providers = (parsed as { providers?: unknown }).providers;
  if (typeof providers !== 'object' || providers === null || Array.isArray(providers)) return map;
  for (const [providerId, rawProvider] of Object.entries(providers as Record<string, unknown>)) {
    if (typeof rawProvider !== 'object' || rawProvider === null || Array.isArray(rawProvider)) {
      continue;
    }
    const providerCfg = rawProvider as { models?: unknown; modelOverrides?: unknown };
    if (Array.isArray(providerCfg.models)) {
      for (const rawModel of providerCfg.models) {
        if (typeof rawModel !== 'object' || rawModel === null || Array.isArray(rawModel)) continue;
        const model = rawModel as { id?: unknown; input?: unknown };
        if (typeof model.id !== 'string' || model.id.trim() === '') continue;
        const modalities = normalizeModelInputModalities(model.input);
        if (modalities !== undefined) {
          map.set(`${providerId}\0${model.id.trim()}`, modalities);
        }
      }
    }
    if (
      typeof providerCfg.modelOverrides === 'object' &&
      providerCfg.modelOverrides !== null &&
      !Array.isArray(providerCfg.modelOverrides)
    ) {
      for (const [modelId, rawOverride] of Object.entries(
        providerCfg.modelOverrides as Record<string, unknown>
      )) {
        if (typeof rawOverride !== 'object' || rawOverride === null || Array.isArray(rawOverride)) {
          continue;
        }
        const modalities = normalizeModelInputModalities(
          (rawOverride as { input?: unknown }).input
        );
        if (modalities !== undefined && modelId.trim() !== '') {
          map.set(`${providerId}\0${modelId.trim()}`, modalities);
        }
      }
    }
  }
  return map;
}

let cachedPiBuiltinModalities:
  | Promise<ReadonlyMap<string, readonly OarModelInputModality[]>>
  | undefined;

function loadPiBuiltinModalities(): Promise<ReadonlyMap<string, readonly OarModelInputModality[]>> {
  if (cachedPiBuiltinModalities !== undefined) return cachedPiBuiltinModalities;
  cachedPiBuiltinModalities = (async () => {
    const map = new Map<string, readonly OarModelInputModality[]>();
    try {
      const piPkg = '@earendil-works/pi-coding-agent';
      const mod = (await import(piPkg)) as {
        ModelRuntime?: {
          create(options?: Record<string, unknown>): Promise<unknown>;
        };
        ModelRegistry?: new (runtime: unknown) => {
          getAll(): readonly { readonly provider?: unknown; readonly id?: unknown; readonly input?: unknown }[];
        };
      };
      if (!mod.ModelRuntime?.create || !mod.ModelRegistry) return map;
      const runtime = await mod.ModelRuntime.create({
        refreshOnCreate: false,
        modelsPath: null,
        authPath: path.join(os.tmpdir(), 'workbench-pi-builtin-no-auth.json')
      });
      const registry = new mod.ModelRegistry(runtime);
      for (const item of registry.getAll()) {
        if (typeof item.provider !== 'string' || typeof item.id !== 'string') continue;
        const modalities = normalizeModelInputModalities(item.input);
        if (modalities !== undefined) {
          map.set(`${item.provider}\0${item.id}`, modalities);
        }
      }
    } catch {
      // Optional Pi SDK dependency may be absent; skip built-in registry without error.
    }
    return map;
  })();
  return cachedPiBuiltinModalities;
}

async function queryPiRpcModelModalities(
  executablePath: string,
  options: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string | null>>;
    readonly timeoutMs?: number;
  }
): Promise<ReadonlyMap<string, readonly OarModelInputModality[]>> {
  const map = new Map<string, readonly OarModelInputModality[]>();
  const childEnv: Record<string, string> = {};
  if (options.env !== undefined) {
    for (const [key, value] of Object.entries(options.env)) {
      if (typeof value === 'string') childEnv[key] = value;
    }
  } else {
    if (process.env.PATH !== undefined) childEnv.PATH = process.env.PATH;
    if (process.env.HOME !== undefined) childEnv.HOME = process.env.HOME;
  }

  if (childEnv.PI_CODING_AGENT_DIR === undefined && childEnv.OAR_PI_AGENT_DIR !== undefined) {
    childEnv.PI_CODING_AGENT_DIR = childEnv.OAR_PI_AGENT_DIR;
  }

  const timeoutMs = Math.max(500, Math.min(options.timeoutMs ?? 15_000, 30_000));
  const child = spawn(
    executablePath,
    ['--mode', 'rpc', '--no-approve', '--no-session', '--offline', '--no-mcp'],
    {
      cwd: options.cwd,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true
    }
  );

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const exitPromise = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once('close', () => resolve());
    child.once('error', () => resolve());
  });

  try {
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();

      rl.on('line', (line) => {
        if (done || line.trim() === '') return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          return;
        }
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;
        const msg = parsed as {
          type?: unknown;
          id?: unknown;
          command?: unknown;
          success?: unknown;
          data?: { models?: unknown };
        };
        if (msg.type !== 'response') return;
        if (msg.id !== '1' && msg.command !== 'get_available_models') return;
        if (msg.success === true && Array.isArray(msg.data?.models)) {
          for (const rawModel of msg.data.models) {
            if (typeof rawModel !== 'object' || rawModel === null || Array.isArray(rawModel)) {
              continue;
            }
            const item = rawModel as { provider?: unknown; id?: unknown; input?: unknown };
            if (typeof item.provider !== 'string' || typeof item.id !== 'string') continue;
            const modalities = normalizeModelInputModalities(item.input);
            if (modalities !== undefined) {
              map.set(`${item.provider}\0${item.id}`, modalities);
            }
          }
        }
        finish();
      });
      rl.once('close', finish);
      child.once('error', finish);
      child.once('close', finish);

      try {
        child.stdin.write('{"id":"1","type":"get_available_models"}\n');
      } catch {
        finish();
      }
    });
  } finally {
    rl.close();
    try {
      child.stdin.end();
    } catch {
      // Ignore already-closed stdin.
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore already-exited child.
      }
      await Promise.race([
        exitPromise,
        new Promise<void>((resolve) => {
          const killTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              try {
                child.kill('SIGKILL');
              } catch {
                // Ignore already-exited child.
              }
            }
            resolve();
          }, 500);
          killTimer.unref?.();
        })
      ]);
      await Promise.race([
        exitPromise,
        new Promise<void>((resolve) => {
          const finalTimer = setTimeout(resolve, 500);
          finalTimer.unref?.();
        })
      ]);
    }
  }
  return map;
}

async function enrichPiListModelsResult(
  result: Extract<ListModelsResult, { readonly kind: 'ok' }>,
  installation: AvailableInstallation,
  options: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string | null>>;
    readonly timeoutMs?: number;
  }
): Promise<Extract<OarListModelsResult, { readonly kind: 'ok' }>> {
  if (result.models.length === 0) return result;
  const [customMap, builtinMap] = await Promise.all([
    readPiModelsJsonModalities(options.env),
    loadPiBuiltinModalities()
  ]);

  let hasUnresolved = false;
  for (const entry of result.models) {
    const existing = normalizeModelInputModalities((entry as OarModelEntry).input);
    const key = piModelLookupKey(entry);
    if (existing === undefined && !customMap.has(key) && !builtinMap.has(key)) {
      hasUnresolved = true;
      break;
    }
  }

  let rpcMap: ReadonlyMap<string, readonly OarModelInputModality[]> = new Map();
  if (hasUnresolved && installation.via === 'executable') {
    rpcMap = await queryPiRpcModelModalities(installation.command, options).catch(
      () => new Map<string, readonly OarModelInputModality[]>()
    );
  }

  const enriched: OarModelEntry[] = result.models.map((entry) => {
    const key = piModelLookupKey(entry);
    const input =
      normalizeModelInputModalities((entry as OarModelEntry).input) ??
      customMap.get(key) ??
      builtinMap.get(key) ??
      rpcMap.get(key);
    return input === undefined ? entry : { ...entry, input };
  });

  return { kind: 'ok', models: enriched };
}

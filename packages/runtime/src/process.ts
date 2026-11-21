import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import net from 'node:net';
import path from 'node:path';

import type { RuntimeProcessRow } from './store.js';
import type { RuntimeStore } from './store.js';
import { RuntimeModuleError } from './errors.js';
import { openCodeAdapterVersionSupported } from './installations.js';
import {
  classifyOwnedObservation,
  identityComplete,
  observeProcess,
  recordedIdentity,
  type OwnedObservation
} from './process-observer.js';
import {
  OpenCodeHttpClient,
  type FetchLike,
  type OpenCodeServerInfo
} from './adapters/opencode/client.js';

export interface RuntimeChildProcess {
  /** Undefined until (or unless) the OS assigns a pid. */
  readonly pid?: number;
  /** Present only for spawners that open an owned stdin lane. */
  readonly stdin?: NodeJS.WritableStream;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

export interface RuntimeProcessSpawner {
  spawn(
    command: string,
    args: readonly string[],
    options: { readonly env: Record<string, string>; readonly cwd: string }
  ): RuntimeChildProcess;
}

class NodeProcessSpawner implements RuntimeProcessSpawner {
  spawn(
    command: string,
    args: readonly string[],
    options: { env: Record<string, string>; cwd: string }
  ): RuntimeChildProcess {
    return spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe']
    });
  }
}

export interface RuntimeProcessExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface ManagedProcess {
  readonly processId: string;
  readonly runtimeId: string;
  readonly scopeId: string;
  readonly snapshotHash: string;
  readonly pid: number;
  readonly port: number;
  readonly configDir: string;
  readonly dataDir: string;
  readonly stateDir: string;
  readonly cacheDir: string;
  readonly password: string;
  readonly child: RuntimeChildProcess;
}

/**
 * A single successful acquisition of a pooled process. A successful preparation
 * keeps the acquisition; a failed one releases it. Releasing the last holder of
 * a process that was never shared closes that process.
 */
export interface ManagedProcessLease {
  readonly process: ManagedProcess;
  release(): Promise<void>;
}

export interface ProcessManagerOptions {
  readonly store: RuntimeStore;
  readonly runtimeId: string;
  readonly dataRoot: string;
  readonly spawner?: RuntimeProcessSpawner;
  readonly now?: () => string;
  readonly idFactory?: () => string;
  readonly findFreePort?: () => Promise<number>;
  readonly startupTimeoutMs?: number;
  readonly terminationGraceMs?: number;
  readonly terminationTimeoutMs?: number;
  readonly startupOutputLimitBytes?: number;
  readonly fetchImpl?: FetchLike;
}

type StartupFailureKind = 'spawn_error' | 'exit' | 'output_overflow' | 'port_invalid' | 'port_mismatch';

interface StartupFailure {
  readonly kind: StartupFailureKind;
}

interface OwnedChild {
  readonly child: RuntimeChildProcess;
  readonly exit: Promise<RuntimeProcessExit>;
  readonly failure: Promise<StartupFailure>;
  readonly reportFailure: (kind: StartupFailureKind) => void;
  exited(): RuntimeProcessExit | undefined;
  error(): Error | undefined;
  setExitObserver(observer: (exit: RuntimeProcessExit) => void): void;
}

function ownedChild(child: RuntimeChildProcess): OwnedChild {
  let resolveExit: (exit: RuntimeProcessExit) => void = () => undefined;
  let resolveFailure: (failure: StartupFailure) => void = () => undefined;
  let exitFact: RuntimeProcessExit | undefined;
  let spawnError: Error | undefined;
  let observer: ((exit: RuntimeProcessExit) => void) | undefined;
  let failureReported = false;

  const exit = new Promise<RuntimeProcessExit>((resolve) => {
    resolveExit = resolve;
  });
  const failure = new Promise<StartupFailure>((resolve) => {
    resolveFailure = resolve;
  });

  const reportFailure = (kind: StartupFailureKind): void => {
    if (failureReported) return;
    failureReported = true;
    resolveFailure({ kind });
  };

  child.on('exit', (code, signal) => {
    if (exitFact) return;
    exitFact = { code, signal };
    resolveExit(exitFact);
    reportFailure('exit');
    observer?.(exitFact);
  });
  child.on('error', (error) => {
    spawnError ??= error;
    reportFailure('spawn_error');
  });

  return {
    child,
    exit,
    failure,
    reportFailure,
    exited: () => exitFact,
    error: () => spawnError,
    setExitObserver: (value) => {
      observer = value;
      if (exitFact) value(exitFact);
    }
  };
}

function stripAnsi(value: string): string {
  return value.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        reject(new Error('no port'));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

function envForProcess(base: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'SHELL']) {
    const value = base[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function normalizeVersion(value: string): string | undefined {
  const match = value.match(/(\d+\.\d+\.\d+)/);
  return match ? `v${match[1]}` : undefined;
}

interface McpLaunchState {
  readonly name?: string;
  readonly ownerPid?: number;
  readonly ownerIdentity?: { readonly startTicks?: string; readonly cmdlineHash?: string } | null;
  readonly targetPid?: number;
  readonly wrapperPid?: number;
  readonly targetIdentity?: { readonly startTicks?: string; readonly cmdlineHash?: string } | null;
  readonly wrapperIdentity?: { readonly startTicks?: string; readonly cmdlineHash?: string } | null;
}

async function classifyOwnedPid(
  pid: number,
  expected: { readonly startTicks?: string; readonly cmdlineHash?: string } | null | undefined
): Promise<OwnedObservation> {
  return classifyOwnedObservation(await observeProcess(pid, expected?.startTicks), expected);
}

async function waitOwnedPidExit(
  pid: number,
  expected: { readonly startTicks?: string; readonly cmdlineHash?: string } | null | undefined,
  milliseconds: number
): Promise<'gone' | 'timeout' | 'unknown'> {
  const deadline = Date.now() + milliseconds;
  for (;;) {
    const state = await classifyOwnedPid(pid, expected);
    if (state === 'exited' || state === 'generation_changed') return 'gone';
    if (state === 'unknown') return 'unknown';
    if (Date.now() >= deadline) return 'timeout';
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}


interface PendingStart {
  promise?: Promise<PooledProcess>;
  reservations: number;
  settled: boolean;
  pooled?: PooledProcess;
}

interface PooledProcess {
  readonly managed: ManagedProcess;
  readonly owned: OwnedChild;
  readonly nativeIdentity?: { readonly startTicks?: string; readonly cmdlineHash?: string };
  holders: number;
  state: 'ready' | 'closing' | 'failed' | 'closed';
}

function timeoutAfter(milliseconds: number): {
  readonly promise: Promise<'timeout'>;
  cancel(): void;
} {
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), milliseconds);
  });
  return {
    promise,
    cancel() {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

export class OpenCodeProcessManager {
  readonly #store: RuntimeStore;
  readonly #runtimeId: string;
  readonly #dataRoot: string;
  readonly #spawner: RuntimeProcessSpawner;
  readonly #now: () => string;
  readonly #idFactory: () => string;
  readonly #findFreePort: () => Promise<number>;
  readonly #startupTimeoutMs: number;
  readonly #terminationGraceMs: number;
  readonly #terminationTimeoutMs: number;
  readonly #startupOutputLimitBytes: number;
  readonly #fetchImpl: FetchLike | undefined;
  readonly #pooled = new Map<string, PooledProcess>();
  readonly #byProcessId = new Map<string, PooledProcess>();
  readonly #pending = new Map<string, PendingStart>();
  readonly #starting = new Set<OwnedChild>();
  readonly #cleanup = new Map<string, Promise<RuntimeProcessExit>>();
  readonly #descendantCleanups = new Map<string, Promise<void>>();
  #closing = false;
  #resolveClosing: () => void = () => undefined;
  readonly #closingSignal = new Promise<'closing'>((resolve) => {
    this.#resolveClosing = () => resolve('closing');
  });
  #disposePromise: Promise<void> | undefined;

  constructor(options: ProcessManagerOptions) {
    this.#store = options.store;
    this.#runtimeId = options.runtimeId;
    this.#dataRoot = options.dataRoot;
    this.#spawner = options.spawner ?? new NodeProcessSpawner();
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#idFactory = options.idFactory ?? randomUUID;
    this.#findFreePort = options.findFreePort ?? freePort;
    this.#startupTimeoutMs = options.startupTimeoutMs ?? 15_000;
    this.#terminationGraceMs = options.terminationGraceMs ?? 2_000;
    this.#terminationTimeoutMs = options.terminationTimeoutMs ?? 1_000;
    this.#startupOutputLimitBytes = options.startupOutputLimitBytes ?? 64 * 1024;
    this.#fetchImpl = options.fetchImpl;
  }

  isClosing(): boolean {
    return this.#closing;
  }

  async acquire(input: {
    readonly scopeId: string;
    readonly snapshotHash: string;
    readonly configDir: string;
    readonly dataDir: string;
    readonly stateDir: string;
    readonly cacheDir: string;
    readonly secretEnv?: Readonly<Record<string, string>>;
  }): Promise<ManagedProcessLease> {
    for (;;) {
      if (this.#closing) throw this.#closingError();
      this.#installationExecutable();
      const key = `${input.scopeId}:${input.snapshotHash}`;
      const existing = this.#pooled.get(key);
      if (existing?.state === 'ready') {
        if (this.#closing) throw this.#closingError();
        existing.holders += 1;
        return this.#lease(existing);
      }

      const pending = this.#pending.get(key);
      if (pending) {
        if (pending.settled && pending.pooled !== undefined && pending.pooled.state === 'ready') {
          if (this.#closing) throw this.#closingError();
          pending.pooled.holders += 1;
          return this.#lease(pending.pooled);
        }
        pending.reservations += 1;
        const pooled = await pending.promise!;
        if (this.#closing) throw this.#closingError();
        this.#installationExecutable();
        if (pooled.state === 'ready') return this.#lease(pooled);
        await this.#lease(pooled).release();
        continue;
      }

      const slot: PendingStart = { reservations: 1, settled: false };
      const promise = this.#spawn(input).then((pooled) => {
        pooled.holders = slot.reservations;
        slot.settled = true;
        slot.pooled = pooled;
        if (pooled.state === 'ready') this.#pooled.set(key, pooled);
        return pooled;
      });
      slot.promise = promise;
      this.#pending.set(key, slot);
      let pooled: PooledProcess;
      try {
        pooled = await promise;
      } finally {
        slot.settled = true;
        if (this.#pending.get(key) === slot) this.#pending.delete(key);
      }
      if (this.#closing) throw this.#closingError();
      if (pooled.state === 'ready') return this.#lease(pooled);
      await this.#lease(pooled).release();
    }
  }

  #lease(pooled: PooledProcess): ManagedProcessLease {
    let released = false;
    let releasePromise: Promise<void> | undefined;
    return {
      process: pooled.managed,
      release: () => {
        if (releasePromise) return releasePromise;
        if (released) return Promise.resolve();
        released = true;
        pooled.holders = Math.max(0, pooled.holders - 1);
        if (pooled.holders === 0) {
          this.#removePooled(pooled);
          releasePromise = this.closeProcess(pooled.managed.processId).then(() => undefined);
        } else {
          releasePromise = Promise.resolve();
        }
        return releasePromise;
      }
    };
  }

  async #spawn(input: {
    scopeId: string;
    snapshotHash: string;
    configDir: string;
    dataDir: string;
    stateDir: string;
    cacheDir: string;
    secretEnv?: Readonly<Record<string, string>>;
  }): Promise<PooledProcess> {
    if (this.#closing) throw this.#closingError();
    const requestedPort = await this.#findFreePort();
    if (this.#closing) throw this.#closingError();
    // Re-check immediately before spawn, after every await. A same-id/same-path
    // version change during port discovery must not reach the child spawn.
    const executable = this.#installationExecutable();

    const env = {
      ...envForProcess(process.env),
      XDG_CONFIG_HOME: input.configDir,
      XDG_DATA_HOME: input.dataDir,
      XDG_STATE_HOME: input.stateDir,
      XDG_CACHE_HOME: input.cacheDir,
      OPENCODE_CONFIG_DIR: `${input.configDir}/opencode`,
      // Proven by the private I0 probe: project config is not a resource source.
      OPENCODE_CONFIG_PROJECT_DISABLE: '1',
      // Prevent inherited loader/bootstrap switches from entering the wrapper.
      NODE_OPTIONS: '',
      LD_PRELOAD: '',
      LD_LIBRARY_PATH: '',
      ...(input.secretEnv ?? {})
    };
    let child: RuntimeChildProcess;
    try {
      child = this.#spawner.spawn(
        executable,
        ['serve', '--hostname', '127.0.0.1', '--port', String(requestedPort)],
        { env, cwd: this.#dataRoot }
      );
    } catch {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned native process could not be spawned.',
        'spawn_failed'
      );
    }

    const childPid = child.pid;
    const owned = ownedChild(child);
    this.#starting.add(owned);
    let stdoutBuffer = '';
    let stderrTail = '';
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let password: string | undefined;
    let reportedPort: number | undefined;
    let bannerStarted = false;
    let resolveBanner: () => void = () => undefined;
    const banner = new Promise<void>((resolve) => {
      resolveBanner = resolve;
    });

    const finishBanner = (): void => {
      if (bannerStarted) return;
      bannerStarted = true;
      stdoutBuffer = '';
      stderrTail = '';
      resolveBanner();
    };

    const consume = (chunk: string): void => {
      if (bannerStarted) return;
      stdoutBuffer += chunk;
      if (Buffer.byteLength(stdoutBuffer, 'utf8') > this.#startupOutputLimitBytes) {
        owned.reportFailure('output_overflow');
        return;
      }
      let boundary = stdoutBuffer.indexOf('\n');
      while (boundary >= 0) {
        // Strip ANSI only after a complete line is buffered, so an escape
        // sequence split across chunks cannot leak into the password token.
        const line = stripAnsi(stdoutBuffer.slice(0, boundary)).replace(/\r$/, '');
        stdoutBuffer = stdoutBuffer.slice(boundary + 1);
        const passwordMatch = line.match(/server password ([^\s]+)/);
        if (passwordMatch && password === undefined) password = passwordMatch[1];
        const portMatch = line.match(/server listening on http:\/\/127\.0\.0\.1:(\d+)/);
        if (portMatch) {
          const candidate = Number(portMatch[1]);
          if (!Number.isInteger(candidate) || candidate < 1 || candidate > 65_535) {
            owned.reportFailure('port_invalid');
            return;
          }
          if (candidate !== requestedPort) {
            owned.reportFailure('port_mismatch');
            return;
          }
          reportedPort = candidate;
        }
        if (password !== undefined && reportedPort !== undefined) {
          finishBanner();
          return;
        }
        boundary = stdoutBuffer.indexOf('\n');
      }
    };

    child.stdout.on('data', (chunk: Buffer | string) =>
      consume(stdoutDecoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')))
    );
    child.stderr.on('data', (chunk: Buffer | string) => {
      if (bannerStarted) return;
      stderrTail += stripAnsi(
        stderrDecoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'))
      );
      if (stderrTail.length > 8 * 1024) stderrTail = stderrTail.slice(-8 * 1024);
    });

    const timeout = timeoutAfter(this.#startupTimeoutMs);
    let outcome: 'banner' | 'closing' | 'timeout' | StartupFailure;
    try {
      outcome = await Promise.race([
        banner.then(() => 'banner' as const),
        owned.failure,
        this.#closingSignal,
        timeout.promise
      ]);
    } finally {
      timeout.cancel();
    }

    if (outcome === 'closing') {
      return this.#failStartup(owned, 'manager_closing', 'Native preparation was cancelled because the runtime is closing.');
    }
    if (outcome === 'timeout') {
      return this.#failStartup(owned, 'startup_timeout', 'The owned native server did not report a password/port before timeout.');
    }
    if (outcome !== 'banner') {
      const failure = outcome as StartupFailure;
      const reason =
        failure.kind === 'port_mismatch'
          ? 'startup_port_mismatch'
          : failure.kind === 'port_invalid'
            ? 'startup_port_invalid'
            : failure.kind === 'output_overflow'
              ? 'startup_output_overflow'
              : failure.kind === 'spawn_error'
                ? 'spawn_failed'
                : 'startup_exited';
      return this.#failStartup(owned, reason, this.#startupMessage(reason));
    }

    if (password === undefined || reportedPort === undefined) {
      return this.#failStartup(owned, 'startup_incomplete', 'The owned native server did not report a usable password and port.');
    }
    const confirmedPassword = password;
    const confirmedPort = reportedPort;
    if (owned.exited()) {
      return this.#failStartup(owned, 'startup_exited', this.#startupMessage('startup_exited'));
    }
    if (this.#closing) {
      return this.#failStartup(owned, 'manager_closing', 'Native preparation was cancelled because the runtime is closing.');
    }
    if (childPid === undefined) {
      return this.#failStartup(owned, 'startup_identity_unavailable', 'The owned native process did not receive a pid.');
    }

    const client = new OpenCodeHttpClient({
      baseUrl: `http://127.0.0.1:${confirmedPort}`,
      password: confirmedPassword,
      timeoutMs: 5_000,
      ...(this.#fetchImpl === undefined ? {} : { fetchImpl: this.#fetchImpl })
    });
    let info: OpenCodeServerInfo;
    try {
      info = await client.info();
    } catch {
      const reason = owned.exited() ? 'startup_exited' : 'startup_identity_failed';
      return this.#failStartup(owned, reason, this.#startupMessage(reason));
    }
    if (owned.exited()) {
      return this.#failStartup(owned, 'startup_exited', this.#startupMessage('startup_exited'));
    }
    if (this.#closing) {
      return this.#failStartup(owned, 'manager_closing', 'Native preparation was cancelled because the runtime is closing.');
    }
    if (info.pid !== childPid) {
      return this.#failStartup(owned, 'startup_identity_mismatch', 'The native server pid did not match the spawned owned process.');
    }
    const installation = this.#store.getInstallation(this.#runtimeId);
    const expectedVersion = installation ? normalizeVersion(installation.version) : undefined;
    const reportedVersion = normalizeVersion(info.version);
    if (expectedVersion === undefined || reportedVersion === undefined || expectedVersion !== reportedVersion) {
      return this.#failStartup(owned, 'startup_version_mismatch', 'The native server version did not match the registered installation.');
    }

    const processId = this.#idFactory();
    const now = this.#now();
    const managed: ManagedProcess = {
      processId,
      runtimeId: this.#runtimeId,
      scopeId: input.scopeId,
      snapshotHash: input.snapshotHash,
      pid: childPid,
      port: confirmedPort,
      configDir: input.configDir,
      dataDir: input.dataDir,
      stateDir: input.stateDir,
      cacheDir: input.cacheDir,
      password: confirmedPassword,
      child
    };
    const row: RuntimeProcessRow = {
      processId,
      runtimeId: this.#runtimeId,
      scopeId: input.scopeId,
      snapshotHash: input.snapshotHash,
      pid: managed.pid,
      port: managed.port,
      configDir: input.configDir,
      dataDir: input.dataDir,
      stateDir: input.stateDir,
      cacheDir: input.cacheDir,
      state: 'ready',
      createdAt: now,
      lastUsedAt: now
    };
    const nativeIdentity = recordedIdentity(await observeProcess(managed.pid));
    if (this.#closing) {
      return this.#discardStarted(
        owned,
        managed,
        row,
        nativeIdentity,
        'manager_closing',
        'Native preparation was cancelled because the runtime is closing.'
      );
    }
    if (owned.exited() !== undefined) {
      return this.#discardStarted(
        owned,
        managed,
        row,
        nativeIdentity,
        'startup_exited',
        this.#startupMessage('startup_exited')
      );
    }
    try {
      this.#store.addProcess(row);
    } catch {
      return this.#discardStarted(
        owned,
        managed,
        row,
        nativeIdentity,
        'process_state_store_failed',
        'The owned native process state could not be stored.'
      );
    }
    const pooled: PooledProcess = {
      managed,
      owned,
      ...(nativeIdentity === undefined ? {} : { nativeIdentity }),
      holders: 0,
      state: 'ready'
    };
    this.#starting.delete(owned);
    this.#byProcessId.set(processId, pooled);
    owned.setExitObserver(() => this.#observeUnexpectedExit(pooled));
    return pooled;
  }

  #startupMessage(reason: string): string {
    switch (reason) {
      case 'spawn_failed':
        return 'The owned native process could not be started.';
      case 'startup_exited':
        return 'The owned native process exited before it became ready.';
      case 'startup_identity_unavailable':
        return 'The owned native process did not receive a pid.';
      case 'startup_identity_failed':
        return 'The owned native server failed its /api/info check.';
      case 'startup_identity_mismatch':
        return 'The native server identity did not match the spawned owned process.';
      case 'startup_version_mismatch':
        return 'The native server version did not match the registered installation.';
      case 'startup_port_mismatch':
        return 'The native server reported a different port than the one requested.';
      case 'startup_port_invalid':
        return 'The native server reported an invalid port.';
      case 'startup_output_overflow':
        return 'The native server startup output exceeded the bounded limit.';
      default:
        return 'The owned native server did not become ready.';
    }
  }

  async #failStartup(
    owned: OwnedChild,
    reasonCode: string,
    message: string
  ): Promise<never> {
    const alreadyExited = owned.exited() !== undefined;
    const noProcess = owned.child.pid === undefined && owned.error() !== undefined;
    const released = alreadyExited || noProcess ? true : await this.#terminate(owned);
    if (released) this.#starting.delete(owned);
    throw new RuntimeModuleError(
      'runtime_unavailable',
      message,
      released ? reasonCode : `${reasonCode}_release_unknown`
    );
  }

  async #discardStarted(
    owned: OwnedChild,
    managed: ManagedProcess,
    row: RuntimeProcessRow,
    nativeIdentity: { readonly startTicks: string; readonly cmdlineHash: string } | undefined,
    reasonCode: string,
    message: string
  ): Promise<never> {
    const closingRow: RuntimeProcessRow = { ...row, state: 'closing' };
    try {
      this.#store.addProcess(closingRow);
    } catch {
      // The close path still owns the child/descendant and reports its own state.
    }
    const pooled: PooledProcess = {
      managed,
      owned,
      ...(nativeIdentity === undefined ? {} : { nativeIdentity }),
      holders: 0,
      state: 'closing'
    };
    this.#starting.delete(owned);
    this.#byProcessId.set(row.processId, pooled);
    await this.closeProcess(row.processId);
    throw new RuntimeModuleError('runtime_unavailable', message, reasonCode);
  }

  async #terminate(owned: OwnedChild): Promise<boolean> {
    if (owned.exited()) return true;
    if (owned.child.pid === undefined && owned.error() !== undefined) return true;
    try {
      owned.child.kill('SIGTERM');
    } catch {
      // The follow-up exit observation decides whether the resource is released.
    }
    if (await this.#waitForExit(owned, this.#terminationGraceMs)) return true;
    try {
      owned.child.kill('SIGKILL');
    } catch {
      // Report unknown below if no exit follows.
    }
    return this.#waitForExit(owned, this.#terminationTimeoutMs);
  }

  async #waitForExit(owned: OwnedChild, milliseconds: number): Promise<boolean> {
    if (owned.exited()) return true;
    const timeout = timeoutAfter(milliseconds);
    try {
      const result = await Promise.race([owned.exit.then(() => 'exit' as const), timeout.promise]);
      return result === 'exit';
    } finally {
      timeout.cancel();
    }
  }

  #observeUnexpectedExit(pooled: PooledProcess): void {
    if (pooled.state !== 'ready') return;
    pooled.state = 'failed';
    this.#removePooled(pooled);
    try {
      this.#store.updateProcessState(pooled.managed.processId, 'failed');
    } catch {
      // The exit fact still prevents reuse; a failed audit write must not crash the host.
    }
    const cleanup = this.#descendantCleanup(pooled);
    void cleanup.catch(() => undefined);
  }

  #removePooled(pooled: PooledProcess): void {
    const key = `${pooled.managed.scopeId}:${pooled.managed.snapshotHash}`;
    if (this.#pooled.get(key) === pooled) this.#pooled.delete(key);
  }

  #installationExecutable(): string {
    const installation = this.#store.getInstallation(this.#runtimeId);
    if (!installation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The runtime installation is not registered.',
        'runtime_not_registered'
      );
    }
    if (!openCodeAdapterVersionSupported(installation.version)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'This OpenCode version does not declare the adapter protocol.',
        'opencode_version_unsupported'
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
    return installation.executablePath;
  }

  #closingError(): RuntimeModuleError {
    return new RuntimeModuleError(
      'runtime_unavailable',
      'The runtime is closing and does not accept new preparations.',
      'manager_closing'
    );
  }

  getManaged(processId: string): ManagedProcess | undefined {
    const pooled = this.#byProcessId.get(processId);
    if (!pooled || pooled.state !== 'ready' || pooled.owned.exited()) return undefined;
    return pooled.managed;
  }

  closeProcess(processId: string): Promise<RuntimeProcessExit> {
    const cached = this.#cleanup.get(processId);
    if (cached) return cached;
    const promise = this.#closeProcess(processId);
    this.#cleanup.set(processId, promise);
    return promise;
  }

  async #closeProcess(processId: string): Promise<RuntimeProcessExit> {
    const pooled = this.#byProcessId.get(processId);
    if (!pooled) return { code: null, signal: null };
    this.#removePooled(pooled);
    if (pooled.state === 'closed') return pooled.owned.exited() ?? { code: null, signal: null };
    pooled.state = 'closing';
    this.#updateState(processId, 'closing');

    let exit = pooled.owned.exited();
    if (!exit) {
      try {
        pooled.owned.child.kill('SIGTERM');
      } catch {
        // Still wait for the real exit fact below.
      }
      exit = await this.#exitOrTimeout(pooled, this.#terminationGraceMs);
      if (!exit) {
        try {
          pooled.owned.child.kill('SIGKILL');
        } catch {
          // Report unknown below if no exit follows.
        }
        exit = await this.#exitOrTimeout(pooled, this.#terminationTimeoutMs);
      }
      if (!exit) {
        pooled.state = 'failed';
        this.#updateState(processId, 'release_unknown');
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The owned native process did not confirm exit after termination.',
          'resource_release_unknown'
        );
      }
    }
    try {
      await this.#descendantCleanup(pooled);
    } catch {
      pooled.state = 'failed';
      this.#updateState(processId, 'release_unknown');
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'An owned MCP descendant did not confirm exit after Native shutdown.',
        'resource_release_unknown'
      );
    }
    pooled.state = 'closed';
    this.#updateState(processId, 'closed');
    this.#byProcessId.delete(processId);
    return exit;
  }

  #descendantCleanup(pooled: PooledProcess): Promise<void> {
    const existing = this.#descendantCleanups.get(pooled.managed.processId);
    if (existing) return existing;
    const promise = this.#cleanupDescendants(pooled);
    this.#descendantCleanups.set(pooled.managed.processId, promise);
    return promise;
  }

  async #cleanupDescendants(pooled: PooledProcess): Promise<void> {
    const directory = path.join(pooled.managed.stateDir, 'mcp');
    let names: string[];
    try {
      names = readdirSync(directory).filter((name) => name.endsWith('.json')).sort();
    } catch {
      return;
    }
    for (const name of names) {
      let state: McpLaunchState;
      try {
        state = JSON.parse(readFileSync(path.join(directory, name), 'utf8')) as McpLaunchState;
      } catch {
        throw new Error('mcp_launch_state_unreadable');
      }
      if (state.ownerPid !== pooled.managed.pid) continue;
      if (
        !identityComplete(state.ownerIdentity) ||
        !identityComplete(pooled.nativeIdentity)
      ) {
        throw new Error('mcp_owner_identity_unknown');
      }
      if (state.ownerIdentity.startTicks !== pooled.nativeIdentity.startTicks) continue;
      if (state.ownerIdentity.cmdlineHash !== pooled.nativeIdentity.cmdlineHash) {
        throw new Error('mcp_owner_identity_unknown');
      }
      const pids = [
        { pid: state.targetPid, identity: state.targetIdentity, label: 'target' },
        { pid: state.wrapperPid, identity: state.wrapperIdentity, label: 'wrapper' }
      ];
      for (const item of pids) {
        if (
          typeof item.pid !== 'number' ||
          !Number.isInteger(item.pid) ||
          item.pid < 1 ||
          item.pid === process.pid ||
          item.pid === pooled.managed.pid
        ) {
          continue;
        }
        const observation = await classifyOwnedPid(item.pid, item.identity);
        if (observation === 'exited' || observation === 'generation_changed') continue;
        if (observation === 'unknown') throw new Error(`mcp_${item.label}_identity_unknown`);
        try {
          process.kill(item.pid, 'SIGTERM');
        } catch {
          const afterSignal = await classifyOwnedPid(item.pid, item.identity);
          if (afterSignal === 'exited' || afterSignal === 'generation_changed') continue;
          if (afterSignal === 'unknown') throw new Error(`mcp_${item.label}_identity_unknown`);
        }
        const term = await waitOwnedPidExit(item.pid, item.identity, this.#terminationGraceMs);
        if (term === 'unknown') throw new Error(`mcp_${item.label}_identity_unknown`);
        if (term === 'gone') continue;
        const beforeUpgrade = await classifyOwnedPid(item.pid, item.identity);
        if (beforeUpgrade === 'exited' || beforeUpgrade === 'generation_changed') continue;
        if (beforeUpgrade === 'unknown') throw new Error(`mcp_${item.label}_identity_unknown`);
        try {
          process.kill(item.pid, 'SIGKILL');
        } catch {
          // The final identity-aware liveness check below decides.
        }
        const final = await waitOwnedPidExit(item.pid, item.identity, this.#terminationTimeoutMs);
        if (final === 'unknown') throw new Error(`mcp_${item.label}_identity_unknown`);
        if (final === 'timeout') throw new Error(`mcp_${item.label}_unreaped`);
      }
    }
  }

  async #exitOrTimeout(
    pooled: PooledProcess,
    milliseconds: number
  ): Promise<RuntimeProcessExit | undefined> {
    const existing = pooled.owned.exited();
    if (existing) return existing;
    const timeout = timeoutAfter(milliseconds);
    try {
      const result = await Promise.race([
        pooled.owned.exit.then((exit) => ({ kind: 'exit' as const, exit })),
        timeout.promise.then(() => ({ kind: 'timeout' as const }))
      ]);
      return result.kind === 'exit' ? result.exit : undefined;
    } finally {
      timeout.cancel();
    }
  }

  #updateState(processId: string, state: string): void {
    try {
      this.#store.updateProcessState(processId, state);
    } catch {
      // Lifecycle observation remains authoritative; do not crash on audit writes.
    }
  }

  dispose(): Promise<void> {
    this.#disposePromise ??= this.#dispose();
    return this.#disposePromise;
  }

  async #dispose(): Promise<void> {
    this.#closing = true;
    this.#resolveClosing();
    const pending = [
      ...new Set(
        [...this.#pending.values()]
          .map((slot) => slot.promise)
          .filter((promise): promise is Promise<PooledProcess> => promise !== undefined)
      )
    ];
    await Promise.all(pending.map((promise) => promise.catch(() => undefined)));

    const startingResults = await Promise.allSettled(
      [...this.#starting].map(async (owned) => {
        if (!(await this.#terminate(owned))) {
          throw new Error('startup child did not confirm exit');
        }
        this.#starting.delete(owned);
      })
    );

    // The reusable cache is not the ownership set. A process removed from it by
    // an in-progress or failed close still belongs to this manager.
    const processIds = new Set<string>([
      ...this.#byProcessId.keys(),
      ...[...this.#pooled.values()].map((entry) => entry.managed.processId),
      ...this.#cleanup.keys()
    ]);
    const results = await Promise.allSettled(
      [...processIds].map((processId) => this.closeProcess(processId))
    );
    const descendantResults = await Promise.allSettled([
      ...this.#descendantCleanups.values()
    ]);
    const failures = [
      ...startingResults.filter((result) => result.status === 'rejected'),
      ...results.filter((result) => result.status === 'rejected'),
      ...descendantResults.filter((result) => result.status === 'rejected')
    ];
    if (failures.length > 0) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Failed to confirm exit for ${failures.length} owned native process(es).`,
        'resource_release_incomplete'
      );
    }
  }
}

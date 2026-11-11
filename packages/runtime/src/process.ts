import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import net from 'node:net';

import type { RuntimeProcessRow } from './store.js';
import type { RuntimeStore } from './store.js';
import { RuntimeModuleError } from './errors.js';
import { OpenCodeHttpClient, type FetchLike } from './adapters/opencode/client.js';

export interface RuntimeChildProcess {
  readonly pid: number;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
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
      stdio: ['ignore', 'pipe', 'pipe']
    }) as unknown as RuntimeChildProcess;
  }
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

export interface ProcessManagerOptions {
  readonly store: RuntimeStore;
  readonly runtimeId: string;
  readonly dataRoot: string;
  readonly spawner?: RuntimeProcessSpawner;
  readonly now?: () => string;
  readonly idFactory?: () => string;
  readonly findFreePort?: () => Promise<number>;
  readonly startupTimeoutMs?: number;
  readonly fetchImpl?: FetchLike;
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

export class OpenCodeProcessManager {
  readonly #store: RuntimeStore;
  readonly #runtimeId: string;
  readonly #dataRoot: string;
  readonly #spawner: RuntimeProcessSpawner;
  readonly #now: () => string;
  readonly #idFactory: () => string;
  readonly #findFreePort: () => Promise<number>;
  readonly #startupTimeoutMs: number;
  readonly #fetchImpl: FetchLike | undefined;
  readonly #managed = new Map<string, ManagedProcess>();
  readonly #pending = new Map<string, Promise<ManagedProcess>>();

  constructor(options: ProcessManagerOptions) {
    this.#store = options.store;
    this.#runtimeId = options.runtimeId;
    this.#dataRoot = options.dataRoot;
    this.#spawner = options.spawner ?? new NodeProcessSpawner();
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#idFactory = options.idFactory ?? randomUUID;
    this.#findFreePort = options.findFreePort ?? freePort;
    this.#startupTimeoutMs = options.startupTimeoutMs ?? 15_000;
    this.#fetchImpl = options.fetchImpl;
  }

  async prepare(input: {
    readonly scopeId: string;
    readonly snapshotHash: string;
    readonly configDir: string;
    readonly dataDir: string;
    readonly stateDir: string;
    readonly cacheDir: string;
    readonly secretEnv?: Readonly<Record<string, string>>;
  }): Promise<ManagedProcess> {
    const key = `${input.scopeId}:${input.snapshotHash}`;
    const existing = this.#managed.get(key);
    if (existing) return existing;
    const pending = this.#pending.get(key);
    if (pending) return pending;

    const promise = this.#spawn(input);
    this.#pending.set(key, promise);
    try {
      return await promise;
    } finally {
      this.#pending.delete(key);
    }
  }

  async #spawn(input: {
    scopeId: string;
    snapshotHash: string;
    configDir: string;
    dataDir: string;
    stateDir: string;
    cacheDir: string;
    secretEnv?: Readonly<Record<string, string>>;
  }): Promise<ManagedProcess> {
    const executable = this.#installationExecutable();
    const port = await this.#findFreePort();
    const env = {
      ...envForProcess(process.env),
      XDG_CONFIG_HOME: input.configDir,
      XDG_DATA_HOME: input.dataDir,
      XDG_STATE_HOME: input.stateDir,
      XDG_CACHE_HOME: input.cacheDir,
      OPENCODE_CONFIG_DIR: `${input.configDir}/opencode`,
      ...(input.secretEnv ?? {})
    };
    const child = this.#spawner.spawn(
      executable,
      ['serve', '--hostname', '127.0.0.1', '--port', String(port)],
      { env, cwd: this.#dataRoot }
    );
    let stdout = '';
    let stderr = '';
    let password: string | undefined;
    let reportedPort: number | undefined;
    child.stdout.on('data', (chunk: Buffer | string) => {
      stdout += chunk.toString();
      password ??= stdout.match(/server password ([^\s]+)/)?.[1];
      reportedPort ??= Number(stdout.match(/server listening on http:\/\/127\.0\.0\.1:(\d+)/)?.[1]);
    });
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });

    const deadline = Date.now() + this.#startupTimeoutMs;
    while (Date.now() < deadline) {
      if (password && reportedPort) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (!password || !reportedPort) {
      child.kill('SIGKILL');
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned OpenCode server did not report a password/port before timeout.',
        'startup_timeout'
      );
    }

    const client = new OpenCodeHttpClient({
      baseUrl: `http://127.0.0.1:${reportedPort}`,
      password,
      timeoutMs: 5_000,
      ...(this.#fetchImpl === undefined ? {} : { fetchImpl: this.#fetchImpl })
    });
    let info;
    try {
      info = await client.info();
    } catch (error) {
      child.kill('SIGKILL');
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `The owned OpenCode server failed its /api/info check: ${
          error instanceof Error ? error.message : String(error)
        }`,
        'startup_identity_failed'
      );
    }
    if (info.pid !== child.pid) {
      child.kill('SIGKILL');
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The OpenCode server pid did not match the spawned owned process.',
        'startup_identity_mismatch'
      );
    }

    const processId = this.#idFactory();
    const now = this.#now();
    const row: RuntimeProcessRow = {
      processId,
      runtimeId: this.#runtimeId,
      scopeId: input.scopeId,
      snapshotHash: input.snapshotHash,
      pid: child.pid,
      port: reportedPort,
      configDir: input.configDir,
      dataDir: input.dataDir,
      stateDir: input.stateDir,
      cacheDir: input.cacheDir,
      state: 'ready',
      createdAt: now,
      lastUsedAt: now
    };
    this.#store.addProcess(row);
    const managed: ManagedProcess = {
      processId,
      runtimeId: this.#runtimeId,
      scopeId: input.scopeId,
      snapshotHash: input.snapshotHash,
      pid: child.pid,
      port: reportedPort,
      configDir: input.configDir,
      dataDir: input.dataDir,
      stateDir: input.stateDir,
      cacheDir: input.cacheDir,
      password,
      child
    };
    this.#managed.set(`${input.scopeId}:${input.snapshotHash}`, managed);
    return managed;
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
    return installation.executablePath;
  }

  getManaged(processId: string): ManagedProcess | undefined {
    for (const process of this.#managed.values()) {
      if (process.processId === processId) return process;
    }
    return undefined;
  }

  async closeProcess(processId: string): Promise<void> {
    const process = this.getManaged(processId);
    if (!process) return;
    this.#managed.delete(`${process.scopeId}:${process.snapshotHash}`);
    this.#store.updateProcessState(process.processId, 'closing');
    process.child.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        process.child.kill('SIGKILL');
        resolve();
      }, 2_000);
      process.child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.#store.updateProcessState(process.processId, 'closed');
  }

  async dispose(): Promise<void> {
    for (const process of [...this.#managed.values()]) {
      await this.closeProcess(process.processId);
    }
  }
}

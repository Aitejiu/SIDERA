import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';

import { RuntimeModuleError } from '../errors.js';
import {
  classifyOwnedObservation,
  observeProcess,
  recordedIdentity,
  type ProcessObservation
} from '../process-observer.js';
import {
  encodeCreditFrame,
  encodeFrame,
  encodeResizeFrame,
  FRAME_CLOSE,
  FRAME_DATA,
  FRAME_RESIZE,
  FrameDecoder,
  type HerdrCoreEvent,
  type HerdrCoreTransport,
  type HerdrReadScreenResult,
  type HerdrRunTerminalParams,
  type HerdrStatusRecord,
  type HerdrTerminalRecord
} from './herdr-protocol.js';

const execFileAsync = promisify(execFile);

const STRIPPED_HC_ENV_KEYS = [
  'HC_TERMINAL_SOCKET',
  'HC_TERMINAL_ID',
  'HERDR_ENV',
  'HC_SOCKET',
  'HC_SESSION'
] as const;

export interface IsolatedHerdrLayout {
  readonly sessionName: string;
  readonly socketDir: string;
  readonly socketPath: string;
  readonly xdgRoot: string;
  readonly configPath: string;
  readonly env: Readonly<Record<string, string>>;
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pure executable regular-file existence check (never executes the binary or spawns a shell).
 * Passing `null` explicitly disables automatic discovery.
 */
export function resolveHerdrCoreExecutable(
  explicitPath?: string | null,
  env: NodeJS.ProcessEnv = process.env,
  homeDirectory: string = os.homedir()
): string | null {
  if (explicitPath === null) return null;
  if (explicitPath !== undefined) {
    const trimmed = explicitPath.trim();
    if (trimmed === '' || !path.isAbsolute(trimmed)) return null;
    return isExecutableFile(trimmed) ? trimmed : null;
  }
  const envOverride = env.WORKBENCH_HERDR_CORE_PATH?.trim();
  if (envOverride) {
    return path.isAbsolute(envOverride) && isExecutableFile(envOverride) ? envOverride : null;
  }
  const localBin = path.join(homeDirectory, '.local', 'bin', 'hc');
  if (isExecutableFile(localBin)) return localBin;
  const pathEntries = (env.PATH ?? '').split(path.delimiter);
  for (const entry of pathEntries) {
    if (!entry || !path.isAbsolute(entry)) continue;
    const candidate = path.join(entry, 'hc');
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Create an isolated XDG + short Unix socket directory layout for a Workbench-owned
 * Herdr Core instance. Strips all inherited developer HC_* variables and disables
 * parent notes (`notes = false`) so hc never injects `<hc>` tags into Codex.
 */
export function buildIsolatedHerdrLayout(options: {
  readonly dataRoot: string;
  readonly instanceId: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
}): IsolatedHerdrLayout {
  const shortId = createHash('sha256')
    .update(options.instanceId)
    .digest('hex')
    .slice(0, 12);
  const socketBase = process.platform === 'darwin' ? '/tmp' : os.tmpdir();
  const socketDir = path.join(socketBase, `wb-hc-${shortId}`);
  const socketPath = path.join(socketDir, 'core.sock');
  if (Buffer.byteLength(socketPath, 'utf8') >= 100) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'Isolated Herdr Core socket path exceeds Unix domain socket limits.',
      'herdr_core_unavailable'
    );
  }
  const xdgRoot = path.join(options.dataRoot, 'herdr-core', shortId);
  const xdgConfig = path.join(xdgRoot, 'config');
  const xdgData = path.join(xdgRoot, 'data');
  const xdgState = path.join(xdgRoot, 'state');
  const xdgCache = path.join(xdgRoot, 'cache');
  const herdrConfigDir = path.join(xdgConfig, 'herdr-core');
  const configPath = path.join(herdrConfigDir, 'config.toml');

  mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  mkdirSync(herdrConfigDir, { recursive: true, mode: 0o700 });
  mkdirSync(xdgData, { recursive: true, mode: 0o700 });
  mkdirSync(xdgState, { recursive: true, mode: 0o700 });
  mkdirSync(xdgCache, { recursive: true, mode: 0o700 });
  writeFileSync(configPath, 'notes = false\n', { encoding: 'utf8', mode: 0o600 });

  const env: Record<string, string> = {};
  const source = options.baseEnv ?? process.env;
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) env[key] = value;
  }
  for (const stripped of STRIPPED_HC_ENV_KEYS) {
    delete env[stripped];
  }
  const sessionName = `workbench-${shortId}`;
  env.HC_SESSION = sessionName;
  env.HC_SOCKET = socketPath;
  env.XDG_CONFIG_HOME = xdgConfig;
  env.XDG_DATA_HOME = xdgData;
  env.XDG_STATE_HOME = xdgState;
  env.XDG_CACHE_HOME = xdgCache;

  return {
    sessionName,
    socketDir,
    socketPath,
    xdgRoot,
    configPath,
    env
  };
}

export class UnavailableHerdrCoreTransport implements HerdrCoreTransport {
  readonly #reasonCode: string;
  readonly #message: string;

  constructor(
    reasonCode = 'interactive_terminal_backend_unavailable',
    message = 'Isolated Herdr Core backend is not available on this host.'
  ) {
    this.#reasonCode = reasonCode;
    this.#message = message;
  }

  #fail(): never {
    throw new RuntimeModuleError('runtime_unavailable', this.#message, this.#reasonCode);
  }

  getRunningCore(): null {
    return null;
  }

  async ensureStarted(): Promise<never> {
    this.#fail();
  }

  async runTerminal(): Promise<never> {
    this.#fail();
  }

  async getTerminal(): Promise<never> {
    this.#fail();
  }

  async readScreen(): Promise<never> {
    this.#fail();
  }

  async attachObserve(): Promise<never> {
    this.#fail();
  }

  async subscribeEvents(): Promise<never> {
    this.#fail();
  }

  async sendInput(): Promise<never> {
    this.#fail();
  }

  async sendKeys(): Promise<never> {
    this.#fail();
  }

  async interrupt(): Promise<never> {
    this.#fail();
  }

  async resize(): Promise<never> {
    this.#fail();
  }

  async killTerminal(): Promise<never> {
    this.#fail();
  }

  async removeTerminal(): Promise<never> {
    this.#fail();
  }

  async stop(): Promise<void> {
    return undefined;
  }
}

interface TrackedProcess {
  readonly key: string;
  readonly pid: number;
  readonly identity?: { readonly startTicks: string; readonly cmdlineHash: string };
}

interface TrackedProcessSeed {
  readonly pid: number;
  readonly identity?: { readonly startTicks: string; readonly cmdlineHash: string };
}

interface RpcResponse {
  readonly id?: number;
  readonly result?: unknown;
  readonly error?: { readonly code?: number; readonly message?: string; readonly data?: { readonly kind?: string } };
}

interface ActiveSizeChannel {
  readonly socket: net.Socket;
  readonly channel: number;
  close(): void;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeHerdrEvent(payload: unknown): HerdrCoreEvent {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return { kind: 'unknown', raw: payload };
  }
  const obj = payload as Record<string, unknown>;
  const method = typeof obj.method === 'string' ? obj.method : undefined;
  if (method === 'heartbeat') return { kind: 'heartbeat', raw: payload };
  if (method === 'missed') return { kind: 'missed', raw: payload };
  const params =
    typeof obj.params === 'object' && obj.params !== null && !Array.isArray(obj.params)
      ? (obj.params as Record<string, unknown>)
      : obj;
  const kind =
    typeof params.kind === 'string'
      ? params.kind
      : typeof params.event === 'string'
        ? params.event
        : typeof params.type === 'string'
          ? params.type
          : method ?? 'event';
  const terminal =
    typeof params.terminal === 'string'
      ? params.terminal
      : typeof params.address === 'string'
        ? params.address
        : undefined;
  const cols = typeof params.cols === 'number' ? params.cols : undefined;
  const rows = typeof params.rows === 'number' ? params.rows : undefined;
  const turn = typeof params.turn === 'number' ? params.turn : undefined;
  const state = params.state === 'live' || params.state === 'finished' ? params.state : undefined;
  const status =
    typeof params.status === 'object' && params.status !== null && !Array.isArray(params.status)
      ? (params.status as HerdrStatusRecord)
      : params.status === null
        ? null
        : undefined;
  const exit_code =
    typeof params.exit_code === 'number' || params.exit_code === null ? params.exit_code : undefined;
  const signal =
    typeof params.signal === 'number' || params.signal === null ? params.signal : undefined;
  const reason =
    typeof params.reason === 'string' || params.reason === null ? params.reason : undefined;
  return {
    kind,
    ...(terminal === undefined ? {} : { terminal }),
    ...(cols === undefined ? {} : { cols }),
    ...(rows === undefined ? {} : { rows }),
    ...(turn === undefined ? {} : { turn }),
    ...(state === undefined ? {} : { state }),
    ...(status === undefined ? {} : { status }),
    ...(exit_code === undefined ? {} : { exit_code }),
    ...(signal === undefined ? {} : { signal }),
    ...(reason === undefined ? {} : { reason }),
    raw: payload
  };
}

export interface IsolatedHerdrCoreTransportOptions {
  readonly executablePath: string;
  readonly dataRoot: string;
  readonly instanceId?: string;
  readonly startupTimeoutMs?: number;
  readonly rpcTimeoutMs?: number;
  readonly shutdownGraceMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly observeProcessImpl?: (pid: number, expectedStart?: string) => Promise<ProcessObservation>;
  /** Test-only seam to bind directly to an existing local mock Unix socket without spawning hc. */
  readonly prestartedForTest?: {
    readonly coreId: string;
    readonly pid: number;
    readonly socketPath: string;
    readonly socketDir: string;
    readonly trackedPids?: readonly TrackedProcessSeed[];
  };
}

export class IsolatedHerdrCoreTransport implements HerdrCoreTransport {
  readonly #executablePath: string;
  readonly #dataRoot: string;
  readonly #instanceId: string;
  readonly #startupTimeoutMs: number;
  readonly #rpcTimeoutMs: number;
  readonly #shutdownGraceMs: number;
  readonly #shutdownTimeoutMs: number;
  readonly #observeProcess: (pid: number, expectedStart?: string) => Promise<ProcessObservation>;

  #layout: IsolatedHerdrLayout | undefined;
  #coreInfo: { readonly coreId: string; readonly pid: number } | undefined;
  #startPromise: Promise<{ readonly coreId: string; readonly pid: number }> | undefined;
  #stopPromise: Promise<void> | undefined;
  #stopped = false;
  readonly #trackedProcesses = new Map<string, TrackedProcess>();
  readonly #activeSockets = new Set<net.Socket>();
  readonly #sizeChannels = new Map<string, ActiveSizeChannel>();

  constructor(options: IsolatedHerdrCoreTransportOptions) {
    this.#executablePath = options.executablePath;
    this.#dataRoot = options.dataRoot;
    this.#instanceId = options.instanceId ?? randomBytes(12).toString('hex');
    this.#startupTimeoutMs = options.startupTimeoutMs ?? 10_000;
    this.#rpcTimeoutMs = options.rpcTimeoutMs ?? 15_000;
    this.#shutdownGraceMs = options.shutdownGraceMs ?? 2_000;
    this.#shutdownTimeoutMs = options.shutdownTimeoutMs ?? 5_000;
    this.#observeProcess = options.observeProcessImpl ?? observeProcess;
    if (options.prestartedForTest !== undefined) {
      const pre = options.prestartedForTest;
      this.#coreInfo = { coreId: pre.coreId, pid: pre.pid };
      this.#layout = {
        sessionName: 'test-prestarted',
        socketDir: pre.socketDir,
        socketPath: pre.socketPath,
        xdgRoot: options.dataRoot,
        configPath: path.join(options.dataRoot, 'config.toml'),
        env: {}
      };
      for (const tracked of pre.trackedPids ?? []) {
        const key = tracked.identity ? `${tracked.pid}:${tracked.identity.startTicks}` : `${tracked.pid}:unverified`;
        this.#trackedProcesses.set(
          key,
          tracked.identity ? { key, pid: tracked.pid, identity: tracked.identity } : { key, pid: tracked.pid }
        );
      }
    }
  }

  getRunningCore(): { readonly coreId: string; readonly pid: number } | null {
    if (this.#stopped || this.#coreInfo === undefined) return null;
    return this.#coreInfo;
  }

  async #trackPid(pid: number | null | undefined): Promise<string | undefined> {
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid < 2) return undefined;
    const observation = await this.#observeProcess(pid);
    if (observation.status === 'exited') return undefined;
    const identity = recordedIdentity(observation);
    const key = identity ? `${pid}:${identity.startTicks}` : `${pid}:unverified`;

    // If we confirmed a new startTicks for a reused numeric PID, clear superseded generations for that PID.
    if (identity) {
      for (const [existingKey, existing] of [...this.#trackedProcesses.entries()]) {
        if (existing.pid !== pid || existingKey === key) continue;
        if (existing.identity && existing.identity.startTicks !== identity.startTicks) {
          this.#trackedProcesses.delete(existingKey);
        }
      }
    }

    if (!this.#trackedProcesses.has(key)) {
      this.#trackedProcesses.set(key, identity ? { key, pid, identity } : { key, pid });
    }
    return key;
  }

  async ensureStarted(): Promise<{ readonly coreId: string; readonly pid: number }> {
    if (this.#stopped) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Isolated Herdr Core transport has been stopped.',
        'herdr_core_unavailable'
      );
    }
    if (this.#coreInfo !== undefined) return this.#coreInfo;
    this.#startPromise ??= this.#startCore();
    try {
      return await this.#startPromise;
    } catch (error) {
      this.#startPromise = undefined;
      throw error;
    }
  }

  async #startCore(): Promise<{ readonly coreId: string; readonly pid: number }> {
    const layout = buildIsolatedHerdrLayout({
      dataRoot: this.#dataRoot,
      instanceId: this.#instanceId
    });
    this.#layout = layout;
    if (existsSync(layout.socketPath)) {
      rmSync(layout.socketPath, { force: true });
    }

    try {
      const { stdout } = await execFileAsync(
        this.#executablePath,
        ['server', 'start', '--json'],
        {
          env: layout.env,
          timeout: this.#startupTimeoutMs,
          maxBuffer: 1024 * 1024,
          windowsHide: true
        }
      );
      let startInfo: { readonly core?: { readonly id?: string }; readonly pid?: number } | undefined;
      try {
        startInfo = JSON.parse(stdout.trim()) as {
          readonly core?: { readonly id?: string };
          readonly pid?: number;
        };
      } catch {
        // Fall through to socket verification below.
      }
      if (typeof startInfo?.pid === 'number') {
        await this.#trackPid(startInfo.pid);
      }

      const deadline = Date.now() + this.#startupTimeoutMs;
      while (Date.now() < deadline) {
        if (this.#stopped) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'Isolated Herdr Core stopped during startup.',
            'herdr_core_unavailable'
          );
        }
        if (existsSync(layout.socketPath)) {
          try {
            const hello = (await this.#rpc('hello', { framed: false }, 2_000)) as {
              readonly core?: { readonly id?: string };
            };
            const status = (await this.#rpc('server.status', {}, 2_000)) as {
              readonly core?: { readonly id?: string };
              readonly pid?: number;
              readonly holders?: readonly { readonly pid?: number }[];
            };
            const coreId = status?.core?.id;
            const pid = status?.pid;
            if (
              typeof coreId === 'string' &&
              coreId.length > 0 &&
              hello?.core?.id === coreId &&
              (startInfo?.core?.id === undefined || startInfo.core.id === coreId) &&
              typeof pid === 'number'
            ) {
              await this.#trackPid(pid);
              for (const holder of status.holders ?? []) {
                await this.#trackPid(holder.pid);
              }
              this.#coreInfo = { coreId, pid };
              return this.#coreInfo;
            }
          } catch {
            // Socket may still be finishing bind; retry until deadline.
          }
        }
        await delay(50);
      }

      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Timed out verifying isolated Herdr Core identity after start.',
        'herdr_core_unavailable'
      );
    } catch (error) {
      if (existsSync(layout.socketPath)) {
        try {
          await this.#rpc('server.stop', {}, 2_000, { allowDuringStop: true });
        } catch {
          // ignore
        }
      }
      let unconfirmed = 0;
      for (const [key, tracked] of [...this.#trackedProcesses.entries()]) {
        const outcome = await this.#waitAndTerminateTracked(tracked);
        if (outcome === 'exited') {
          this.#trackedProcesses.delete(key);
        } else {
          unconfirmed += 1;
        }
      }
      if (unconfirmed === 0) {
        rmSync(layout.socketDir, { recursive: true, force: true });
        this.#layout = undefined;
      }
      if (error instanceof RuntimeModuleError) throw error;
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Failed to start isolated Herdr Core: ${error instanceof Error ? error.message : String(error)}`,
        'herdr_core_unavailable'
      );
    }
  }

  #socketPathOrThrow(): string {
    if (!this.#layout) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Isolated Herdr Core is not started.',
        'herdr_core_unavailable'
      );
    }
    return this.#layout.socketPath;
  }

  #rpc(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = this.#rpcTimeoutMs,
    options: { readonly allowDuringStop?: boolean } = {}
  ): Promise<unknown> {
    if (this.#stopped && !options.allowDuringStop) {
      return Promise.reject(
        new RuntimeModuleError(
          'runtime_unavailable',
          'Isolated Herdr Core transport has been stopped.',
          'herdr_core_unavailable'
        )
      );
    }
    const socketPath = this.#socketPathOrThrow();
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(socketPath);
      if (!options.allowDuringStop) {
        this.#activeSockets.add(socket);
      }
      let rawBuf: Buffer = Buffer.alloc(0);
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#activeSockets.delete(socket);
        socket.destroy();
        fn();
      };
      const timer = setTimeout(() => {
        done(() =>
          reject(
            new RuntimeModuleError(
              'runtime_unavailable',
              `Isolated Herdr Core RPC '${method}' timed out.`,
              'herdr_core_unavailable'
            )
          )
        );
      }, timeoutMs);
      timer.unref?.();

      socket.on('error', (error) => {
        done(() =>
          reject(
            new RuntimeModuleError(
              'runtime_unavailable',
              `Isolated Herdr Core RPC '${method}' failed: ${error.message}`,
              'herdr_core_unavailable'
            )
          )
        );
      });
      socket.on('connect', () => {
        socket.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n');
      });
      socket.on('data', (chunk: Buffer) => {
        rawBuf = rawBuf.length === 0 ? chunk : Buffer.concat([rawBuf, chunk]);
        const newline = rawBuf.indexOf(0x0a);
        if (newline < 0) return;
        const line = rawBuf.subarray(0, newline).toString('utf8');
        let parsed: RpcResponse;
        try {
          parsed = JSON.parse(line) as RpcResponse;
        } catch {
          done(() =>
            reject(
              new RuntimeModuleError(
                'runtime_unavailable',
                `Invalid JSON-RPC response from Herdr Core for '${method}'.`,
                'herdr_core_unavailable'
              )
            )
          );
          return;
        }
        if (parsed.error !== undefined) {
          const kind = parsed.error.data?.kind;
          done(() =>
            reject(
              Object.assign(
                new RuntimeModuleError(
                  'runtime_unavailable',
                  parsed.error?.message ?? `Herdr Core RPC '${method}' rejected.`,
                  kind === 'not_found' ? 'interactive_terminal_not_found' : 'herdr_core_unavailable'
                ),
                { herdrErrorKind: kind }
              )
            )
          );
          return;
        }
        done(() => resolve(parsed.result));
      });
      socket.on('end', () => {
        done(() =>
          reject(
            new RuntimeModuleError(
              'runtime_unavailable',
              `Isolated Herdr Core ended connection during '${method}'.`,
              'herdr_core_unavailable'
            )
          )
        );
      });
      socket.on('close', () => {
        done(() =>
          reject(
            new RuntimeModuleError(
              'runtime_unavailable',
              `Isolated Herdr Core closed connection during '${method}'.`,
              'herdr_core_unavailable'
            )
          )
        );
      });
    });
  }

  async runTerminal(params: HerdrRunTerminalParams): Promise<HerdrTerminalRecord> {
    await this.ensureStarted();
    const result = (await this.#rpc('terminal.run', {
      argv: [...params.argv],
      cwd: params.cwd,
      ...(params.env === undefined ? {} : { env: { ...params.env } }),
      size: { cols: params.size.cols, rows: params.size.rows },
      keep: false,
      no_parent: true,
      no_notify: true,
      ...(params.labels === undefined ? {} : { labels: { ...params.labels } })
    })) as HerdrTerminalRecord;
    const trackedProcessKey = await this.#trackPid(result.pid);
    try {
      const status = (await this.#rpc('server.status', {}, 2_000)) as {
        readonly holders?: readonly { readonly pid?: number }[];
      };
      for (const holder of status.holders ?? []) {
        await this.#trackPid(holder.pid);
      }
    } catch {
      // Best-effort holder PID capture for shutdown verification.
    }
    const validPid = typeof result.pid === 'number' && Number.isInteger(result.pid) && result.pid >= 2;
    return {
      ...result,
      ...(validPid ? { trackedProcessKey: trackedProcessKey ?? null } : {})
    };
  }

  async getTerminal(address: string): Promise<HerdrTerminalRecord | null> {
    await this.ensureStarted();
    try {
      return (await this.#rpc('terminal.get', { terminal: address })) as HerdrTerminalRecord;
    } catch (error) {
      if ((error as { herdrErrorKind?: string }).herdrErrorKind === 'not_found') {
        return null;
      }
      throw error;
    }
  }

  async readScreen(
    address: string,
    options: { readonly lines: 0 }
  ): Promise<HerdrReadScreenResult> {
    if (options.lines !== 0) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Passive terminal screen reads must use lines=0.',
        'invalid_request'
      );
    }
    await this.ensureStarted();
    return (await this.#rpc('terminal.read', {
      terminal: address,
      lines: 0
    })) as HerdrReadScreenResult;
  }

  async attachObserve(
    address: string,
    options: {
      readonly cols: number;
      readonly rows: number;
      readonly observe: true;
      readonly resize_notifications: true;
    },
    handlers: {
      readonly onData: (chunk: string) => void;
      readonly onResize?: (cols: number, rows: number) => void;
      readonly onClose: () => void;
    }
  ): Promise<{ readonly close: () => void }> {
    if (options.observe !== true) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Passive terminal observation requires observe=true.',
        'invalid_request'
      );
    }
    await this.ensureStarted();
    if (this.#stopped) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Isolated Herdr Core transport has been stopped.',
        'herdr_core_unavailable'
      );
    }
    const socketPath = this.#socketPathOrThrow();
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(socketPath);
      this.#activeSockets.add(socket);
      const decoder = new FrameDecoder();
      const utf8 = new StringDecoder('utf8');
      let helloDone = false;
      let helloBuf: Buffer = Buffer.alloc(0);
      let attachChannel: number | undefined;
      let ready = false;
      let settled = false;
      let closed = false;

      const failHandshake = (error: RuntimeModuleError) => {
        if (settled) return;
        settled = true;
        clearTimeout(handshakeTimer);
        this.#activeSockets.delete(socket);
        socket.destroy();
        reject(error);
      };

      const handshakeTimer = setTimeout(() => {
        failHandshake(
          new RuntimeModuleError(
            'runtime_unavailable',
            'terminal.attach observe handshake timed out.',
            'herdr_core_unavailable'
          )
        );
      }, this.#rpcTimeoutMs);
      handshakeTimer.unref?.();

      const finish = () => {
        if (!ready) {
          failHandshake(
            new RuntimeModuleError(
              'runtime_unavailable',
              'terminal.attach observe connection closed before ready.',
              'herdr_core_unavailable'
            )
          );
          return;
        }
        if (closed) return;
        closed = true;
        this.#activeSockets.delete(socket);
        const tail = utf8.end();
        if (tail.length > 0) handlers.onData(tail);
        handlers.onClose();
      };

      const closeHandle = () => {
        if (closed) return;
        if (attachChannel !== undefined && !socket.destroyed) {
          try {
            socket.write(encodeFrame(attachChannel, FRAME_CLOSE, Buffer.alloc(0)));
          } catch {
            // ignore close write errors
          }
        }
        socket.destroy();
        finish();
      };

      const handleFramedBytes = (buf: Buffer) => {
        const frames = decoder.push(buf);
        for (const frame of frames) {
          if (frame.channel === 0 && frame.kind === FRAME_DATA && !ready) {
            const resp = JSON.parse(frame.payload.toString('utf8')) as RpcResponse;
            if (resp.error !== undefined) {
              failHandshake(
                new RuntimeModuleError(
                  'runtime_unavailable',
                  resp.error.message ?? 'terminal.attach failed.',
                  'herdr_core_unavailable'
                )
              );
              return;
            }
            const result = resp.result as { readonly channel?: number } | undefined;
            if (typeof result?.channel !== 'number') {
              failHandshake(
                new RuntimeModuleError(
                  'runtime_unavailable',
                  'terminal.attach did not return a stream channel.',
                  'herdr_core_unavailable'
                )
              );
              return;
            }
            attachChannel = result.channel;
            ready = true;
            settled = true;
            clearTimeout(handshakeTimer);
            resolve({ close: closeHandle });
            continue;
          }
          if (attachChannel !== undefined && frame.channel === attachChannel) {
            if (frame.kind === FRAME_DATA) {
              if (frame.payload.length > 0 && !socket.destroyed) {
                socket.write(encodeCreditFrame(attachChannel, frame.payload.length));
                const text = utf8.write(frame.payload);
                if (text.length > 0) handlers.onData(text);
              }
            } else if (frame.kind === FRAME_RESIZE && frame.payload.length >= 4) {
              const cols = frame.payload.readUInt16LE(0);
              const rows = frame.payload.readUInt16LE(2);
              handlers.onResize?.(cols, rows);
            } else if (frame.kind === FRAME_CLOSE) {
              socket.destroy();
              finish();
            }
          }
        }
      };

      socket.on('error', (error) => {
        if (!ready) {
          failHandshake(
            new RuntimeModuleError(
              'runtime_unavailable',
              `terminal.attach connection failed: ${error.message}`,
              'herdr_core_unavailable'
            )
          );
        } else {
          finish();
        }
      });

      socket.on('connect', () => {
        socket.write(
          JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'hello', params: { framed: true } }) + '\n'
        );
      });

      socket.on('data', (chunk: Buffer) => {
        try {
          if (!helloDone) {
            helloBuf = helloBuf.length === 0 ? chunk : Buffer.concat([helloBuf, chunk]);
            const nl = helloBuf.indexOf(0x0a);
            if (nl < 0) return;
            const line = helloBuf.subarray(0, nl).toString('utf8');
            const remainder = helloBuf.subarray(nl + 1);
            helloBuf = Buffer.alloc(0);
            const resp = JSON.parse(line) as RpcResponse;
            if (resp.error !== undefined) {
              failHandshake(
                new RuntimeModuleError(
                  'runtime_unavailable',
                  resp.error.message ?? 'Framed hello failed.',
                  'herdr_core_unavailable'
                )
              );
              return;
            }
            helloDone = true;
            const attachReq = Buffer.from(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'terminal.attach',
                params: {
                  terminal: address,
                  cols: options.cols,
                  rows: options.rows,
                  observe: true,
                  resize_notifications: true,
                  history: 0
                }
              }),
              'utf8'
            );
            socket.write(encodeFrame(0, FRAME_DATA, attachReq));
            if (remainder.length > 0) handleFramedBytes(remainder);
            return;
          }
          handleFramedBytes(chunk);
        } catch (error) {
          if (!ready) {
            failHandshake(
              new RuntimeModuleError(
                'runtime_unavailable',
                `Framed attach error: ${error instanceof Error ? error.message : String(error)}`,
                'herdr_core_unavailable'
              )
            );
          } else {
            socket.destroy();
            finish();
          }
        }
      });

      socket.on('end', finish);
      socket.on('close', finish);
    });
  }

  async subscribeEvents(
    address: string,
    handlers: {
      readonly onEvent: (event: HerdrCoreEvent) => void;
      readonly onClose: () => void;
    }
  ): Promise<{ readonly close: () => void }> {
    await this.ensureStarted();
    if (this.#stopped) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Isolated Herdr Core transport has been stopped.',
        'herdr_core_unavailable'
      );
    }
    const socketPath = this.#socketPathOrThrow();
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(socketPath);
      this.#activeSockets.add(socket);
      let rawBuf: Buffer = Buffer.alloc(0);
      let ready = false;
      let settled = false;
      let closed = false;

      const failHandshake = (error: RuntimeModuleError) => {
        if (settled) return;
        settled = true;
        clearTimeout(handshakeTimer);
        this.#activeSockets.delete(socket);
        socket.destroy();
        reject(error);
      };

      const handshakeTimer = setTimeout(() => {
        failHandshake(
          new RuntimeModuleError(
            'runtime_unavailable',
            'events.subscribe handshake timed out.',
            'herdr_core_unavailable'
          )
        );
      }, this.#rpcTimeoutMs);
      handshakeTimer.unref?.();

      const finish = () => {
        if (!ready) {
          failHandshake(
            new RuntimeModuleError(
              'runtime_unavailable',
              'events.subscribe connection closed before ready.',
              'herdr_core_unavailable'
            )
          );
          return;
        }
        if (closed) return;
        closed = true;
        this.#activeSockets.delete(socket);
        handlers.onClose();
      };

      const closeHandle = () => {
        if (closed) return;
        socket.destroy();
        finish();
      };

      socket.on('error', (error) => {
        if (!ready) {
          failHandshake(
            new RuntimeModuleError(
              'runtime_unavailable',
              `events.subscribe failed: ${error.message}`,
              'herdr_core_unavailable'
            )
          );
        } else {
          finish();
        }
      });

      socket.on('connect', () => {
        socket.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'events.subscribe',
            params: { terminal: address }
          }) + '\n'
        );
      });

      socket.on('data', (chunk: Buffer) => {
        rawBuf = rawBuf.length === 0 ? chunk : Buffer.concat([rawBuf, chunk]);
        let nl: number;
        while ((nl = rawBuf.indexOf(0x0a)) >= 0) {
          const line = rawBuf.subarray(0, nl).toString('utf8').trim();
          rawBuf = rawBuf.subarray(nl + 1);
          if (!line) continue;
          let parsed: RpcResponse;
          try {
            parsed = JSON.parse(line) as RpcResponse;
          } catch {
            continue;
          }
          if (!ready && parsed.id === 1) {
            if (parsed.error !== undefined) {
              failHandshake(
                new RuntimeModuleError(
                  'runtime_unavailable',
                  parsed.error.message ?? 'events.subscribe rejected.',
                  'herdr_core_unavailable'
                )
              );
              return;
            }
            ready = true;
            settled = true;
            clearTimeout(handshakeTimer);
            resolve({ close: closeHandle });
            continue;
          }
          if (ready) {
            handlers.onEvent(normalizeHerdrEvent(parsed));
          }
        }
      });

      socket.on('end', finish);
      socket.on('close', finish);
    });
  }

  async sendInput(
    address: string,
    text: string
  ): Promise<{ readonly started?: boolean | null; readonly status?: string | null; readonly turn: number }> {
    await this.ensureStarted();
    return (await this.#rpc('terminal.send', {
      terminal: address,
      text,
      wait: false
    })) as { readonly started?: boolean | null; readonly status?: string | null; readonly turn: number };
  }

  async sendKeys(
    address: string,
    keys: readonly string[]
  ): Promise<{ readonly status?: string | null; readonly turn: number }> {
    await this.ensureStarted();
    return (await this.#rpc('terminal.keys', {
      terminal: address,
      keys: [...keys]
    })) as { readonly status?: string | null; readonly turn: number };
  }

  async interrupt(
    address: string,
    timeoutSeconds = 2
  ): Promise<{ readonly outcome: string; readonly key: string }> {
    await this.ensureStarted();
    return (await this.#rpc('terminal.interrupt', {
      terminal: address,
      timeout: timeoutSeconds
    })) as { readonly outcome: string; readonly key: string };
  }

  /**
   * Authorized-only resize via a per-terminal framed channel (never opened during
   * passive observation, never writes input bytes, and torn down on kill/stop).
   */
  async resize(address: string, cols: number, rows: number): Promise<void> {
    await this.ensureStarted();
    if (this.#stopped) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Isolated Herdr Core transport has been stopped.',
        'herdr_core_unavailable'
      );
    }
    const existing = this.#sizeChannels.get(address);
    if (existing && !existing.socket.destroyed && existing.socket.writable) {
      existing.socket.write(encodeResizeFrame(existing.channel, cols, rows));
      return;
    }
    if (existing) {
      existing.close();
      this.#sizeChannels.delete(address);
    }
    const socketPath = this.#socketPathOrThrow();
    const opened = await new Promise<ActiveSizeChannel>((resolve, reject) => {
      const socket = net.createConnection(socketPath);
      this.#activeSockets.add(socket);
      const decoder = new FrameDecoder();
      let helloDone = false;
      let helloBuf: Buffer = Buffer.alloc(0);
      let channel: number | undefined;
      let ready = false;
      let settled = false;

      const cleanup = () => {
        this.#activeSockets.delete(socket);
        if (this.#sizeChannels.get(address)?.socket === socket) {
          this.#sizeChannels.delete(address);
        }
      };

      const failHandshake = (error: RuntimeModuleError) => {
        if (settled) return;
        settled = true;
        clearTimeout(handshakeTimer);
        cleanup();
        socket.destroy();
        reject(error);
      };

      const handshakeTimer = setTimeout(() => {
        failHandshake(
          new RuntimeModuleError(
            'runtime_unavailable',
            'Resize channel handshake timed out.',
            'herdr_core_unavailable'
          )
        );
      }, this.#rpcTimeoutMs);
      handshakeTimer.unref?.();

      const closeChannel = () => {
        if (channel !== undefined && !socket.destroyed) {
          try {
            socket.write(encodeFrame(channel, FRAME_CLOSE, Buffer.alloc(0)));
          } catch {
            // ignore
          }
        }
        socket.destroy();
        cleanup();
      };

      const handleFramedBytes = (buf: Buffer) => {
        const frames = decoder.push(buf);
        for (const frame of frames) {
          if (frame.channel === 0 && frame.kind === FRAME_DATA && !ready) {
            const resp = JSON.parse(frame.payload.toString('utf8')) as RpcResponse;
            if (resp.error !== undefined) {
              failHandshake(
                new RuntimeModuleError(
                  'runtime_unavailable',
                  resp.error.message ?? 'terminal.attach resize channel failed.',
                  'herdr_core_unavailable'
                )
              );
              return;
            }
            const ch = (resp.result as { readonly channel?: number } | undefined)?.channel;
            if (typeof ch !== 'number') {
              failHandshake(
                new RuntimeModuleError(
                  'runtime_unavailable',
                  'terminal.attach resize channel returned no channel id.',
                  'herdr_core_unavailable'
                )
              );
              return;
            }
            channel = ch;
            ready = true;
            settled = true;
            clearTimeout(handshakeTimer);
            resolve({ socket, channel: ch, close: closeChannel });
            continue;
          }
          if (channel !== undefined && frame.channel === channel) {
            if (frame.kind === FRAME_DATA && frame.payload.length > 0 && !socket.destroyed) {
              // Drain stream output with credit; never write input bytes on the size channel.
              socket.write(encodeCreditFrame(channel, frame.payload.length));
            } else if (frame.kind === FRAME_CLOSE) {
              socket.destroy();
              cleanup();
            }
          }
        }
      };

      const onClosed = () => {
        if (!ready) {
          failHandshake(
            new RuntimeModuleError(
              'runtime_unavailable',
              'Resize channel closed before ready.',
              'herdr_core_unavailable'
            )
          );
        } else {
          cleanup();
        }
      };

      socket.on('error', (error) => {
        if (!ready) {
          failHandshake(
            new RuntimeModuleError(
              'runtime_unavailable',
              `Resize channel failed: ${error.message}`,
              'herdr_core_unavailable'
            )
          );
        } else {
          cleanup();
        }
      });

      socket.on('connect', () => {
        socket.write(
          JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'hello', params: { framed: true } }) + '\n'
        );
      });

      socket.on('data', (chunk: Buffer) => {
        try {
          if (!helloDone) {
            helloBuf = helloBuf.length === 0 ? chunk : Buffer.concat([helloBuf, chunk]);
            const nl = helloBuf.indexOf(0x0a);
            if (nl < 0) return;
            const line = helloBuf.subarray(0, nl).toString('utf8');
            const remainder = helloBuf.subarray(nl + 1);
            helloBuf = Buffer.alloc(0);
            const resp = JSON.parse(line) as RpcResponse;
            if (resp.error !== undefined) {
              failHandshake(
                new RuntimeModuleError(
                  'runtime_unavailable',
                  resp.error.message ?? 'Framed hello for resize failed.',
                  'herdr_core_unavailable'
                )
              );
              return;
            }
            helloDone = true;
            const attachReq = Buffer.from(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'terminal.attach',
                params: {
                  terminal: address,
                  cols,
                  rows,
                  observe: false,
                  resize_notifications: false,
                  history: 0
                }
              }),
              'utf8'
            );
            socket.write(encodeFrame(0, FRAME_DATA, attachReq));
            if (remainder.length > 0) handleFramedBytes(remainder);
            return;
          }
          handleFramedBytes(chunk);
        } catch (error) {
          if (!ready) {
            failHandshake(
              new RuntimeModuleError(
                'runtime_unavailable',
                `Resize channel parse error: ${error instanceof Error ? error.message : String(error)}`,
                'herdr_core_unavailable'
              )
            );
          } else {
            socket.destroy();
            cleanup();
          }
        }
      });

      socket.on('end', onClosed);
      socket.on('close', onClosed);
    });
    this.#sizeChannels.set(address, opened);
  }

  async killTerminal(address: string): Promise<HerdrTerminalRecord | null> {
    this.#sizeChannels.get(address)?.close();
    this.#sizeChannels.delete(address);
    if (!this.#layout || !existsSync(this.#layout.socketPath)) return null;
    try {
      return (await this.#rpc('terminal.kill', { terminal: address })) as HerdrTerminalRecord;
    } catch (error) {
      if ((error as { herdrErrorKind?: string }).herdrErrorKind === 'not_found') {
        return null;
      }
      throw error;
    }
  }

  async removeTerminal(address: string): Promise<void> {
    this.#sizeChannels.get(address)?.close();
    this.#sizeChannels.delete(address);
    if (!this.#layout || !existsSync(this.#layout.socketPath)) return;
    try {
      await this.#rpc('terminal.rm', { terminal: address });
    } catch (error) {
      if ((error as { herdrErrorKind?: string }).herdrErrorKind === 'not_found') {
        return;
      }
      throw error;
    }
  }

  async #waitAndTerminateTracked(
    tracked: TrackedProcess,
    options?: { readonly onBeforeSignal?: () => void }
  ): Promise<'exited' | 'unconfirmed'> {
    const check = async () => {
      const obs = await this.#observeProcess(tracked.pid, tracked.identity?.startTicks);
      if (tracked.identity) {
        return classifyOwnedObservation(obs, tracked.identity);
      }
      return obs.status === 'exited' ? 'exited' : 'unknown';
    };

    const waitUntil = async (deadlineMs: number): Promise<'gone' | 'owned' | 'unknown'> => {
      while (Date.now() < deadlineMs) {
        const verdict = await check();
        if (verdict === 'exited' || verdict === 'generation_changed') return 'gone';
        await delay(50);
      }
      const finalVerdict = await check();
      if (finalVerdict === 'exited' || finalVerdict === 'generation_changed') return 'gone';
      return finalVerdict === 'owned' ? 'owned' : 'unknown';
    };

    const afterStop = await waitUntil(Date.now() + this.#shutdownGraceMs);
    if (afterStop === 'gone') return 'exited';
    if (afterStop !== 'owned') return 'unconfirmed';

    options?.onBeforeSignal?.();
    try {
      process.kill(tracked.pid, 'SIGTERM');
    } catch {
      // May have just exited; re-observe below.
    }
    const afterTerm = await waitUntil(
      Date.now() + Math.max(200, this.#shutdownTimeoutMs - this.#shutdownGraceMs)
    );
    if (afterTerm === 'gone') return 'exited';
    if (afterTerm !== 'owned') return 'unconfirmed';

    options?.onBeforeSignal?.();
    try {
      process.kill(tracked.pid, 'SIGKILL');
    } catch {
      // May have just exited; re-observe below.
    }
    const afterKill = await waitUntil(Date.now() + 1_000);
    return afterKill === 'gone' ? 'exited' : 'unconfirmed';
  }

  async verifyProcessExited(
    pid: number,
    generationKey?: string,
    options?: { readonly onBeforeSignal?: () => void }
  ): Promise<boolean> {
    if (!Number.isInteger(pid) || pid < 2) return true;
    if (generationKey !== undefined) {
      const tracked = this.#trackedProcesses.get(generationKey);
      if (tracked !== undefined) {
        const outcome = await this.#waitAndTerminateTracked(tracked, options);
        if (outcome === 'exited') {
          this.#trackedProcesses.delete(tracked.key);
          return true;
        }
        return false;
      }
      // Tracked entry for this specific generation was already retired/superseded.
      const colonIdx = generationKey.indexOf(':');
      const startSuffix = colonIdx >= 0 ? generationKey.slice(colonIdx + 1) : '';
      const expectedStart =
        startSuffix.length > 0 && startSuffix !== 'unverified' ? startSuffix : undefined;
      const obs = await this.#observeProcess(pid, expectedStart);
      if (obs.status === 'exited') return true;
      if (
        expectedStart !== undefined &&
        obs.status === 'alive' &&
        obs.identity.start !== expectedStart
      ) {
        return true;
      }
      return false;
    }

    const entries = [...this.#trackedProcesses.values()].filter((entry) => entry.pid === pid);
    if (entries.length === 0) {
      const obs = await this.#observeProcess(pid);
      return obs.status === 'exited';
    }
    let allExited = true;
    for (const tracked of entries) {
      const outcome = await this.#waitAndTerminateTracked(tracked, options);
      if (outcome === 'exited') {
        this.#trackedProcesses.delete(tracked.key);
      } else {
        allExited = false;
      }
    }
    return allExited;
  }

  #cancelInFlightClientSockets(): void {
    for (const ch of [...this.#sizeChannels.values()]) ch.close();
    this.#sizeChannels.clear();
    for (const socket of [...this.#activeSockets]) {
      socket.destroy();
    }
    this.#activeSockets.clear();
  }

  stop(): Promise<void> {
    const firstStop = !this.#stopped;
    this.#stopped = true;
    if (firstStop) {
      // Cancel all in-flight !ready handshakes and active sockets synchronously BEFORE any await.
      this.#cancelInFlightClientSockets();
    }
    this.#stopPromise ??= (async () => {
      if (this.#startPromise !== undefined) {
        await this.#startPromise.catch(() => undefined);
      }

      // Capture any holder PIDs still registered on the isolated core before stopping it.
      if (this.#layout && existsSync(this.#layout.socketPath)) {
        try {
          const status = (await this.#rpc('server.status', {}, 1_500, { allowDuringStop: true })) as {
            readonly pid?: number;
            readonly holders?: readonly { readonly pid?: number }[];
          };
          await this.#trackPid(status?.pid);
          for (const holder of status?.holders ?? []) {
            await this.#trackPid(holder.pid);
          }
        } catch {
          // Best-effort status check before stop.
        }
      }

      this.#cancelInFlightClientSockets();

      if (this.#layout && existsSync(this.#layout.socketPath)) {
        try {
          await this.#rpc('server.stop', {}, 3_000, { allowDuringStop: true });
        } catch {
          // Core may already be stopping or stopped.
        }
      }

      const unconfirmedPids: number[] = [];
      for (const [key, tracked] of [...this.#trackedProcesses.entries()]) {
        const outcome = await this.#waitAndTerminateTracked(tracked);
        if (outcome === 'exited') {
          this.#trackedProcesses.delete(key);
        } else {
          unconfirmedPids.push(tracked.pid);
        }
      }

      if (unconfirmedPids.length > 0) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Could not confirm exit of owned interactive terminal process(es): ${unconfirmedPids.join(', ')}.`,
          'herdr_core_unavailable'
        );
      }

      if (this.#layout) {
        rmSync(this.#layout.socketDir, { recursive: true, force: true });
      }
      this.#coreInfo = undefined;
    })();
    return this.#stopPromise;
  }
}

import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import type { RuntimeChildProcess, RuntimeProcessSpawner } from '../../process.js';
import { RuntimeModuleError } from '../../errors.js';
import { withTrustedNodePath } from '../../host-node-path.js';

const AUTH_TIMEOUT_MS = 10_000;
const RPC_TIMEOUT_MS = 20_000;

const PROVIDER_ENV: Readonly<Record<string, readonly string[]>> = {
  anthropic: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN'],
  openai: ['OPENAI_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY'],
  google: ['GEMINI_API_KEY'],
  gemini: ['GEMINI_API_KEY'],
  xai: ['XAI_API_KEY'],
  groq: ['GROQ_API_KEY'],
  mistral: ['MISTRAL_API_KEY'],
  cerebras: ['CEREBRAS_API_KEY'],
  nvidia: ['NVIDIA_API_KEY'],
  fireworks: ['FIREWORKS_API_KEY'],
  together: ['TOGETHER_API_KEY'],
  baseten: ['BASETEN_API_KEY'],
  minimax: ['MINIMAX_API_KEY'],
  moonshot: ['MOONSHOT_API_KEY'],
  'ai-gateway': ['AI_GATEWAY_API_KEY'],
  'zai-coding-plan': ['ZAI_API_KEY'],
  'zai-coding-plan-cn': ['ZAI_CODING_CN_API_KEY']
};

export interface PiAccountObservation {
  readonly status: 'present' | 'absent' | 'invalid' | 'unknown';
  readonly reasonCode: string;
  readonly authType?: string;
}

export interface PiCatalogModel {
  readonly providerId: string;
  readonly modelId: string;
  readonly displayName?: string;
  readonly efforts?: readonly string[];
  readonly defaultEffort?: string;
  readonly input?: readonly string[];
}

export interface PiCatalogObservation {
  readonly source: 'live' | 'unconfirmed';
  readonly reasonCode?: string;
  readonly models: readonly PiCatalogModel[];
}

export interface PiEnvironmentOptions {
  readonly agentDir: string;
  readonly providerId?: string;
  readonly home?: string;
  readonly tmpDir?: string;
  readonly pathEnv?: string;
  readonly extra?: Readonly<Record<string, string>>;
}

export function defaultPiAgentDirectory(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir()
): string {
  const configured = env.PI_CODING_AGENT_DIR?.trim();
  if (configured !== undefined && configured !== '') {
    return resolvePiAgentDirectory(configured, home);
  }
  return path.join(home, '.pi', 'agent');
}

/**
 * Resolves the selected Pi profile without ever falling back to another
 * profile. Absolute paths and an explicit home prefix are accepted; ordinary
 * relative paths are rejected with an explanation.
 */
export function resolvePiAgentDirectory(configured: string, home: string = os.homedir()): string {
  const value = configured.trim();
  if (value === '') return path.join(home, '.pi', 'agent');
  if (path.isAbsolute(value)) return path.normalize(value);
  const expansions = ['~/', '$HOME/', '${HOME}/'];
  for (const prefix of expansions) {
    if (value.startsWith(prefix)) {
      const relative = value.slice(prefix.length);
      if (relative === '' || path.isAbsolute(relative)) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'PI_CODING_AGENT_DIR does not name a profile under the home directory.',
          'pi_agent_dir_invalid'
        );
      }
      return path.join(home, relative);
    }
  }
  throw new RuntimeModuleError(
    'runtime_unavailable',
    'PI_CODING_AGENT_DIR must be absolute or start with ~/; a relative path is not resolved and will never fall back to another Pi profile.',
    'pi_agent_dir_relative'
  );
}

export function piEnvironment(options: PiEnvironmentOptions): Record<string, string> {
  const home = options.home ?? process.env.HOME ?? os.homedir();
  const result: Record<string, string> = {
    HOME: home,
    PI_CODING_AGENT_DIR: options.agentDir,
    PATH: withTrustedNodePath(options.pathEnv ?? process.env.PATH),
    TMPDIR: options.tmpDir ?? process.env.TMPDIR ?? os.tmpdir(),
    LANG: 'C',
    LC_ALL: 'C',
    NO_COLOR: '1',
    PI_OFFLINE: '1',
    PI_SKIP_VERSION_CHECK: '1',
    PI_TELEMETRY: '0'
  };
  for (const [key, value] of Object.entries(options.extra ?? {})) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) result[key] = value;
  }
  const providerKeys = options.providerId === undefined
    ? []
    : PROVIDER_ENV[options.providerId.trim().toLowerCase()] ?? [];
  for (const key of providerKeys) {
    if (result[key] !== undefined) continue;
    const hostValue = process.env[key];
    if (hostValue !== undefined && hostValue !== '') result[key] = hostValue;
  }
  result.PATH = withTrustedNodePath(result.PATH);
  return result;
}

export function piLoginGuidance(
  executablePath: string,
  providerId?: string,
  agentDir?: string
): {
  readonly executablePath: string;
  readonly argv: readonly string[];
  readonly display: string;
  readonly hint?: string;
} {
  const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
  const provider = providerId?.trim();
  const scope = agentDir === undefined ? '' : `PI_CODING_AGENT_DIR=${quote(agentDir)} `;
  if (provider !== undefined && provider !== '') {
    return {
      executablePath,
      argv: ['auth', 'login', provider],
      display: `${scope}${quote(executablePath)} auth login ${quote(provider)}`
    };
  }
  return {
    executablePath,
    argv: [],
    display: `${scope}${quote(executablePath)}`,
    hint: 'Pi opens interactively; sign in with /login, then recheck.'
  };
}

class DefaultPiSpawner implements RuntimeProcessSpawner {
  spawn(
    command: string,
    args: readonly string[],
    options: { readonly env: Record<string, string>; readonly cwd: string }
  ): RuntimeChildProcess {
    return spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe']
    });
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

async function runProcess(options: {
  readonly executablePath: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly spawner?: RuntimeProcessSpawner;
  readonly timeoutMs: number;
}): Promise<{ readonly stdout: string; readonly stderr: string; readonly exit: number | null; readonly signal: NodeJS.Signals | null }> {
  const spawner = options.spawner ?? new DefaultPiSpawner();
  const child = spawner.spawn(options.executablePath, options.args, {
    env: options.env,
    cwd: options.cwd
  });
  if (child.stdin !== undefined) {
    child.stdin.end();
  }
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += String(chunk); });
  child.stderr.on('data', (chunk) => { stderr = `${stderr}${String(chunk)}`.slice(-8 * 1024); });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on('exit', (code, signal) => resolve({ code, signal }));
    child.on('error', () => resolve({ code: null, signal: null }));
  });
  const timer = setTimeout(() => {
    try { child.kill('SIGKILL'); } catch { /* gone */ }
  }, options.timeoutMs);
  timer.unref?.();
  try {
    const status = await exit;
    return { stdout, stderr, exit: status.code, signal: status.signal };
  } finally {
    clearTimeout(timer);
  }
}

export async function readPiAccount(options: {
  readonly executablePath: string;
  readonly providerId: string;
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly spawner?: RuntimeProcessSpawner;
}): Promise<PiAccountObservation> {
  const providerId = options.providerId.trim();
  if (providerId === '') {
    return { status: 'unknown', reasonCode: 'native_provider_unselected' };
  }
  const result = await runProcess({
    executablePath: options.executablePath,
    args: ['auth', 'check', '--provider', providerId, '--json', '--no-refresh'],
    cwd: options.cwd,
    env: options.env,
    ...(options.spawner === undefined ? {} : { spawner: options.spawner }),
    timeoutMs: AUTH_TIMEOUT_MS
  });
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = record(JSON.parse(result.stdout.trim()));
  } catch {
    /* unparseable auth output is not a typed absence */
  }
  if (parsed === undefined) {
    return { status: 'unknown', reasonCode: 'native_account_unconfirmed' };
  }
  const status = optionalString(parsed.status);
  const reportedProvider = optionalString(parsed.provider);
  if (reportedProvider !== providerId || (status !== 'ready' && status !== 'not_ready' && status !== 'invalid')) {
    return { status: 'unknown', reasonCode: 'native_account_unconfirmed' };
  }
  const expectedExit = status === 'ready' ? 0 : status === 'not_ready' ? 1 : 2;
  if (result.exit !== expectedExit || result.signal !== null) {
    return { status: 'unknown', reasonCode: 'native_account_unconfirmed' };
  }
  if (status === 'ready') {
    return {
      status: 'present',
      reasonCode: 'native_account_present',
      ...(optionalString(parsed.authType) === undefined
        ? {}
        : { authType: optionalString(parsed.authType)! })
    };
  }
  if (status === 'invalid') {
    return { status: 'invalid', reasonCode: 'native_login_invalid' };
  }
  return { status: 'absent', reasonCode: 'no_native_account' };
}

interface PendingResponse {
  readonly resolve: (value: Record<string, unknown>) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

export class PiRpcError extends Error {
  readonly command: string | undefined;
  constructor(message: string, command?: string) {
    super(message);
    this.name = 'PiRpcError';
    this.command = command;
  }
}

export interface PiRpcClientOptions {
  readonly executablePath: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly spawner?: RuntimeProcessSpawner;
  readonly onEvent?: (event: Record<string, unknown>) => void;
  readonly onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

export class PiRpcClient {
  readonly #options: PiRpcClientOptions;
  readonly #pending = new Map<string, PendingResponse>();
  #child: RuntimeChildProcess | undefined;
  #buffer = '';
  #stderr = '';
  #exited = false;
  #closePromise: Promise<void> | undefined;

  constructor(options: PiRpcClientOptions) {
    this.#options = options;
  }

  get stderr(): string {
    return this.#stderr;
  }

  get exited(): boolean {
    return this.#exited;
  }

  start(): void {
    if (this.#child !== undefined) return;
    const spawner = this.#options.spawner ?? new DefaultPiSpawner();
    const child = spawner.spawn(this.#options.executablePath, this.#options.args, {
      env: this.#options.env,
      cwd: this.#options.cwd
    });
    this.#child = child;
    child.stdout.on('data', (chunk) => this.#read(chunk));
    child.stderr.on('data', (chunk) => {
      this.#stderr = `${this.#stderr}${String(chunk)}`.slice(-8 * 1024);
    });
    child.on('exit', (code, signal) => {
      this.#exited = true;
      this.#failPending(new PiRpcError(
        `Pi exited before responding (${code ?? signal ?? 'unknown'}).`
      ));
      this.#options.onExit?.(code, signal);
    });
    child.on('error', () => {
      this.#exited = true;
      this.#failPending(new PiRpcError('Pi process failed to start.'));
      this.#options.onExit?.(null, null);
    });
  }

  async request(
    type: string,
    data: Readonly<Record<string, unknown>> = {},
    timeoutMs = RPC_TIMEOUT_MS
  ): Promise<Record<string, unknown>> {
    const child = this.#child;
    if (child === undefined || child.stdin === undefined || this.#exited) {
      throw new PiRpcError('Pi RPC is not connected.', type);
    }
    const id = randomUUID();
    const response = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new PiRpcError(`Pi RPC command '${type}' timed out.`, type));
      }, timeoutMs);
      timer.unref?.();
      this.#pending.set(id, { resolve, reject, timer });
    });
    child.stdin.write(`${JSON.stringify({ id, type, ...data })}\n`);
    const message = await response;
    if (message.type !== 'response' || message.command !== type) {
      throw new PiRpcError(`Pi RPC command '${type}' returned an unexpected response.`, type);
    }
    if (message.success !== true) {
      throw new PiRpcError(
        optionalString(message.error) ?? `Pi RPC command '${type}' failed.`,
        type
      );
    }
    return record(message.data) ?? {};
  }

  endInput(): void {
    try { this.#child?.stdin?.end(); } catch { /* already closed */ }
  }

  async close(force = false): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise;
    this.#closePromise = this.#close(force);
    return this.#closePromise;
  }

  async #close(force: boolean): Promise<void> {
    const child = this.#child;
    this.#child = undefined;
    if (child === undefined) return;
    try { child.stdin?.end(); } catch { /* already closed */ }
    if (!force && !this.#exited) {
      const exited = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 2_000);
        timer.unref?.();
        child.on('exit', () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      if (exited) return;
    }
    try { child.kill('SIGKILL'); } catch { /* gone */ }
  }

  #read(chunk: unknown): void {
    this.#buffer += String(chunk);
    for (;;) {
      const newline = this.#buffer.indexOf('\n');
      if (newline < 0) return;
      const line = this.#buffer.slice(0, newline).replace(/\r$/, '');
      this.#buffer = this.#buffer.slice(newline + 1);
      if (line.trim() === '') continue;
      let message: Record<string, unknown>;
      try {
        const parsed = record(JSON.parse(line));
        if (parsed === undefined) continue;
        message = parsed;
      } catch {
        continue;
      }
      if (message.type === 'response') {
        const id = optionalString(message.id);
        if (id === undefined) continue;
        const pending = this.#pending.get(id);
        if (pending === undefined) continue;
        this.#pending.delete(id);
        clearTimeout(pending.timer);
        pending.resolve(message);
      } else {
        this.#options.onEvent?.(message);
      }
    }
  }

  #failPending(error: Error): void {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
  }
}

export const piControlArgs = {
  common: [
    '--mode', 'rpc',
    '--no-extensions',
    '--no-mcp',
    '--no-skills',
    '--no-prompt-templates',
    '--no-themes',
    '--no-context-files',
    '--no-tools',
    '--no-approve',
    '--offline'
  ]
} as const;

export interface PiCatalogOptions {
  readonly executablePath: string;
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly spawner?: RuntimeProcessSpawner;
}

function modelFromRaw(raw: unknown): PiCatalogModel | undefined {
  const item = record(raw);
  if (item === undefined) return undefined;
  const providerId = optionalString(item.provider);
  const modelId = optionalString(item.id);
  if (providerId === undefined || modelId === undefined) return undefined;
  const input = Array.isArray(item.input)
    ? item.input.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
    : undefined;
  return {
    providerId,
    modelId,
    ...(optionalString(item.name) === undefined ? {} : { displayName: optionalString(item.name)! }),
    ...(input === undefined ? {} : { input })
  };
}

export async function listPiCatalog(options: PiCatalogOptions): Promise<PiCatalogObservation> {
  const client = new PiRpcClient({
    executablePath: options.executablePath,
    args: [...piControlArgs.common, '--no-session'],
    cwd: options.cwd,
    env: options.env,
    ...(options.spawner === undefined ? {} : { spawner: options.spawner })
  });
  try {
    client.start();
    const data = await client.request('get_available_models');
    const raw = Array.isArray(data.models) ? data.models : [];
    const models: PiCatalogModel[] = [];
    const seen = new Set<string>();
    for (const entry of raw) {
      const model = modelFromRaw(entry);
      if (model === undefined) continue;
      const key = `${model.providerId}\u0000${model.modelId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      let efforts: readonly string[] | undefined;
      let defaultEffort: string | undefined;
      try {
        await client.request('set_model', {
          provider: model.providerId,
          modelId: model.modelId
        });
        const levels = await client.request('get_available_thinking_levels');
        const rawLevels = Array.isArray(levels.levels) ? levels.levels : [];
        const selected = rawLevels.filter(
          (level): level is string => typeof level === 'string' && level !== ''
        );
        if (selected.length > 0) efforts = selected;
        const state = await client.request('get_state');
        defaultEffort = optionalString(state.thinkingLevel);
      } catch {
        // A model with unreadable thinking metadata remains selectable without
        // inventing an effort list or falling back to another provider.
      }
      models.push({
        ...model,
        ...(efforts === undefined ? {} : { efforts }),
        ...(defaultEffort === undefined ? {} : { defaultEffort })
      });
    }
    return { source: 'live', models };
  } catch (error) {
    return {
      source: 'unconfirmed',
      reasonCode: 'native_catalog_unavailable',
      models: []
    };
  } finally {
    await client.close();
  }
}

export async function inspectPiModel(
  options: PiCatalogOptions & { readonly providerId: string; readonly modelId: string }
): Promise<PiCatalogModel | undefined> {
  const client = new PiRpcClient({
    executablePath: options.executablePath,
    args: [...piControlArgs.common, '--no-session'],
    cwd: options.cwd,
    env: options.env,
    ...(options.spawner === undefined ? {} : { spawner: options.spawner })
  });
  try {
    client.start();
    const data = await client.request('get_available_models');
    const raw = Array.isArray(data.models) ? data.models : [];
    const model = raw
      .map(modelFromRaw)
      .find((entry): entry is PiCatalogModel =>
        entry !== undefined &&
        entry.providerId === options.providerId &&
        entry.modelId === options.modelId
      );
    if (model === undefined) return undefined;
    await client.request('set_model', {
      provider: model.providerId,
      modelId: model.modelId
    });
    const levels = await client.request('get_available_thinking_levels');
    const rawLevels = Array.isArray(levels.levels) ? levels.levels : [];
    const efforts = rawLevels.filter(
      (level): level is string => typeof level === 'string' && level !== ''
    );
    const state = await client.request('get_state');
    return {
      ...model,
      ...(efforts.length === 0 ? {} : { efforts }),
      ...(optionalString(state.thinkingLevel) === undefined
        ? {}
        : { defaultEffort: optionalString(state.thinkingLevel)! })
    };
  } catch {
    return undefined;
  } finally {
    await client.close();
  }
}

export interface PiSessionRecord {
  readonly sessionId: string;
  readonly sessionFile: string;
}

export function piSessionDirectory(dataRoot: string, nativeSessionId: string): string {
  return path.join(dataRoot, 'pi-sessions', nativeSessionId);
}

export async function readPiSessionRecord(
  directory: string
): Promise<PiSessionRecord | undefined> {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(await fs.readFile(path.join(directory, 'session.json'), 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const sessionId = optionalString(parsed.sessionId);
  const sessionFile = optionalString(parsed.sessionFile);
  if (sessionId === undefined || sessionFile === undefined) return undefined;
  if (!path.isAbsolute(sessionFile) || path.extname(sessionFile) !== '.jsonl') return undefined;
  const relative = path.relative(directory, sessionFile);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return undefined;
  return { sessionId, sessionFile };
}

export async function writePiSessionRecord(
  directory: string,
  recordValue: PiSessionRecord
): Promise<void> {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const target = path.join(directory, 'session.json');
  const temporary = `${target}.${randomUUID()}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(recordValue)}\n`, { mode: 0o600 });
  await fs.rename(temporary, target);
}

export async function piSessionFileExists(recordValue: PiSessionRecord): Promise<boolean> {
  try {
    const info = await fs.stat(recordValue.sessionFile);
    return info.isFile();
  } catch {
    return false;
  }
}

export async function assertPiAgentDirectory(agentDir: string): Promise<void> {
  try {
    const info = await fs.stat(agentDir);
    if (!info.isDirectory()) throw new Error('not a directory');
    await fs.access(
      agentDir,
      fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK
    );
  } catch {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'The selected Pi native profile is unavailable.',
      'pi_agent_dir_unavailable'
    );
  }
}

export function piSessionPathInside(directory: string, sessionFile: string): boolean {
  const relative = path.relative(path.resolve(directory), path.resolve(sessionFile));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

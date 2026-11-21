import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

import type { RuntimeChildProcess, RuntimeProcessSpawner } from '../../process.js';
import { RuntimeModuleError } from '../../errors.js';
import { withTrustedNodePath } from '../../host-node-path.js';

const execFileAsync = promisify(execFile);
const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const DEFAULT_CLOSE_GRACE_MS = 3_000;
const STDERR_TAIL_BYTES = 8 * 1024;

export interface CodexAccountObservation {
  readonly status: 'present' | 'absent' | 'unknown';
  readonly reasonCode: string;
  readonly requiresOpenaiAuth?: boolean;
  readonly accountType?: string;
}

export interface CodexCatalogModel {
  readonly modelId: string;
  readonly displayName?: string;
  readonly defaultEffort?: string;
  readonly efforts?: readonly string[];
  readonly isDefault?: boolean;
}

export type CodexProviderAuthMode =
  | 'openai'
  | 'none'
  | 'environment_variable'
  | 'unknown';

export interface CodexCatalogObservation {
  readonly providerId: string;
  readonly source: 'live' | 'bundled' | 'unconfirmed';
  readonly reasonCode?: string;
  readonly authMode: CodexProviderAuthMode;
  /** False means the selected provider requirement could not be read. */
  readonly providerListAvailable: boolean;
  readonly providerName?: string;
  readonly baseUrl?: string;
  /** Non-secret provider metadata; the value is never returned. */
  readonly envKey?: string;
  readonly envKeyPresent?: boolean;
  readonly models: readonly CodexCatalogModel[];
}

export interface CodexEnvironmentOptions {
  readonly codexHome: string;
  readonly home?: string;
  readonly tmpDir?: string;
  readonly pathEnv?: string;
  readonly extra?: Readonly<Record<string, string>>;
}

export function defaultCodexHome(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir()
): string {
  const configured = env.CODEX_HOME?.trim();
  if (configured !== undefined && configured !== '' && path.isAbsolute(configured)) {
    return configured;
  }
  return path.join(home, '.codex');
}

export function codexEnvironment(options: CodexEnvironmentOptions): Record<string, string> {
  const home = options.home ?? process.env.HOME ?? os.homedir();
  const result: Record<string, string> = {
    HOME: home,
    CODEX_HOME: options.codexHome,
    PATH: options.pathEnv ?? process.env.PATH ?? '/usr/bin:/bin',
    TMPDIR: options.tmpDir ?? process.env.TMPDIR ?? os.tmpdir(),
    LANG: 'C',
    LC_ALL: 'C'
  };
  for (const [key, value] of Object.entries(options.extra ?? {})) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) result[key] = value;
  }
  result.PATH = withTrustedNodePath(result.PATH);
  return result;
}

class DefaultCodexSpawner implements RuntimeProcessSpawner {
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

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

export interface CodexAppServerOptions {
  readonly executablePath: string;
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly spawner?: RuntimeProcessSpawner;
  readonly startupTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly closeGraceMs?: number;
  readonly onNotification?: (method: string, params: Readonly<Record<string, unknown>>) => void;
}

export class CodexRpcError extends Error {
  readonly code?: number;
  readonly data?: unknown;

  constructor(message: string, code?: number, data?: unknown) {
    super(message);
    this.name = 'CodexRpcError';
    this.code = code;
    this.data = data;
  }
}

/**
 * One owned Codex app-server process speaking the stdio JSON-RPC protocol.
 * Request ids, notification decoding and process shutdown stay in this
 * adapter; callers only see typed operations.
 */
export class CodexAppServerClient {
  readonly #options: CodexAppServerOptions;
  readonly #pending = new Map<number, PendingRequest>();
  #child: RuntimeChildProcess | undefined;
  #lines: ReturnType<typeof createInterface> | undefined;
  #nextId = 1;
  #closed = false;
  #stderr = '';
  #exit: Promise<void> | undefined;

  constructor(options: CodexAppServerOptions) {
    this.#options = options;
  }

  get stderrTail(): string {
    return this.#stderr;
  }

  async start(): Promise<void> {
    if (this.#child !== undefined) return;
    const spawner = this.#options.spawner ?? new DefaultCodexSpawner();
    const child = spawner.spawn(
      this.#options.executablePath,
      ['--no-daemon', 'app-server', '--listen', 'stdio://'],
      { env: this.#options.env, cwd: this.#options.cwd }
    );
    this.#child = child;
    if (child.stdin === undefined) {
      throw new CodexRpcError('The Codex spawner did not provide an owned stdin lane.');
    }
    child.stderr.on('data', (chunk) => {
      this.#stderr = `${this.#stderr}${String(chunk)}`.slice(-STDERR_TAIL_BYTES);
    });
    this.#exit = new Promise((resolve) => {
      child.on('exit', () => {
        this.#settleAll(new CodexRpcError('The Codex app-server process exited.'));
        resolve();
      });
      child.on('error', (error) => {
        this.#settleAll(error);
      });
    });
    this.#lines = createInterface({ input: child.stdout });
    this.#lines.on('line', (line) => this.#handleLine(line));
    await this.request('initialize', {
      clientInfo: {
        name: 'workbench-runtime',
        title: 'Workbench Runtime',
        version: '0'
      },
      capabilities: { experimentalApi: true }
    }, this.#options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS);
    this.notify('initialized');
  }

  request(
    method: string,
    params: unknown,
    timeoutMs = this.#options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  ): Promise<unknown> {
    if (this.#closed || this.#child === undefined) {
      return Promise.reject(new CodexRpcError('The Codex app-server is not running.'));
    }
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new CodexRpcError(`Codex request '${method}' timed out.`, undefined, { method }));
      }, timeoutMs);
      timer.unref?.();
      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.#write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    this.#write({ method, ...(params === undefined ? {} : { params }) });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#settleAll(new CodexRpcError('The Codex app-server client closed.'));
    this.#lines?.close();
    const child = this.#child;
    if (child === undefined) return;
    try {
      child.stdin?.end();
    } catch {
      /* already closed */
    }
    const grace = this.#options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS;
    const exited = await Promise.race([
      this.#exit?.then(() => true) ?? Promise.resolve(true),
      new Promise<false>((resolve) => {
        const timer = setTimeout(() => resolve(false), grace);
        timer.unref?.();
      })
    ]);
    if (!exited) {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      await Promise.race([
        this.#exit ?? Promise.resolve(),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, grace);
          timer.unref?.();
        })
      ]);
    }
    this.#child = undefined;
  }

  #write(message: unknown): void {
    const stdin = this.#child?.stdin;
    if (stdin === undefined) throw new CodexRpcError('The Codex stdin lane is unavailable.');
    stdin.write(`${JSON.stringify(message)}\n`);
  }

  #handleLine(line: string): void {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof value !== 'object' || value === null) return;
    const record = value as Record<string, unknown>;
    if (typeof record.id === 'number' && (record.result !== undefined || record.error !== undefined)) {
      const pending = this.#pending.get(record.id);
      if (pending === undefined) return;
      this.#pending.delete(record.id);
      clearTimeout(pending.timer);
      if (record.error !== undefined) {
        const error = record.error as { code?: unknown; message?: unknown; data?: unknown };
        pending.reject(
          new CodexRpcError(
            typeof error.message === 'string' ? error.message : 'Codex RPC failed.',
            typeof error.code === 'number' ? error.code : undefined,
            error.data
          )
        );
      } else {
        pending.resolve(record.result);
      }
      return;
    }
    if (typeof record.method === 'string') {
      if (typeof record.id === 'number' || typeof record.id === 'string') {
        // Workbench grants no native approval or tool authority in this path.
        this.#write({
          id: record.id,
          error: {
            code: -32601,
            message: 'Workbench does not handle this native server request.'
          }
        });
        return;
      }
      if (this.#options.onNotification !== undefined && isRecord(record.params)) {
        this.#options.onNotification(record.method, record.params);
      }
    }
  }

  #settleAll(error: Error): void {
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.#pending.delete(id);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function failureReason(error: unknown): string {
  if (error instanceof RuntimeModuleError) return error.reasonCode ?? 'codex_native_unknown';
  const message = error instanceof Error ? error.message : String(error);
  if (/operation not permitted|permission denied|EACCES/i.test(message)) {
    return 'codex_store_unreadable';
  }
  if (/failed to read requirements|error loading configuration|failed to load configuration|managed preferences/i.test(message)) {
    return 'codex_config_unconfirmed';
  }
  if (/ENOENT|executable|not found/i.test(message)) {
    return 'codex_executable_unavailable';
  }
  return 'codex_native_unknown';
}

function accountObservation(result: Record<string, unknown>): CodexAccountObservation {
  const requiresOpenaiAuth =
    typeof result.requiresOpenaiAuth === 'boolean' ? result.requiresOpenaiAuth : undefined;
  if (result.account === null) {
    if (requiresOpenaiAuth === false) {
      return {
        status: 'present',
        reasonCode: 'native_provider_no_openai_auth',
        requiresOpenaiAuth
      };
    }
    return {
      status: 'absent',
      reasonCode: 'no_native_account',
      ...(requiresOpenaiAuth === undefined ? {} : { requiresOpenaiAuth })
    };
  }
  const account = record(result.account);
  if (account !== undefined && typeof account.type === 'string') {
    return {
      status: 'present',
      reasonCode: 'native_account_present',
      ...(requiresOpenaiAuth === undefined ? {} : { requiresOpenaiAuth }),
      accountType: account.type
    };
  }
  return {
    status: 'unknown',
    reasonCode: 'native_account_unconfirmed',
    ...(requiresOpenaiAuth === undefined ? {} : { requiresOpenaiAuth })
  };
}

function liveModels(result: unknown): {
  readonly models: readonly CodexCatalogModel[];
  readonly nextCursor?: string;
} {
  const body = record(result);
  if (body === undefined || !Array.isArray(body.data)) {
    throw new CodexRpcError('Codex model/list returned an unexpected payload.');
  }
  const models: CodexCatalogModel[] = [];
  const seen = new Set<string>();
  for (const raw of body.data) {
    const item = record(raw);
    if (item === undefined || item.hidden === true) continue;
    const modelId = optionalString(item.id) ?? optionalString(item.model);
    if (modelId === undefined || seen.has(modelId)) continue;
    seen.add(modelId);
    const efforts = Array.isArray(item.supportedReasoningEfforts)
      ? item.supportedReasoningEfforts
          .map((entry) => record(entry)?.reasoningEffort)
          .filter((entry): entry is string => typeof entry === 'string' && entry !== '')
      : [];
    models.push({
      modelId,
      ...(optionalString(item.displayName) === undefined
        ? {}
        : { displayName: optionalString(item.displayName)! }),
      ...(optionalString(item.defaultReasoningEffort) === undefined
        ? {}
        : { defaultEffort: optionalString(item.defaultReasoningEffort)! }),
      ...(efforts.length === 0 ? {} : { efforts }),
      ...(item.isDefault === true ? { isDefault: true } : {})
    });
  }
  return {
    models,
    ...(typeof body.nextCursor === 'string' ? { nextCursor: body.nextCursor } : {})
  };
}

function bundledModels(payload: unknown): readonly CodexCatalogModel[] {
  const body = record(payload);
  if (body === undefined || !Array.isArray(body.models)) return [];
  const models: CodexCatalogModel[] = [];
  const seen = new Set<string>();
  for (const raw of body.models) {
    const item = record(raw);
    if (item === undefined || item.visibility === 'hide') continue;
    const modelId = optionalString(item.slug);
    if (modelId === undefined || seen.has(modelId)) continue;
    seen.add(modelId);
    const efforts = Array.isArray(item.supported_reasoning_levels)
      ? item.supported_reasoning_levels
          .map((entry) => record(entry)?.effort)
          .filter((entry): entry is string => typeof entry === 'string' && entry !== '')
      : [];
    models.push({
      modelId,
      ...(optionalString(item.display_name) === undefined
        ? {}
        : { displayName: optionalString(item.display_name)! }),
      ...(optionalString(item.default_reasoning_level) === undefined
        ? {}
        : { defaultEffort: optionalString(item.default_reasoning_level)! }),
      ...(efforts.length === 0 ? {} : { efforts })
    });
  }
  return models;
}

async function bundledCatalog(
  options: CodexAppServerOptions,
  providerId: string,
  authMode: CodexProviderAuthMode,
  providerListAvailable: boolean,
  providerName: string | undefined,
  baseUrl: string | undefined,
  envKey: string | undefined,
  envKeyPresent: boolean | undefined
): Promise<CodexCatalogObservation> {
  try {
    const { stdout } = await execFileAsync(
      options.executablePath,
      ['--no-daemon', 'debug', 'models', '--bundled'],
      {
        cwd: options.cwd,
        env: options.env,
        timeout: 15_000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true
      }
    );
    const start = stdout.indexOf('{');
    const end = stdout.lastIndexOf('}');
    if (start < 0 || end <= start) {
      return {
        providerId,
        source: 'unconfirmed',
        reasonCode: 'native_catalog_unavailable',
        authMode,
        providerListAvailable,
        ...(providerName === undefined ? {} : { providerName }),
        ...(baseUrl === undefined ? {} : { baseUrl }),
        ...(envKey === undefined ? {} : { envKey }),
        ...(envKeyPresent === undefined ? {} : { envKeyPresent }),
        models: []
      };
    }
    const models = bundledModels(JSON.parse(stdout.slice(start, end + 1)));
    if (models.length === 0) {
      return {
        providerId,
        source: 'unconfirmed',
        reasonCode: 'native_catalog_empty',
        authMode,
        providerListAvailable,
        ...(providerName === undefined ? {} : { providerName }),
        ...(baseUrl === undefined ? {} : { baseUrl }),
        ...(envKey === undefined ? {} : { envKey }),
        ...(envKeyPresent === undefined ? {} : { envKeyPresent }),
        models: []
      };
    }
    return {
      providerId,
      source: 'bundled',
      authMode,
      providerListAvailable,
      ...(providerName === undefined ? {} : { providerName }),
      ...(baseUrl === undefined ? {} : { baseUrl }),
      ...(envKey === undefined ? {} : { envKey }),
      ...(envKeyPresent === undefined ? {} : { envKeyPresent }),
      models
    };
  } catch {
    return {
      providerId,
      source: 'unconfirmed',
      reasonCode: 'native_catalog_unavailable',
      authMode,
      providerListAvailable,
      ...(providerName === undefined ? {} : { providerName }),
      ...(baseUrl === undefined ? {} : { baseUrl }),
      ...(envKey === undefined ? {} : { envKey }),
      ...(envKeyPresent === undefined ? {} : { envKeyPresent }),
      models: []
    };
  }
}

export async function inspectCodexNative(options: CodexAppServerOptions): Promise<{
  readonly account: CodexAccountObservation;
  readonly catalog: CodexCatalogObservation;
}> {
  const client = new CodexAppServerClient(options);
  let account: CodexAccountObservation = {
    status: 'unknown',
    reasonCode: 'codex_native_unknown'
  };
  let providerId = 'openai';
  let authMode: CodexProviderAuthMode = 'unknown';
  let providerListAvailable = false;
  let providerName: string | undefined;
  let baseUrl: string | undefined;
  let envKey: string | undefined;
  let envKeyPresent: boolean | undefined;
  let live: readonly CodexCatalogModel[] = [];
  let liveFailed = false;
  try {
    await client.start();
    try {
      const result = await client.request('account/read', { refreshToken: false });
      const body = record(result);
      if (body === undefined) {
        account = { status: 'unknown', reasonCode: 'native_account_unconfirmed' };
      } else {
        account = accountObservation(body);
      }
    } catch (error) {
      account = { status: 'unknown', reasonCode: failureReason(error) };
    }
    try {
      const providers = record(await client.request('modelProvider/list', {}));
      if (providers !== undefined && Array.isArray(providers.data)) {
        providerListAvailable = true;
      }
      const defaultProvider = optionalString(providers?.defaultProviderId);
      if (defaultProvider !== undefined) providerId = defaultProvider;
      const entries = Array.isArray(providers?.data) ? providers.data : [];
      const selected =
        entries
          .map((entry) => record(entry))
          .find((entry): entry is Record<string, unknown> => optionalString(entry?.id) === providerId) ??
        undefined;
      if (selected === undefined) {
        authMode = 'unknown';
      } else {
        providerName = optionalString(selected.name);
        baseUrl = optionalString(selected.baseUrl);
        const settings = record(selected.settings);
        const type = optionalString(settings?.type);
        const auth = record(settings?.auth);
        const mode = optionalString(auth?.mode);
        if (type === 'openai') {
          authMode = 'openai';
        } else if (mode === 'none') {
          authMode = 'none';
        } else if (mode === 'environmentVariable') {
          const key = optionalString(auth?.envKey);
          if (key === undefined || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
            authMode = 'unknown';
          } else {
            authMode = 'environment_variable';
            envKey = key;
            envKeyPresent =
              optionalString(options.env[key]) !== undefined ||
              optionalString(process.env[key]) !== undefined;
          }
        } else {
          authMode = 'unknown';
        }
      }
    } catch {
      authMode = 'unknown';
      providerListAvailable = false;
    }
    try {
      let cursor: string | undefined;
      const seen = new Set<string>();
      const collected: CodexCatalogModel[] = [];
      for (let page = 0; page < 20; page += 1) {
        const result = await client.request('model/list', {
          limit: 100,
          ...(cursor === undefined ? {} : { cursor })
        });
        const parsed = liveModels(result);
        collected.push(...parsed.models);
        if (parsed.nextCursor === undefined) break;
        if (seen.has(parsed.nextCursor)) {
          liveFailed = true;
          break;
        }
        seen.add(parsed.nextCursor);
        cursor = parsed.nextCursor;
      }
      live = collected;
    } catch {
      liveFailed = true;
    }
  } catch (error) {
    account = { status: 'unknown', reasonCode: failureReason(error) };
    liveFailed = true;
  } finally {
    await client.close().catch(() => undefined);
  }
  if (live.length > 0 && !liveFailed) {
    return {
      account,
      catalog: {
        providerId,
        source: 'live',
        authMode,
        providerListAvailable,
        ...(providerName === undefined ? {} : { providerName }),
        ...(baseUrl === undefined ? {} : { baseUrl }),
        ...(envKey === undefined ? {} : { envKey }),
        ...(envKeyPresent === undefined ? {} : { envKeyPresent }),
        models: live
      }
    };
  }
  const fallback = await bundledCatalog(
    options,
    providerId,
    authMode,
    providerListAvailable,
    providerName,
    baseUrl,
    envKey,
    envKeyPresent
  );
  return { account, catalog: fallback };
}

export function defaultLoginGuidance(executablePath: string, codexHome?: string): {
  readonly executablePath: string;
  readonly argv: readonly string[];
  readonly display: string;
} {
  const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
  return {
    executablePath,
    argv: ['login'],
    display: `${codexHome === undefined ? '' : `CODEX_HOME=${quote(codexHome)} `}${quote(executablePath)} login`
  };
}

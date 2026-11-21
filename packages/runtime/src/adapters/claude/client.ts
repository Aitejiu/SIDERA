import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { RuntimeChildProcess, RuntimeProcessSpawner } from '../../process.js';
import { RuntimeModuleError } from '../../errors.js';
import { withTrustedNodePath } from '../../host-node-path.js';

const LIST_MODELS_REQUEST_ID = 'workbench-list-models';
const LIST_MODELS_TIMEOUT_MS = 20_000;
const AUTH_TIMEOUT_MS = 10_000;

export interface ClaudeAccountObservation {
  readonly status: 'present' | 'absent' | 'unknown' | 'invalid';
  readonly reasonCode: string;
  readonly authMethod?: string;
  readonly apiKeySource?: string;
}

export interface ClaudeCatalogModel {
  readonly modelId: string;
  readonly displayName?: string;
  readonly efforts?: readonly string[];
  readonly isDefault?: boolean;
}

export interface ClaudeCatalogObservation {
  readonly providerId: 'anthropic';
  readonly source: 'live' | 'unconfirmed';
  readonly reasonCode?: string;
  readonly models: readonly ClaudeCatalogModel[];
}

export interface ClaudeEnvironmentOptions {
  readonly configDir: string;
  readonly home?: string;
  readonly tmpDir?: string;
  readonly pathEnv?: string;
  readonly extra?: Readonly<Record<string, string>>;
}

export function claudeAuthEnvironmentPresent(
  extra: Readonly<Record<string, string>> | undefined = undefined
): boolean {
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] as const) {
    const injected = extra?.[key];
    if (injected !== undefined && injected !== '') return true;
    const hostValue = process.env[key];
    if (hostValue !== undefined && hostValue !== '') return true;
  }
  return false;
}

export function defaultClaudeConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir()
): string {
  const configured = env.CLAUDE_CONFIG_DIR?.trim();
  if (configured !== undefined && configured !== '' && path.isAbsolute(configured)) {
    return configured;
  }
  return path.join(home, '.claude');
}

export function claudeEnvironment(options: ClaudeEnvironmentOptions): Record<string, string> {
  const home = options.home ?? process.env.HOME ?? os.homedir();
  const result: Record<string, string> = {
    HOME: home,
    CLAUDE_CONFIG_DIR: options.configDir,
    PATH: withTrustedNodePath(options.pathEnv ?? process.env.PATH),
    TMPDIR: options.tmpDir ?? process.env.TMPDIR ?? os.tmpdir(),
    LANG: 'C',
    LC_ALL: 'C'
  };
  for (const [key, value] of Object.entries(options.extra ?? {})) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) result[key] = value;
  }
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'] as const) {
    if (result[key] !== undefined) continue;
    const hostValue = process.env[key];
    if (hostValue !== undefined && hostValue !== '') result[key] = hostValue;
  }
  result.PATH = withTrustedNodePath(result.PATH);
  return result;
}

class DefaultClaudeSpawner implements RuntimeProcessSpawner {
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
  readonly stdin?: string;
  readonly timeoutMs: number;
}): Promise<{ readonly stdout: string; readonly stderr: string; readonly exit: number | null; readonly signal: NodeJS.Signals | null }> {
  const spawner = options.spawner ?? new DefaultClaudeSpawner();
  const child = spawner.spawn(options.executablePath, options.args, {
    env: options.env,
    cwd: options.cwd
  });
  if (child.stdin !== undefined) {
    if (options.stdin !== undefined) child.stdin.write(options.stdin);
    child.stdin.end();
  } else if (options.stdin !== undefined) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'The Claude launcher did not provide an owned stdin lane.',
      'claude_stdin_unavailable'
    );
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

export function claudeLoginGuidance(executablePath: string, configDir?: string): {
  readonly executablePath: string;
  readonly argv: readonly string[];
  readonly display: string;
} {
  const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
  return {
    executablePath,
    argv: ['auth', 'login'],
    display: `${configDir === undefined ? '' : `CLAUDE_CONFIG_DIR=${quote(configDir)} `}${quote(executablePath)} auth login`
  };
}

export async function readClaudeAccount(options: {
  readonly executablePath: string;
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly spawner?: RuntimeProcessSpawner;
}): Promise<ClaudeAccountObservation> {
  const result = await runProcess({
    executablePath: options.executablePath,
    args: ['auth', 'status', '--json'],
    cwd: options.cwd,
    env: options.env,
    ...(options.spawner === undefined ? {} : { spawner: options.spawner }),
    timeoutMs: AUTH_TIMEOUT_MS
  });
  let parsed: Record<string, unknown> | undefined;
  try {
    const candidate = record(JSON.parse(result.stdout.trim()));
    if (candidate !== undefined && typeof candidate.loggedIn === 'boolean') parsed = candidate;
  } catch {
    /* fall through to a line scan for wrappers that prefix prose */
  }
  if (parsed === undefined) {
    for (const line of result.stdout.split('\n')) {
      if (line.trim() === '') continue;
      try {
        const candidate = record(JSON.parse(line));
        if (candidate !== undefined && typeof candidate.loggedIn === 'boolean') parsed = candidate;
      } catch {
        /* stderr/prose is not a typed state */
      }
    }
  }
  if (parsed === undefined) {
    return { status: 'unknown', reasonCode: 'native_account_unconfirmed' };
  }
  const loggedIn = parsed.loggedIn === true;
  const authMethod = optionalString(parsed.authMethod);
  const apiKeySource = optionalString(parsed.apiKeySource);
  if (!loggedIn) {
    return {
      status: 'absent',
      reasonCode: 'no_native_account',
      ...(authMethod === undefined ? {} : { authMethod })
    };
  }
  const expires = optionalString(parsed.loginExpiresAt);
  if (expires !== undefined) {
    const when = Date.parse(expires);
    if (Number.isFinite(when) && when <= Date.now()) {
      return {
        status: 'invalid',
        reasonCode: 'native_login_expired',
        ...(authMethod === undefined ? {} : { authMethod })
      };
    }
  }
  return {
    status: 'present',
    reasonCode: 'native_account_present',
    ...(authMethod === undefined ? {} : { authMethod }),
    ...(apiKeySource === undefined ? {} : { apiKeySource })
  };
}

function parseModels(stdout: string): ClaudeCatalogModel[] | undefined {
  for (const line of stdout.split('\n')) {
    if (line.trim() === '') continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (parsed.type !== 'control_response') continue;
    const envelope = record(parsed.response);
    if (envelope === undefined) continue;
    if (optionalString(envelope.request_id) !== LIST_MODELS_REQUEST_ID) continue;
    if (optionalString(envelope.subtype) !== 'success') return undefined;
    const payload = record(envelope.response);
    if (payload === undefined || !Array.isArray(payload.models)) return undefined;
    const models: ClaudeCatalogModel[] = [];
    const seen = new Set<string>();
    let defaultModel: ClaudeCatalogModel | undefined;
    let defaultModelId: string | undefined;
    let defaultDisabled = false;
    const project = (item: Record<string, unknown>, resolved: string): ClaudeCatalogModel => {
      const efforts = item.supportsEffort === true && Array.isArray(item.supportedEffortLevels)
        ? item.supportedEffortLevels.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
        : [];
      return {
        modelId: resolved,
        ...(optionalString(item.displayName) === undefined
          ? {}
          : { displayName: optionalString(item.displayName)! }),
        ...(efforts.length === 0 ? {} : { efforts })
      };
    };
    for (const raw of payload.models) {
      const item = record(raw);
      if (item === undefined) continue;
      const value = optionalString(item.value);
      const resolved = optionalString(item.resolvedModel) ?? value;
      if (resolved === undefined) continue;
      if (value === 'default') {
        defaultModelId = resolved;
        defaultDisabled = item.disabled === true;
        if (!defaultDisabled) defaultModel = project(item, resolved);
        continue;
      }
      if (item.disabled === true) continue;
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      models.push(project(item, resolved));
    }
    if (defaultModelId !== undefined) {
      const match = models.find((model) => model.modelId === defaultModelId);
      if (match !== undefined) {
        const index = models.indexOf(match);
        models[index] = { ...match, isDefault: true };
      } else if (defaultModel !== undefined) {
        models.push({ ...defaultModel, isDefault: true });
      }
    }
    return models;
  }
  return undefined;
}

export async function listClaudeModels(options: {
  readonly executablePath: string;
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly spawner?: RuntimeProcessSpawner;
}): Promise<ClaudeCatalogObservation> {
  const request = `${JSON.stringify({
    type: 'control_request',
    request_id: LIST_MODELS_REQUEST_ID,
    request: { subtype: 'list_models' }
  })}\n`;
  const result = await runProcess({
    executablePath: options.executablePath,
    args: [
      '--print',
      '--verbose',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--safe-mode',
      '--strict-mcp-config',
      '--tools', '',
      '--disable-slash-commands'
    ],
    cwd: options.cwd,
    env: options.env,
    ...(options.spawner === undefined ? {} : { spawner: options.spawner }),
    stdin: request,
    timeoutMs: LIST_MODELS_TIMEOUT_MS
  });
  const models = parseModels(result.stdout);
  if (models === undefined) {
    return {
      providerId: 'anthropic',
      source: 'unconfirmed',
      reasonCode: 'native_catalog_unavailable',
      models: []
    };
  }
  if (models.length === 0) {
    return {
      providerId: 'anthropic',
      source: 'unconfirmed',
      reasonCode: 'native_catalog_empty',
      models: []
    };
  }
  return { providerId: 'anthropic', source: 'live', models };
}

export async function findClaudeSession(
  configDir: string,
  sessionId: string
): Promise<string | undefined> {
  const target = `${sessionId}.jsonl`;
  const projects = path.join(configDir, 'projects');
  const boundedWalk = async (directory: string, depth: number): Promise<string | undefined> => {
    if (depth > 3) return undefined;
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const entry of entries.slice(0, 200)) {
      const child = path.join(directory, entry.name);
      if (entry.isFile() && entry.name === target) return child;
      if (entry.isDirectory()) {
        const found = await boundedWalk(child, depth + 1);
        if (found !== undefined) return found;
      }
    }
    return undefined;
  };
  return boundedWalk(projects, 0);
}

export const claudeTurnArgs = {
  common: [
    '-p',
    '--verbose',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--safe-mode',
    '--strict-mcp-config',
    '--tools', '',
    '--disable-slash-commands',
    '--permission-mode', 'plan'
  ]
} as const;

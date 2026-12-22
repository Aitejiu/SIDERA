import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJsonFile, writeJsonAtomic0600 } from '../../shared/atomic-json.js';

export class RuntimeModuleError extends Error {
  readonly code: string;
  readonly reasonCode?: string;

  constructor(code: string, message: string, reasonCode?: string) {
    super(message);
    this.name = 'RuntimeModuleError';
    this.code = code;
    this.reasonCode = reasonCode;
  }
}

export interface RuntimeInstallation {
  readonly runtimeId: string;
  readonly kind: string;
  readonly version: string;
  readonly executablePath: string;
  readonly registeredAt?: string;
  readonly capabilities?: {
    readonly metadata?: {
      readonly status: string;
    };
  };
}

export interface V2RuntimeUpdateInfo {
  readonly runtimeId?: string;
  readonly currentVersion?: string;
  readonly latestVersion?: string;
  readonly updateAvailable: boolean;
  readonly channel?: string;
  readonly source?: string;
  readonly managedExternally?: boolean;
  readonly unavailableReason?: string;
}

export interface V2RuntimeUpgradeResult {
  readonly runtimeId?: string;
  readonly kind: 'upgraded' | 'up_to_date' | 'failed' | 'unsupported';
  readonly previousVersion?: string;
  readonly installedVersion?: string;
  readonly reason?: string;
  readonly output?: string;
}

export interface V2UpdaterHostPort {
  listInstallations(): Promise<readonly RuntimeInstallation[]>;
  describeInstallation(runtimeId: string): Promise<RuntimeInstallation>;
  checkUpdate(runtimeId: string): Promise<V2RuntimeUpdateInfo | null>;
  upgrade(
    runtimeId: string,
    options?: { readonly signal?: AbortSignal }
  ): Promise<V2RuntimeUpgradeResult>;
  refreshProbe?(runtimeId: string): Promise<void> | void;
  isRuntimeBusy?(runtimeId: string): boolean | Promise<boolean>;
}

export function stripLeadingV(version: string): string {
  return version.trim().replace(/^v/i, '');
}

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (number | string)[];
}

const SEMVER_PATTERN =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(version: string): ParsedSemver | null {
  const match = SEMVER_PATTERN.exec(version.trim());
  if (!match) return null;
  const prerelease =
    match[4]?.split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part)) ?? [];
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease
  };
}

export function compareSemver(left: string, right: string): number | null {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return null;
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const count = Math.min(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < count; index += 1) {
    const leftId = a.prerelease[index]!;
    const rightId = b.prerelease[index]!;
    if (leftId === rightId) continue;
    if (typeof leftId === 'number' && typeof rightId === 'number') return leftId - rightId;
    if (typeof leftId === 'number') return -1;
    if (typeof rightId === 'number') return 1;
    return leftId < rightId ? -1 : 1;
  }
  return a.prerelease.length - b.prerelease.length;
}

export type RuntimeUpdateStrategy =
  | 'npm_global'
  | 'pnpm_global'
  | 'bun_global'
  | 'homebrew'
  | 'uv_tool'
  | 'native_cli'
  | 'desktop_app'
  | 'manual';

export type RuntimeUpdateStatus =
  | 'update_available'
  | 'up_to_date'
  | 'self_managed'
  | 'managed_externally'
  | 'check_failed'
  | 'unsupported';

export interface RuntimeUpdateInfo {
  readonly runtimeId: string;
  readonly kind: string;
  readonly installedVersion: string;
  readonly latestVersion: string | null;
  readonly status: RuntimeUpdateStatus;
  readonly updateAvailable: boolean;
  readonly canOneClickUpdate: boolean;
  readonly strategy: RuntimeUpdateStrategy;
  readonly strategyLabel: string;
  readonly packageName: string | null;
  readonly displayCommand: string | null;
  readonly reason: string | null;
  readonly checkedAt: string;
}

export type RuntimeUpdateJobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'unsupported';

export interface RuntimeUpdateJobSnapshot {
  readonly jobId: string;
  readonly runtimeId: string;
  readonly kind: string;
  readonly status: RuntimeUpdateJobStatus;
  readonly strategy: RuntimeUpdateStrategy;
  readonly strategyLabel: string;
  readonly lockKey: string | null;
  readonly previousVersion: string;
  readonly targetVersion: string | null;
  readonly currentVersion: string | null;
  readonly updatedRuntimeId: string | null;
  readonly updated: boolean;
  readonly displayCommand: string | null;
  readonly outputSummary: string;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly reason?: string | null;
  readonly preferenceMigrated: boolean;
  readonly migratedRuntimeConfigIds: readonly string[];
  readonly queuedAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly durationMs: number | null;
}

export interface RuntimeUpdatesListResult {
  readonly items: Readonly<Record<string, RuntimeUpdateInfo>>;
  readonly jobs?: Readonly<Record<string, RuntimeUpdateJobSnapshot>>;
  readonly checkedAt: string;
  readonly cached: boolean;
}

export interface RuntimeBatchUpdateOptions {
  readonly runtimeIds?: readonly string[];
  readonly force?: boolean;
}

export interface RuntimeBatchUpdateResult {
  readonly jobs: readonly RuntimeUpdateJobSnapshot[];
}

export interface RuntimeUpdateExecutionResult {
  readonly runtimeId: string;
  readonly updatedRuntimeId: string;
  readonly installation: RuntimeInstallation;
  readonly previousVersion: string;
  readonly currentVersion: string;
  readonly latestVersion: string | null;
  readonly updated: boolean;
  readonly status: RuntimeUpdateStatus;
  readonly strategy: RuntimeUpdateStrategy;
  readonly strategyLabel: string;
  readonly displayCommand: string;
  readonly durationMs: number;
  readonly outputSummary: string;
  readonly reason?: string | null;
  readonly preferenceMigrated: boolean;
  readonly migratedRuntimeConfigIds: readonly string[];
}

export interface RuntimeUpdater {
  checkAll(options?: { readonly refresh?: boolean }): Promise<RuntimeUpdatesListResult>;
  checkOne(runtimeId: string, options?: { readonly refresh?: boolean }): Promise<RuntimeUpdateInfo>;
  applyUpdate(
    runtimeId: string,
    options?: { readonly force?: boolean }
  ): Promise<RuntimeUpdateExecutionResult>;
  startBatchUpdates?(options?: RuntimeBatchUpdateOptions): Promise<RuntimeBatchUpdateResult>;
  getJobsSnapshot?(): Readonly<Record<string, RuntimeUpdateJobSnapshot>>;
  close(): Promise<void>;
}

export interface CommandRunRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly timeoutMs: number;
  readonly maxBufferBytes?: number;
  readonly signal?: AbortSignal;
}

export interface CommandRunResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export type CommandRunner = (request: CommandRunRequest) => Promise<CommandRunResult>;

export interface HostRuntimeUpdaterOptions {
  readonly host: V2UpdaterHostPort;
  readonly jobStorePath?: string;
  readonly codexHomeDirectory?: string;
  readonly now?: () => Date;
  readonly fetch?: typeof globalThis.fetch;
  readonly runCommand?: CommandRunner;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly cacheTtlMs?: number;
  readonly checkTimeoutMs?: number;
  readonly npmFallbackTimeoutMs?: number;
  readonly brewInfoTimeoutMs?: number;
  readonly updateTimeoutMs?: number;
  readonly daemonUpdateTimeoutMs?: number;
  readonly onJobChanged?: (job: RuntimeUpdateJobSnapshot) => void;
  readonly onUpdateSucceeded?: (result: RuntimeUpdateExecutionResult) => void;
}

const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_CHECK_TIMEOUT_MS = 3_500;
const DEFAULT_NPM_FALLBACK_TIMEOUT_MS = 4_000;
const DEFAULT_BREW_INFO_TIMEOUT_MS = 5_000;
const DEFAULT_UPDATE_TIMEOUT_MS = 180_000;
const DEFAULT_DAEMON_UPDATE_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BUFFER_BYTES = 256 * 1024;
const DEFAULT_MAX_OUTPUT_CHARS = 4_000;
const STALE_NPM_TEMP_MAX_AGE_MS = 60_000;
const CHECK_CONCURRENCY = 4;

const NPMMIRROR_REGISTRY = 'https://registry.npmmirror.com';
const NPMJS_REGISTRY = 'https://registry.npmjs.org';
const NPM_PACKAGE_NAME_PATTERN =
  /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

const ENV_STRIP_EXACT = new Set([
  'CLAUDECODE',
  'ELECTRON_RUN_AS_NODE',
  'NODE_OPTIONS',
  'BUN_OPTIONS',
  'CI'
]);

export function sanitizeSubprocessEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraEnv?: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (ENV_STRIP_EXACT.has(upper) || upper.startsWith('CLAUDE_CODE_')) {
      continue;
    }
    result[key] = value;
  }
  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (value === undefined) continue;
      result[key] = value;
    }
  }
  result.NO_COLOR = '1';
  result.NPM_CONFIG_UPDATE_NOTIFIER = 'false';
  result.LANG = 'en_US.UTF-8';
  return result;
}

function prependPathDir(env: NodeJS.ProcessEnv, binDir: string): NodeJS.ProcessEnv {
  if (!binDir) return env;
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  const current = env[pathKey] ?? '';
  const parts = current === '' ? [] : current.split(path.delimiter);
  if (parts[0] === binDir) return env;
  const filtered = parts.filter((entry) => entry !== binDir);
  return {
    ...env,
    [pathKey]: [binDir, ...filtered].join(path.delimiter)
  };
}

function collectSensitiveTokens(env: NodeJS.ProcessEnv): readonly string[] {
  const tokens = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    if (!value) continue;
    const upper = key.toUpperCase();
    if (/PROXY/.test(upper)) {
      const authMatch = /^(?:https?|socks(?:4[ah]?|5h?)):\/\/([^/@\s]+)@/i.exec(value.trim());
      if (authMatch?.[1]) {
        const creds = authMatch[1];
        if (creds.length >= 3) tokens.add(creds);
        const colonIdx = creds.indexOf(':');
        if (colonIdx >= 0) {
          const password = creds.slice(colonIdx + 1);
          if (password.length >= 3) tokens.add(password);
        }
      }
      continue;
    }
    if (/(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|AUTH|COOKIE|CREDENTIAL)/.test(upper)) {
      const trimmed = value.trim();
      if (trimmed.length >= 8) tokens.add(trimmed);
    }
  }
  return [...tokens].sort((left, right) => right.length - left.length);
}

const ANSI_ESCAPE_PATTERN =
  /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

export function sanitizeOutputText(
  raw: string,
  env?: NodeJS.ProcessEnv,
  maxChars = DEFAULT_MAX_OUTPUT_CHARS
): string {
  let clean = raw.replace(ANSI_ESCAPE_PATTERN, '').replace(/\r\n/g, '\n');
  // Redact embedded proxy/URL credentials like http://user:pass@host or socks5://user:pass@host
  clean = clean.replace(/((?:https?|socks(?:4[ah]?|5h?)):\/\/)([^/@\s]+)@/gi, '$1[redacted]@');
  // Redact common bearer/token key=value fragments
  clean = clean.replace(
    /\b(authorization\s*[:=]\s*bearer\s+)([^\s"']+)/gi,
    '$1[redacted]'
  );
  clean = clean.replace(
    /\b((?:token|password|passwd|secret|api[_-]?key)\s*[:=]\s*)([^\s"';&]+)/gi,
    '$1[redacted]'
  );
  if (env) {
    for (const secret of collectSensitiveTokens(env)) {
      clean = clean.split(secret).join('[redacted]');
    }
  }
  clean = clean.trim();
  if (clean.length <= maxChars) return clean;
  const suffix = '\n...[输出已截断]';
  if (maxChars <= suffix.length) return clean.slice(0, maxChars);
  return `${clean.slice(0, maxChars - suffix.length)}${suffix}`;
}

class BoundedStreamCollector {
  readonly #maxBytes: number;
  readonly #chunks: Buffer[] = [];
  #bytes = 0;
  #truncated = false;

  constructor(maxBytes = DEFAULT_MAX_BUFFER_BYTES) {
    this.#maxBytes = Math.max(1024, maxBytes);
  }

  push(chunk: Buffer | string): void {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (buf.length === 0) return;
    if (buf.length >= this.#maxBytes) {
      this.#chunks.length = 0;
      this.#chunks.push(buf.subarray(buf.length - this.#maxBytes));
      this.#bytes = this.#maxBytes;
      this.#truncated = true;
      return;
    }
    this.#chunks.push(buf);
    this.#bytes += buf.length;
    while (this.#bytes > this.#maxBytes && this.#chunks.length > 0) {
      this.#truncated = true;
      const head = this.#chunks[0]!;
      const excess = this.#bytes - this.#maxBytes;
      if (head.length <= excess) {
        this.#chunks.shift();
        this.#bytes -= head.length;
      } else {
        this.#chunks[0] = head.subarray(excess);
        this.#bytes -= excess;
      }
    }
  }

  toString(): string {
    if (this.#chunks.length === 0) return '';
    const text = Buffer.concat(this.#chunks).toString('utf8');
    return this.#truncated ? `[...前面输出已截断...]\n${text}` : text;
  }
}

export async function runHostCommand(request: CommandRunRequest): Promise<CommandRunResult> {
  const maxBytes = request.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
  const stdoutCollector = new BoundedStreamCollector(Math.floor(maxBytes / 2));
  const stderrCollector = new BoundedStreamCollector(Math.floor(maxBytes / 2));

  return new Promise<CommandRunResult>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;

    const child = spawn(request.command, [...request.args], {
      shell: false,
      env: request.env,
      ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const terminate = (markTimeout: boolean) => {
      if (settled) return;
      if (markTimeout) timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore ESRCH if child already exited.
      }
      killTimer ??= setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore ESRCH.
        }
      }, 2_000);
      killTimer.unref?.();
    };

    const timeoutTimer = setTimeout(() => terminate(true), request.timeoutMs);
    timeoutTimer.unref?.();

    const onAbort = () => terminate(false);
    if (request.signal) {
      if (request.signal.aborted) {
        terminate(false);
      } else {
        request.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      request.signal?.removeEventListener('abort', onAbort);
    };

    child.stdout?.on('data', (chunk: Buffer) => stdoutCollector.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderrCollector.push(chunk));

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode: code,
        signal,
        timedOut,
        stdout: stdoutCollector.toString(),
        stderr: stderrCollector.toString()
      });
    });
  });
}

function toSlash(value: string): string {
  return value.replaceAll('\\', '/');
}

function safeRealPath(executablePath: string): string {
  const resolved = path.resolve(executablePath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function formatInstalledVersion(rawVersion: string): string {
  const stripped = stripLeadingV(rawVersion.trim());
  return stripped === '' ? rawVersion.trim() : stripped;
}

function isDesktopOrReadOnlyStorePath(
  originalSlash: string,
  realSlash: string
): boolean {
  const candidates = [originalSlash, realSlash];
  for (const raw of candidates) {
    const lower = raw.toLowerCase();
    if (
      lower.includes('.app/contents/') ||
      lower.startsWith('/applications/') ||
      lower.startsWith('~/applications/') ||
      /^\/(?:users|home)\/[^/]+\/applications\//.test(lower) ||
      lower.includes('/application support/claude/') ||
      lower.startsWith('/nix/store/')
    ) {
      return true;
    }
  }
  return false;
}

interface NodePackageMatch {
  readonly packageName: string;
  readonly nodeModulesDir: string;
  readonly prefix: string;
  readonly matchedViaLib: boolean;
}

function readValidNpmPackageName(packageRoot: string): string | null {
  try {
    const pkgPath = path.join(packageRoot, 'package.json');
    if (!existsSync(pkgPath)) return null;
    const raw = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: unknown };
    if (typeof raw.name !== 'string') return null;
    const trimmed = raw.name.trim();
    return NPM_PACKAGE_NAME_PATTERN.test(trimmed) ? trimmed : null;
  } catch {
    return null;
  }
}

function matchNodeModulesPackage(
  realSlash: string,
  options?: { readonly allowProjectPackageJson?: boolean }
): NodePackageMatch | null {
  const libIdx = realSlash.lastIndexOf('/lib/node_modules/');
  const plainIdx = realSlash.lastIndexOf('/node_modules/');
  if (plainIdx < 0 && libIdx < 0) return null;

  const matchedViaLib = libIdx >= 0 && libIdx + '/lib'.length === plainIdx;
  const markerIdx = matchedViaLib ? libIdx : plainIdx;
  const markerLen = matchedViaLib ? '/lib/node_modules/'.length : '/node_modules/'.length;
  const prefixRaw = realSlash.slice(0, markerIdx);
  const prefix = prefixRaw === '' ? '/' : prefixRaw;

  // Exclude local nested node_modules inside another package or project dependency tree.
  if (prefixRaw.toLowerCase().includes('/node_modules/')) {
    return null;
  }
  // Exclude mise non-Node tool directories (e.g. /mise/installs/python/...).
  const miseMatch = /\/mise\/installs\/([^/]+)(?:\/|$)/i.exec(prefixRaw);
  if (miseMatch && miseMatch[1]?.toLowerCase() !== 'node') {
    return null;
  }

  const afterMarker = realSlash.slice(markerIdx + markerLen);
  const segments = afterMarker.split('/').filter((segment) => segment !== '');
  if (segments.length === 0) return null;

  let pkgDirName: string;
  if (segments[0]!.startsWith('@')) {
    if (segments.length < 2) return null;
    pkgDirName = `${segments[0]}/${segments[1]}`;
  } else {
    pkgDirName = segments[0]!;
  }

  const nodeModulesDir = matchedViaLib
    ? path.join(prefix, 'lib', 'node_modules')
    : path.join(prefix, 'node_modules');
  const packageRoot = path.join(nodeModulesDir, ...pkgDirName.split('/'));
  const packageName = readValidNpmPackageName(packageRoot);
  if (packageName === null) return null;

  // When matched directly via /node_modules/ (not /lib/node_modules/), ensure the
  // prefix is not an ordinary local Node project directory containing package.json.
  if (
    !matchedViaLib &&
    !options?.allowProjectPackageJson &&
    existsSync(path.join(prefix, 'package.json'))
  ) {
    return null;
  }

  return {
    packageName,
    nodeModulesDir,
    prefix,
    matchedViaLib
  };
}

function findBundledNpmBinary(npmPrefix: string): string {
  const candidates =
    process.platform === 'win32'
      ? [
          path.join(npmPrefix, 'npm.cmd'),
          path.join(npmPrefix, 'bin', 'npm.cmd'),
          path.join(path.dirname(process.execPath), 'npm.cmd')
        ]
      : [
          path.join(npmPrefix, 'bin', 'npm'),
          path.join(path.dirname(process.execPath), 'npm')
        ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

function findSiblingToolBinary(dir: string, toolName: string): string {
  const candidate = path.join(dir, process.platform === 'win32' ? `${toolName}.exe` : toolName);
  return existsSync(candidate) ? candidate : toolName;
}

interface HomebrewMatch {
  readonly brewKind: 'formula' | 'cask';
  readonly name: string;
  readonly prefix: string;
  readonly brewBin: string;
}

const HOMEBREW_KEG_PATTERN = /^(.*)\/(cellar|caskroom)\/([^/]+)\/[^/]+(?:\/|$)/i;

function matchHomebrew(realSlash: string): HomebrewMatch | null {
  const match = HOMEBREW_KEG_PATTERN.exec(realSlash);
  if (!match) return null;
  const prefix = match[1] === '' ? '/' : match[1]!;
  const brewKind = match[2]!.toLowerCase() === 'cellar' ? 'formula' : 'cask';
  const name = match[3]!;
  if (!name) return null;
  const kegBrew = path.join(prefix, 'bin', 'brew');
  const brewBin = existsSync(kegBrew) ? kegBrew : 'brew';
  return { brewKind, name, prefix, brewBin };
}

type ResolvedTarget =
  | {
      readonly kind: 'managed_externally';
      readonly strategy: 'desktop_app';
      readonly strategyLabel: string;
      readonly packageName: null;
      readonly canUpdate: false;
      readonly lockKey: null;
      readonly reason: string;
    }
  | {
      readonly kind: 'npm_global';
      readonly strategy: 'npm_global';
      readonly strategyLabel: string;
      readonly packageName: string;
      readonly nodeModulesDir: string;
      readonly npmPrefix: string;
      readonly npmBin: string;
      readonly canUpdate: true;
      readonly lockKey: string;
    }
  | {
      readonly kind: 'pnpm_global';
      readonly strategy: 'pnpm_global';
      readonly strategyLabel: string;
      readonly packageName: string;
      readonly pnpmBin: string;
      readonly canUpdate: true;
      readonly lockKey: string;
    }
  | {
      readonly kind: 'bun_global';
      readonly strategy: 'bun_global';
      readonly strategyLabel: string;
      readonly packageName: string;
      readonly bunBin: string;
      readonly canUpdate: true;
      readonly lockKey: string;
    }
  | {
      readonly kind: 'homebrew';
      readonly strategy: 'homebrew';
      readonly strategyLabel: string;
      readonly brewKind: 'formula' | 'cask';
      readonly packageName: string;
      readonly brewPrefix: string;
      readonly brewBin: string;
      readonly canUpdate: true;
      readonly lockKey: string;
    }
  | {
      readonly kind: 'uv_tool';
      readonly strategy: 'uv_tool';
      readonly strategyLabel: string;
      readonly packageName: string;
      readonly canUpdate: true;
      readonly lockKey: string;
    }
  | {
      readonly kind: 'native_claude';
      readonly strategy: 'native_cli';
      readonly strategyLabel: string;
      readonly packageName: '@anthropic-ai/claude-code';
      readonly executableToRun: string;
      readonly canUpdate: true;
      readonly lockKey: string;
    }
  | {
      readonly kind: 'native_opencode';
      readonly strategy: 'native_cli';
      readonly strategyLabel: string;
      readonly packageName: 'opencode-ai';
      readonly executableToRun: string;
      readonly canUpdate: true;
      readonly lockKey: string;
    }
  | {
      readonly kind: 'native_antigravity';
      readonly strategy: 'native_cli';
      readonly strategyLabel: string;
      readonly packageName: null;
      readonly executableToRun: string;
      readonly canUpdate: true;
      readonly lockKey: string;
    }
  | {
      readonly kind: 'manual';
      readonly strategy: 'manual';
      readonly strategyLabel: string;
      readonly packageName: null;
      readonly canUpdate: false;
      readonly lockKey: null;
      readonly reason: string;
    };

function resolveUpdateTarget(installation: RuntimeInstallation): ResolvedTarget {
  const originalPath = path.resolve(installation.executablePath);
  const realPath = safeRealPath(originalPath);
  const originalSlash = toSlash(originalPath);
  const realSlash = toSlash(realPath);
  const lowerOriginal = originalSlash.toLowerCase();
  const lowerReal = realSlash.toLowerCase();

  // 1. Desktop app bundle / read-only store (zero probe, zero spawn)
  if (isDesktopOrReadOnlyStorePath(originalSlash, realSlash)) {
    return {
      kind: 'managed_externally',
      strategy: 'desktop_app',
      strategyLabel: '桌面应用托管',
      packageName: null,
      canUpdate: false,
      lockKey: null,
      reason: '由宿主桌面应用或只读包存储管理，随宿主应用更新自动升级。'
    };
  }

  // 2a. bun global
  if (
    lowerOriginal.includes('/.bun/bin/') ||
    lowerReal.includes('/.bun/bin/') ||
    lowerReal.includes('/.bun/install/global/node_modules/')
  ) {
    const match = matchNodeModulesPackage(realSlash, { allowProjectPackageJson: true });
    if (match) {
      const bunBinDir = path.dirname(originalPath);
      return {
        kind: 'bun_global',
        strategy: 'bun_global',
        strategyLabel: 'Bun 全局包',
        packageName: match.packageName,
        bunBin: findSiblingToolBinary(bunBinDir, 'bun'),
        canUpdate: true,
        lockKey: 'bun_global'
      };
    }
  }

  // 2b. pnpm global
  if (
    lowerReal.includes('/pnpm/global/') ||
    lowerOriginal.includes('/.local/share/pnpm/') ||
    lowerReal.includes('/.local/share/pnpm/') ||
    lowerOriginal.includes('/library/pnpm/') ||
    lowerReal.includes('/library/pnpm/')
  ) {
    const match = matchNodeModulesPackage(realSlash, { allowProjectPackageJson: true });
    if (match) {
      const pnpmBinDir = path.dirname(originalPath);
      return {
        kind: 'pnpm_global',
        strategy: 'pnpm_global',
        strategyLabel: 'pnpm 全局包',
        packageName: match.packageName,
        pnpmBin: findSiblingToolBinary(pnpmBinDir, 'pnpm'),
        canUpdate: true,
        lockKey: 'pnpm_global'
      };
    }
  }

  // 2c. npm global (nvm / fnm / volta / system Node globals)
  const npmMatch = matchNodeModulesPackage(realSlash);
  if (npmMatch) {
    return {
      kind: 'npm_global',
      strategy: 'npm_global',
      strategyLabel: 'npm 全局包',
      packageName: npmMatch.packageName,
      nodeModulesDir: npmMatch.nodeModulesDir,
      npmPrefix: npmMatch.prefix,
      npmBin: findBundledNpmBinary(npmMatch.prefix),
      canUpdate: true,
      lockKey: `npm:${npmMatch.prefix}`
    };
  }

  // 3. Homebrew (Cellar / Caskroom)
  const brew = matchHomebrew(realSlash);
  if (brew) {
    return {
      kind: 'homebrew',
      strategy: 'homebrew',
      strategyLabel: 'Homebrew',
      brewKind: brew.brewKind,
      packageName: brew.name,
      brewPrefix: brew.prefix,
      brewBin: brew.brewBin,
      canUpdate: true,
      lockKey: 'homebrew'
    };
  }

  // 4. uv tool
  const uvMatch =
    /\/uv\/tools\/([^/]+)\//i.exec(realSlash) ?? /\/uv\/tools\/([^/]+)\//i.exec(originalSlash);
  if (uvMatch?.[1]) {
    return {
      kind: 'uv_tool',
      strategy: 'uv_tool',
      strategyLabel: 'uv 工具',
      packageName: uvMatch[1],
      canUpdate: true,
      lockKey: `uv:${uvMatch[1]}`
    };
  }

  // 5. Native CLI official installers (must not live inside node_modules or Homebrew kegs)
  const insidePackageDir =
    lowerReal.includes('/node_modules/') ||
    lowerOriginal.includes('/node_modules/') ||
    lowerReal.includes('/cellar/') ||
    lowerReal.includes('/caskroom/');
  if (!insidePackageDir) {
    const executableToRun = existsSync(originalPath) ? originalPath : realPath;

    if (
      installation.kind === 'claude' &&
      (lowerReal.includes('/.local/share/claude/versions/') ||
        lowerOriginal.includes('/.local/share/claude/versions/') ||
        lowerReal.includes('/.claude/local/') ||
        lowerOriginal.includes('/.claude/local/') ||
        lowerOriginal.endsWith('/.local/bin/claude') ||
        lowerReal.endsWith('/.local/bin/claude'))
    ) {
      return {
        kind: 'native_claude',
        strategy: 'native_cli',
        strategyLabel: 'CLI 官方自更新',
        packageName: '@anthropic-ai/claude-code',
        executableToRun,
        canUpdate: true,
        lockKey: `native:${installation.runtimeId}`
      };
    }

    if (
      installation.kind === 'opencode' &&
      (lowerOriginal.includes('/.opencode/bin/opencode') ||
        lowerReal.includes('/.opencode/bin/opencode'))
    ) {
      return {
        kind: 'native_opencode',
        strategy: 'native_cli',
        strategyLabel: 'CLI 官方自更新',
        packageName: 'opencode-ai',
        executableToRun,
        canUpdate: true,
        lockKey: `native:${installation.runtimeId}`
      };
    }

    if (
      installation.kind === 'antigravity' &&
      (lowerOriginal.endsWith('/.local/bin/agy') ||
        lowerReal.endsWith('/.local/bin/agy') ||
        lowerOriginal.includes('/.antigravity/') ||
        lowerReal.includes('/.antigravity/'))
    ) {
      return {
        kind: 'native_antigravity',
        strategy: 'native_cli',
        strategyLabel: 'CLI 官方自更新',
        packageName: null,
        executableToRun,
        canUpdate: true,
        lockKey: `native:${installation.runtimeId}`
      };
    }
  }

  // 6. Unknown / custom path
  return {
    kind: 'manual',
    strategy: 'manual',
    strategyLabel: '自定义路径',
    packageName: null,
    canUpdate: false,
    lockKey: null,
    reason: '自定义安装路径，请在终端使用原安装方式手动升级。'
  };
}

function encodeNpmPackagePath(packageName: string): string {
  if (packageName.startsWith('@')) {
    const slashIdx = packageName.indexOf('/');
    const scope = packageName.slice(1, slashIdx);
    const leaf = packageName.slice(slashIdx + 1);
    return `@${encodeURIComponent(scope)}/${encodeURIComponent(leaf)}`;
  }
  return encodeURIComponent(packageName);
}

function normalizeCandidateVersion(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const first = raw.split(',', 1)[0]?.trim() ?? '';
  if (first === '' || first.toLowerCase() === 'latest') return null;
  const cleaned = stripLeadingV(first);
  return parseSemver(cleaned) !== null ? cleaned : null;
}

function compareVersionsForUpdate(
  installedRaw: string,
  latestRaw: string,
  options?: { readonly requireSameMajor?: boolean }
): {
  readonly status: 'update_available' | 'up_to_date';
  readonly updateAvailable: boolean;
  readonly latestVersion: string | null;
} {
  const installedDisplay = formatInstalledVersion(installedRaw);
  const installedParsed = parseSemver(installedDisplay);
  const latestNormalized = normalizeCandidateVersion(latestRaw);
  const latestParsed = latestNormalized ? parseSemver(latestNormalized) : null;

  if (!installedParsed || !latestParsed || !latestNormalized) {
    return {
      status: 'up_to_date',
      updateAvailable: false,
      latestVersion: null
    };
  }

  if (options?.requireSameMajor && latestParsed.major !== installedParsed.major) {
    return {
      status: 'up_to_date',
      updateAvailable: false,
      latestVersion: null
    };
  }

  // Stable installs only compare against stable upstream releases.
  if (installedParsed.prerelease.length === 0 && latestParsed.prerelease.length > 0) {
    return {
      status: 'up_to_date',
      updateAvailable: false,
      latestVersion: options?.requireSameMajor ? null : installedDisplay
    };
  }

  const cmp = compareSemver(latestNormalized, installedDisplay);
  if (cmp === null) {
    return {
      status: 'up_to_date',
      updateAvailable: false,
      latestVersion: null
    };
  }
  if (cmp > 0) {
    return {
      status: 'update_available',
      updateAvailable: true,
      latestVersion: latestNormalized
    };
  }
  if (cmp < 0) {
    return {
      status: 'up_to_date',
      updateAvailable: false,
      latestVersion: options?.requireSameMajor ? null : installedDisplay
    };
  }
  return {
    status: 'up_to_date',
    updateAvailable: false,
    latestVersion: latestNormalized
  };
}

function matchVersionedOriginFamily(slashPath: string): string | null {
  const versionsMatch = /^(.*\/versions)\/([^/]+)(?:\/.*)?$/i.exec(slashPath);
  if (versionsMatch?.[1] && versionsMatch[2]?.toLowerCase() !== 'node') {
    const normalizedParent = toSlash(safeRealPath(versionsMatch[1]));
    return `versions:${normalizedParent.toLowerCase()}`;
  }
  const brewMatch = /^(.*\/(?:cellar|caskroom)\/[^/]+)\/[^/]+(?:\/.*)?$/i.exec(slashPath);
  if (brewMatch?.[1]) {
    const normalizedParent = toSlash(safeRealPath(brewMatch[1]));
    return `brew:${normalizedParent.toLowerCase()}`;
  }
  return null;
}

function versionedOriginFamily(executablePath: string): string | null {
  const direct = matchVersionedOriginFamily(toSlash(executablePath));
  if (direct !== null) return direct;
  const resolved = toSlash(safeRealPath(executablePath));
  if (resolved === toSlash(executablePath)) return null;
  return matchVersionedOriginFamily(resolved);
}

function findHigherVersionedFamilySibling(
  installation: RuntimeInstallation,
  allInstallations: readonly RuntimeInstallation[]
): RuntimeInstallation | null {
  const family = versionedOriginFamily(installation.executablePath);
  if (family === null) return null;
  const currentVersion = formatInstalledVersion(installation.version);
  if (parseSemver(currentVersion) === null) return null;

  let maxSibling: RuntimeInstallation | null = null;
  for (const other of allInstallations) {
    if (other.runtimeId === installation.runtimeId) continue;
    if (other.kind !== installation.kind) continue;
    if (versionedOriginFamily(other.executablePath) !== family) continue;
    const otherVersion = formatInstalledVersion(other.version);
    const cmpCurrent = compareSemver(otherVersion, currentVersion);
    if (cmpCurrent === null || cmpCurrent <= 0) continue;
    if (maxSibling === null) {
      maxSibling = other;
    } else {
      const cmpMax = compareSemver(otherVersion, formatInstalledVersion(maxSibling.version));
      if (
        (cmpMax !== null && cmpMax > 0) ||
        ((cmpMax === null || cmpMax === 0) &&
          (other.registeredAt ?? '').localeCompare(maxSibling.registeredAt ?? '') > 0)
      ) {
        maxSibling = other;
      }
    }
  }
  return maxSibling;
}

function cleanupStaleNpmTempDirs(
  target: Extract<ResolvedTarget, { readonly kind: 'npm_global' }>,
  nowMs: number
): void {
  const slashIndex = target.packageName.indexOf('/');
  const scopeDir =
    slashIndex >= 0
      ? path.join(target.nodeModulesDir, target.packageName.slice(0, slashIndex))
      : target.nodeModulesDir;
  const leaf = slashIndex >= 0 ? target.packageName.slice(slashIndex + 1) : target.packageName;
  const prefix = `.${leaf}-`;
  try {
    const entries = readdirSync(scopeDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.name.startsWith(prefix)) continue;
      const fullPath = path.join(scopeDir, entry.name);
      try {
        const stat = lstatSync(fullPath);
        if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
        if (nowMs - stat.mtimeMs > STALE_NPM_TEMP_MAX_AGE_MS) {
          rmSync(fullPath, { recursive: true, force: true });
        }
      } catch {
        // Best-effort cleanup only.
      }
    }
  } catch {
    // Directory may not exist yet or be unreadable.
  }
}

function buildDisplayCommand(
  target: ResolvedTarget,
  latestVersion: string | null
): string | null {
  switch (target.kind) {
    case 'managed_externally':
    case 'manual':
      return null;
    case 'npm_global':
      return `npm install -g ${target.packageName}@${latestVersion ?? 'latest'}`;
    case 'pnpm_global':
      return `pnpm add -g ${target.packageName}@${latestVersion ?? 'latest'}`;
    case 'bun_global':
      return `bun add -g ${target.packageName}@${latestVersion ?? 'latest'}`;
    case 'homebrew':
      return `brew upgrade ${target.brewKind === 'cask' ? '--cask ' : ''}${target.packageName}`;
    case 'uv_tool':
      return `uv tool upgrade ${target.packageName}`;
    case 'native_claude':
      return 'claude update';
    case 'native_opencode':
      return 'opencode upgrade';
    case 'native_antigravity':
      return 'agy update';
  }
}

function normalizePersistedJob(raw: unknown): RuntimeUpdateJobSnapshot | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const jobId =
    typeof record.jobId === 'string'
      ? record.jobId
      : typeof record.id === 'string'
        ? record.id
        : '';
  const runtimeId = typeof record.runtimeId === 'string' ? record.runtimeId : '';
  if (jobId === '' || runtimeId === '') return null;
  const rawStatus = typeof record.status === 'string' ? record.status : 'failed';
  const status: RuntimeUpdateJobStatus =
    rawStatus === 'queued' ||
    rawStatus === 'running' ||
    rawStatus === 'succeeded' ||
    rawStatus === 'failed' ||
    rawStatus === 'unsupported'
      ? rawStatus
      : record.resultKind === 'unsupported'
        ? 'unsupported'
        : record.resultKind === 'upgraded' || record.resultKind === 'up_to_date'
          ? 'succeeded'
          : 'failed';
  const strategy =
    typeof record.strategy === 'string' ? (record.strategy as RuntimeUpdateStrategy) : 'manual';
  const queuedAt =
    typeof record.queuedAt === 'string' ? record.queuedAt : new Date().toISOString();
  const currentVersion =
    typeof record.currentVersion === 'string'
      ? record.currentVersion
      : typeof record.installedVersion === 'string'
        ? record.installedVersion
        : null;
  const outputSummary =
    typeof record.outputSummary === 'string'
      ? record.outputSummary
      : typeof record.output === 'string'
        ? record.output
        : '';
  const errorCode =
    typeof record.errorCode === 'string'
      ? record.errorCode
      : typeof record.reason === 'string'
        ? record.reason
        : null;
  const errorMessage =
    typeof record.errorMessage === 'string'
      ? record.errorMessage
      : typeof record.error === 'string'
        ? record.error
        : typeof record.message === 'string'
          ? record.message
          : null;
  const migratedRaw = record.migratedRuntimeConfigIds;
  return {
    jobId: jobId.startsWith('rtjob-') ? jobId : `rtjob-${jobId}`,
    runtimeId,
    kind: typeof record.kind === 'string' ? record.kind : runtimeId,
    status,
    strategy,
    strategyLabel: typeof record.strategyLabel === 'string' ? record.strategyLabel : '手动升级',
    lockKey: typeof record.lockKey === 'string' ? record.lockKey : null,
    previousVersion:
      typeof record.previousVersion === 'string' ? record.previousVersion : '0.0.0',
    targetVersion: typeof record.targetVersion === 'string' ? record.targetVersion : null,
    currentVersion,
    updatedRuntimeId: typeof record.updatedRuntimeId === 'string' ? record.updatedRuntimeId : null,
    updated: record.updated === true,
    displayCommand: typeof record.displayCommand === 'string' ? record.displayCommand : null,
    outputSummary,
    errorCode,
    errorMessage,
    ...(typeof record.reason === 'string' || record.reason === null
      ? { reason: typeof record.reason === 'string' ? record.reason : null }
      : {}),
    preferenceMigrated: record.preferenceMigrated === true,
    migratedRuntimeConfigIds: Array.isArray(migratedRaw)
      ? migratedRaw.filter((entry): entry is string => typeof entry === 'string')
      : [],
    queuedAt,
    startedAt: typeof record.startedAt === 'string' ? record.startedAt : null,
    finishedAt: typeof record.finishedAt === 'string' ? record.finishedAt : null,
    durationMs: typeof record.durationMs === 'number' ? record.durationMs : null
  };
}

function loadPersistedJobs(filePath: string | undefined): RuntimeUpdateJobSnapshot[] {
  if (filePath === undefined) return [];
  try {
    const loaded = readJsonFile<{ readonly jobs?: unknown } | null>(filePath, null);
    if (!loaded || !Array.isArray(loaded.jobs)) return [];
    const jobs: RuntimeUpdateJobSnapshot[] = [];
    for (const raw of loaded.jobs) {
      const normalized = normalizePersistedJob(raw);
      if (normalized !== null) jobs.push(normalized);
    }
    return jobs;
  } catch {
    return [];
  }
}

export function createHostRuntimeUpdater(options: HostRuntimeUpdaterOptions): RuntimeUpdater {
  const { host } = options;
  const now = options.now ?? (() => new Date());
  const fetchFn = options.fetch ?? globalThis.fetch;
  const runCmd = options.runCommand ?? runHostCommand;
  const baseEnv = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const checkTimeoutMs = options.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const npmFallbackTimeoutMs = options.npmFallbackTimeoutMs ?? DEFAULT_NPM_FALLBACK_TIMEOUT_MS;
  const brewInfoTimeoutMs = options.brewInfoTimeoutMs ?? DEFAULT_BREW_INFO_TIMEOUT_MS;
  const updateTimeoutMs = options.updateTimeoutMs ?? DEFAULT_UPDATE_TIMEOUT_MS;
  const daemonUpdateTimeoutMs = options.daemonUpdateTimeoutMs ?? DEFAULT_DAEMON_UPDATE_TIMEOUT_MS;

  interface CachedCheckEntry {
    readonly info: RuntimeUpdateInfo;
    readonly selectedRegistry?: string;
    readonly expiresAtMs: number;
  }

  const cache = new Map<string, CachedCheckEntry>();
  const inFlightChecks = new Map<string, Promise<CachedCheckEntry>>();
  const jobsByRuntimeId = new Map<string, RuntimeUpdateJobSnapshot>();
  const activeJobsByRuntimeId = new Map<
    string,
    {
      readonly jobId: string;
      readonly promise: Promise<RuntimeUpdateExecutionResult>;
    }
  >();
  const runningManagerLocks = new Set<string>();

  interface QueuedManagerTask {
    readonly jobId: string;
    readonly installation: RuntimeInstallation;
    readonly target: ResolvedTarget;
    readonly force: boolean;
    readonly resolve: (result: RuntimeUpdateExecutionResult) => void;
    readonly reject: (error: unknown) => void;
  }

  const managerQueues = new Map<string, QueuedManagerTask[]>();
  const activeAbortControllers = new Set<AbortController>();
  const activeOperations = new Set<Promise<unknown>>();
  let closed = false;
  const MAX_RETAINED_JOBS = 128;
  const jobStorePath =
    options.jobStorePath === undefined ? undefined : path.resolve(options.jobStorePath);
  const pendingStartTimers = new Set<ReturnType<typeof setTimeout>>();
  for (const loadedJob of loadPersistedJobs(jobStorePath)) {
    jobsByRuntimeId.set(loadedJob.runtimeId, loadedJob);
  }

  function persistJobs(): void {
    if (jobStorePath === undefined) return;
    try {
      const unique = new Map<string, RuntimeUpdateJobSnapshot>();
      for (const job of jobsByRuntimeId.values()) unique.set(job.jobId, job);
      writeJsonAtomic0600(jobStorePath, { version: 2, jobs: [...unique.values()] });
    } catch {
      // Job persistence is best-effort and must never break upgrades.
    }
  }

  function emitJobChanged(job: RuntimeUpdateJobSnapshot): void {
    try {
      options.onJobChanged?.(job);
    } catch {
      // Observer errors must never interrupt upgrade progression.
    }
  }

  function recordJobSnapshot(
    job: RuntimeUpdateJobSnapshot,
    aliasRuntimeId?: string
  ): RuntimeUpdateJobSnapshot {
    jobsByRuntimeId.set(job.runtimeId, job);
    if (aliasRuntimeId !== undefined && aliasRuntimeId !== job.runtimeId) {
      jobsByRuntimeId.set(aliasRuntimeId, job);
    }
    if (jobsByRuntimeId.size > MAX_RETAINED_JOBS) {
      const terminalEntries = [...jobsByRuntimeId.entries()]
        .filter(([, entry]) => entry.status === 'succeeded' || entry.status === 'failed')
        .sort((left, right) =>
          (left[1].finishedAt ?? left[1].queuedAt).localeCompare(
            right[1].finishedAt ?? right[1].queuedAt
          )
        );
      for (const [key] of terminalEntries) {
        if (jobsByRuntimeId.size <= MAX_RETAINED_JOBS) break;
        jobsByRuntimeId.delete(key);
      }
    }
    persistJobs();
    emitJobChanged(job);
    return job;
  }

  function getJobsSnapshot(): Readonly<Record<string, RuntimeUpdateJobSnapshot>> {
    const out: Record<string, RuntimeUpdateJobSnapshot> = {};
    for (const [runtimeId, job] of jobsByRuntimeId.entries()) {
      out[runtimeId] = job;
    }
    return out;
  }

  function trackOperation<T>(promise: Promise<T>): Promise<T> {
    activeOperations.add(promise);
    return promise.finally(() => {
      activeOperations.delete(promise);
    });
  }

  function cacheKeyFor(
    installation: RuntimeInstallation,
    higherSibling: RuntimeInstallation | null = null
  ): string {
    const siblingSuffix =
      higherSibling === null
        ? ''
        : `\0superseded:${higherSibling.runtimeId}:${higherSibling.version}`;
    return `${installation.runtimeId}\0${installation.version}\0${installation.executablePath}${siblingSuffix}`;
  }

  function assertOpen(): void {
    if (closed) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Runtime updater is closing.',
        'runtime_closed'
      );
    }
  }

  async function fetchJsonWithTimeout(
    url: string,
    timeoutMs: number
  ): Promise<unknown> {
    assertOpen();
    const controller = new AbortController();
    activeAbortControllers.add(controller);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const response = await fetchFn(url, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: controller.signal
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      return await response.json();
    } finally {
      clearTimeout(timer);
      activeAbortControllers.delete(controller);
    }
  }

  async function probeNpmLatest(packageName: string): Promise<{
    readonly version: string;
    readonly registry: string;
  }> {
    const encoded = encodeNpmPackagePath(packageName);
    try {
      const mirrorPayload = (await fetchJsonWithTimeout(
        `${NPMMIRROR_REGISTRY}/${encoded}/latest`,
        checkTimeoutMs
      )) as { version?: unknown } | null;
      const mirrorVersion = normalizeCandidateVersion(mirrorPayload?.version);
      if (mirrorVersion !== null) {
        return { version: mirrorVersion, registry: NPMMIRROR_REGISTRY };
      }
    } catch {
      // Fall through to official npm registry.
    }

    const officialPayload = (await fetchJsonWithTimeout(
      `${NPMJS_REGISTRY}/${encoded}/latest`,
      npmFallbackTimeoutMs
    )) as { version?: unknown } | null;
    const officialVersion = normalizeCandidateVersion(officialPayload?.version);
    if (officialVersion === null) {
      throw new Error(`未能从 npm 注册表解析 ${packageName} 的有效版本号。`);
    }
    return { version: officialVersion, registry: NPMJS_REGISTRY };
  }

  async function probeHomebrewLatest(
    target: Extract<ResolvedTarget, { readonly kind: 'homebrew' }>
  ): Promise<string> {
    const endpoint = target.brewKind === 'cask' ? 'cask' : 'formula';
    try {
      const apiPayload = (await fetchJsonWithTimeout(
        `https://formulae.brew.sh/api/${endpoint}/${encodeURIComponent(target.packageName)}.json`,
        checkTimeoutMs
      )) as { versions?: { stable?: unknown }; version?: unknown } | null;
      const raw =
        target.brewKind === 'cask' ? apiPayload?.version : apiPayload?.versions?.stable;
      const normalized = normalizeCandidateVersion(raw);
      if (normalized !== null) return normalized;
    } catch {
      // Fall back to local `brew info --json=v2`.
    }

    const controller = new AbortController();
    activeAbortControllers.add(controller);
    try {
      const env = sanitizeSubprocessEnv(baseEnv, {
        HOMEBREW_NO_AUTO_UPDATE: '1',
        HOMEBREW_NO_INSTALL_CLEANUP: '1'
      });
      const result = await runCmd({
        command: target.brewBin,
        args: ['info', '--json=v2', target.packageName],
        env,
        timeoutMs: brewInfoTimeoutMs,
        signal: controller.signal
      });
      if (result.timedOut || result.exitCode !== 0) {
        throw new Error('brew info 探测失败');
      }
      const parsed = JSON.parse(result.stdout) as {
        formulae?: Array<{ versions?: { stable?: unknown } }>;
        casks?: Array<{ version?: unknown }>;
      };
      const raw =
        target.brewKind === 'cask'
          ? parsed.casks?.[0]?.version
          : parsed.formulae?.[0]?.versions?.stable;
      const normalized = normalizeCandidateVersion(raw);
      if (normalized === null) {
        throw new Error(`未从 Homebrew 读取到 ${target.packageName} 的稳定版本号。`);
      }
      return normalized;
    } finally {
      activeAbortControllers.delete(controller);
    }
  }

  async function probeUvToolLatest(packageName: string): Promise<string> {
    const payload = (await fetchJsonWithTimeout(
      `https://pypi.org/pypi/${encodeURIComponent(packageName)}/json`,
      checkTimeoutMs
    )) as { info?: { version?: unknown } } | null;
    const normalized = normalizeCandidateVersion(payload?.info?.version);
    if (normalized === null) {
      throw new Error(`未从 PyPI 解析到 ${packageName} 的有效版本号。`);
    }
    return normalized;
  }

  async function probeManagedFallbackLatest(
    target: ResolvedTarget
  ): Promise<{ readonly latestVersion: string; readonly selectedRegistry?: string } | null> {
    switch (target.kind) {
      case 'homebrew':
        return { latestVersion: await probeHomebrewLatest(target) };
      case 'uv_tool':
        return { latestVersion: await probeUvToolLatest(target.packageName) };
      case 'npm_global':
      case 'pnpm_global':
      case 'bun_global':
      case 'native_claude':
      case 'native_opencode': {
        const probed = await probeNpmLatest(target.packageName);
        return {
          latestVersion: probed.version,
          selectedRegistry: probed.registry
        };
      }
      default:
        return null;
    }
  }

  async function probeInstallationUpdate(
    installation: RuntimeInstallation,
    higherSibling: RuntimeInstallation | null = null
  ): Promise<CachedCheckEntry> {
    const target = resolveUpdateTarget(installation);
    const installedVersion = formatInstalledVersion(installation.version);
    const checkedAt = now().toISOString();
    const expiresAtMs = now().getTime() + cacheTtlMs;

    if (target.kind === 'managed_externally') {
      return {
        info: {
          runtimeId: installation.runtimeId,
          kind: installation.kind,
          installedVersion,
          latestVersion: null,
          status: 'managed_externally',
          updateAvailable: false,
          canOneClickUpdate: false,
          strategy: target.strategy,
          strategyLabel: target.strategyLabel,
          packageName: null,
          displayCommand: null,
          reason: target.reason,
          checkedAt
        },
        expiresAtMs
      };
    }

    if (higherSibling !== null) {
      const siblingVersion = formatInstalledVersion(higherSibling.version);
      return {
        info: {
          runtimeId: installation.runtimeId,
          kind: installation.kind,
          installedVersion,
          latestVersion: null,
          status: 'managed_externally',
          updateAvailable: false,
          canOneClickUpdate: false,
          strategy: target.strategy,
          strategyLabel: target.strategyLabel,
          packageName: target.packageName,
          displayCommand: null,
          reason: `同一安装目录下已安装更高版本 v${siblingVersion}`,
          checkedAt
        },
        expiresAtMs
      };
    }

    try {
      const info = await host.checkUpdate(installation.runtimeId);
      const hostLatest = typeof info?.latestVersion === 'string' ? info.latestVersion.trim() : '';
      if (info?.managedExternally !== true && (info === null || hostLatest.length === 0)) {
        const fallback = await probeManagedFallbackLatest(target);
        if (fallback !== null) {
          const effectiveInstalled =
            info?.currentVersion?.trim() || installedVersion || '0.0.0';
          const comparison = compareVersionsForUpdate(
            effectiveInstalled,
            fallback.latestVersion
          );
          const latestVersion = comparison.latestVersion ?? fallback.latestVersion;
          const updateAvailable = comparison.updateAvailable;
          return {
            info: {
              runtimeId: installation.runtimeId,
              kind: installation.kind,
              installedVersion: effectiveInstalled,
              latestVersion,
              status: updateAvailable ? 'update_available' : 'up_to_date',
              updateAvailable,
              canOneClickUpdate: updateAvailable,
              strategy: target.strategy,
              strategyLabel: target.strategyLabel,
              packageName: target.packageName,
              displayCommand: buildDisplayCommand(target, latestVersion),
              reason: info?.unavailableReason ?? null,
              checkedAt
            },
            expiresAtMs,
            ...(fallback.selectedRegistry !== undefined
              ? { selectedRegistry: fallback.selectedRegistry }
              : {})
          };
        }
      }
      if (info === null) {
        return {
          info: {
            runtimeId: installation.runtimeId,
            kind: installation.kind,
            installedVersion,
            latestVersion: null,
            status: 'unsupported',
            updateAvailable: false,
            canOneClickUpdate: false,
            strategy: target.strategy,
            strategyLabel: target.strategyLabel,
            packageName: target.packageName,
            displayCommand: buildDisplayCommand(target, null),
            reason: target.kind === 'manual' ? target.reason : '当前运行时未提供版本检查信息',
            checkedAt
          },
          expiresAtMs
        };
      }
      const effectiveInstalled = info.currentVersion?.trim() || installedVersion || '0.0.0';
      const managedExternally = info.managedExternally === true;
      if (managedExternally) {
        return {
          info: {
            runtimeId: installation.runtimeId,
            kind: installation.kind,
            installedVersion: effectiveInstalled,
            latestVersion: info.latestVersion?.trim() || null,
            status: 'self_managed',
            updateAvailable: false,
            canOneClickUpdate: false,
            strategy: target.strategy,
            strategyLabel: target.strategyLabel,
            packageName: target.packageName,
            displayCommand: null,
            reason: info.unavailableReason ?? null,
            checkedAt
          },
          expiresAtMs
        };
      }
      const updateAvailable = info.updateAvailable === true;
      const latestVersion = info.latestVersion?.trim() || effectiveInstalled;
      const status: RuntimeUpdateStatus = updateAvailable ? 'update_available' : 'up_to_date';
      return {
        info: {
          runtimeId: installation.runtimeId,
          kind: installation.kind,
          installedVersion: effectiveInstalled,
          latestVersion,
          status,
          updateAvailable,
          canOneClickUpdate: updateAvailable,
          strategy: target.strategy,
          strategyLabel: target.strategyLabel,
          packageName: target.packageName,
          displayCommand: buildDisplayCommand(target, latestVersion),
          reason: info.unavailableReason ?? null,
          checkedAt
        },
        expiresAtMs
      };
    } catch (error) {
      assertOpen();
      if (error instanceof RuntimeModuleError && error.reasonCode === 'runtime_closed') {
        throw error;
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      const safeDetail = sanitizeOutputText(rawMessage, baseEnv, 240);
      return {
        info: {
          runtimeId: installation.runtimeId,
          kind: installation.kind,
          installedVersion,
          latestVersion: null,
          status: 'check_failed',
          updateAvailable: false,
          canOneClickUpdate: false,
          strategy: target.strategy,
          strategyLabel: target.strategyLabel,
          packageName: target.packageName,
          displayCommand: buildDisplayCommand(target, null),
          reason: safeDetail
            ? `无法检测上游最新版本（${safeDetail}），可在终端手动检查更新。`
            : '无法连接上游版本源，请检查网络或代理设置后重试。',
          checkedAt
        },
        expiresAtMs: now().getTime() + Math.min(cacheTtlMs, 30_000)
      };
    }
  }

  async function checkInstallation(
    installation: RuntimeInstallation,
    refresh: boolean,
    higherSibling: RuntimeInstallation | null = null
  ): Promise<{ readonly entry: CachedCheckEntry; readonly fromCache: boolean }> {
    const key = cacheKeyFor(installation, higherSibling);
    const existing = cache.get(key);
    if (!refresh && existing && now().getTime() < existing.expiresAtMs) {
      return { entry: existing, fromCache: true };
    }

    const inFlight = inFlightChecks.get(key);
    if (inFlight) {
      const entry = await inFlight;
      return { entry, fromCache: false };
    }

    const promise = probeInstallationUpdate(installation, higherSibling).then((entry) => {
      cache.set(key, entry);
      return entry;
    });
    inFlightChecks.set(key, promise);
    try {
      const entry = await promise;
      return { entry, fromCache: false };
    } finally {
      if (inFlightChecks.get(key) === promise) {
        inFlightChecks.delete(key);
      }
    }
  }

  function invalidateKindCache(kind: string): void {
    for (const [key, entry] of cache.entries()) {
      if (entry.info.kind === kind) {
        cache.delete(key);
      }
    }
  }

  async function checkOne(
    runtimeId: string,
    opts?: { readonly refresh?: boolean }
  ): Promise<RuntimeUpdateInfo> {
    assertOpen();
    const installation = await host.describeInstallation(runtimeId);
    const allInstallations = await host.listInstallations();
    const higherSibling = findHigherVersionedFamilySibling(installation, allInstallations);
    const { entry } = await checkInstallation(
      installation,
      opts?.refresh === true,
      higherSibling
    );
    return entry.info;
  }

  async function checkAll(
    opts?: { readonly refresh?: boolean }
  ): Promise<RuntimeUpdatesListResult> {
    assertOpen();
    const refresh = opts?.refresh === true;
    const installations = await host.listInstallations();
    const higherSiblingById = new Map<string, RuntimeInstallation | null>(
      installations.map((inst) => [
        inst.runtimeId,
        findHigherVersionedFamilySibling(inst, installations)
      ])
    );
    const validKeys = new Set(
      installations.map((inst) =>
        cacheKeyFor(inst, higherSiblingById.get(inst.runtimeId) ?? null)
      )
    );
    for (const key of cache.keys()) {
      if (!validKeys.has(key)) cache.delete(key);
    }

    if (installations.length === 0) {
      return {
        items: {},
        jobs: getJobsSnapshot(),
        checkedAt: now().toISOString(),
        cached: false
      };
    }

    const results = new Array<{ readonly entry: CachedCheckEntry; readonly fromCache: boolean }>(
      installations.length
    );
    let nextIndex = 0;
    const workerCount = Math.min(CHECK_CONCURRENCY, installations.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        for (;;) {
          assertOpen();
          const idx = nextIndex;
          nextIndex += 1;
          if (idx >= installations.length) return;
          const inst = installations[idx]!;
          results[idx] = await checkInstallation(
            inst,
            refresh,
            higherSiblingById.get(inst.runtimeId) ?? null
          );
        }
      })
    );

    const items: Record<string, RuntimeUpdateInfo> = {};
    let allFromCache = true;
    let latestCheckedAt = '';
    for (let idx = 0; idx < installations.length; idx += 1) {
      const inst = installations[idx]!;
      const res = results[idx]!;
      items[inst.runtimeId] = res.entry.info;
      if (!res.fromCache) allFromCache = false;
      if (res.entry.info.checkedAt > latestCheckedAt) {
        latestCheckedAt = res.entry.info.checkedAt;
      }
    }

    return {
      items,
      jobs: getJobsSnapshot(),
      checkedAt: latestCheckedAt || now().toISOString(),
      cached: allFromCache
    };
  }

  async function runUpgradeProcess(
    installation: RuntimeInstallation,
    target: Exclude<ResolvedTarget, { readonly kind: 'managed_externally' | 'manual' }>,
    knownLatestVersion: string | null,
    selectedRegistry: string | undefined
  ): Promise<{
    readonly displayCommand: string;
    readonly outputSummary: string;
    readonly durationMs: number;
  }> {
    const startedAtMs = Date.now();
    const controller = new AbortController();
    activeAbortControllers.add(controller);

    const runWithEnv = async (
      command: string,
      args: readonly string[],
      env: NodeJS.ProcessEnv
    ) => {
      const result = await runCmd({
        command,
        args,
        env,
        timeoutMs: updateTimeoutMs,
        signal: controller.signal
      });
      return result;
    };

    try {
      const displayCommand = buildDisplayCommand(target, knownLatestVersion) ?? '';
      let rawOutput = '';

      const finalizeUpgradeResult = (
        cmdResult: CommandRunResult,
        output: string,
        env: NodeJS.ProcessEnv,
        timeoutMessage: string,
        failurePrefix: string
      ) => {
        if (cmdResult.timedOut) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            `${timeoutMessage}。可在终端手动执行：${displayCommand}`,
            'runtime_update_timeout'
          );
        }
        if (cmdResult.exitCode !== 0) {
          const safeErr = sanitizeOutputText(output, env, 600);
          throw new RuntimeModuleError(
            'runtime_unavailable',
            `${failurePrefix}（退出码 ${cmdResult.exitCode ?? 'unknown'}）${
              safeErr ? `：${safeErr}` : ''
            }。可尝试在终端手动执行：${displayCommand}`,
            'runtime_update_failed'
          );
        }
        return {
          displayCommand,
          outputSummary: sanitizeOutputText(output, env),
          durationMs: Math.max(0, Date.now() - startedAtMs)
        };
      };

      if (target.kind === 'npm_global') {
        cleanupStaleNpmTempDirs(target, now().getTime());
        const targetSpec =
          knownLatestVersion !== null
            ? `${target.packageName}@${knownLatestVersion}`
            : `${target.packageName}@latest`;
        const npmBinDir = path.join(target.npmPrefix, 'bin');
        const npmEnv = prependPathDir(sanitizeSubprocessEnv(baseEnv), npmBinDir);
        const primaryRegistry = selectedRegistry ?? NPMMIRROR_REGISTRY;

        let cmdResult = await runWithEnv(
          target.npmBin,
          [
            'install',
            '-g',
            '--prefix',
            target.npmPrefix,
            '--no-audit',
            '--no-fund',
            `--registry=${primaryRegistry}`,
            targetSpec
          ],
          npmEnv
        );
        rawOutput = [cmdResult.stdout, cmdResult.stderr].filter(Boolean).join('\n');

        if (
          !cmdResult.timedOut &&
          cmdResult.exitCode !== 0 &&
          primaryRegistry !== NPMJS_REGISTRY &&
          !closed &&
          !controller.signal.aborted
        ) {
          const fallbackResult = await runWithEnv(
            target.npmBin,
            [
              'install',
              '-g',
              '--prefix',
              target.npmPrefix,
              '--no-audit',
              '--no-fund',
              `--registry=${NPMJS_REGISTRY}`,
              targetSpec
            ],
            npmEnv
          );
          const fallbackOutput = [fallbackResult.stdout, fallbackResult.stderr]
            .filter(Boolean)
            .join('\n');
          rawOutput = [rawOutput, '--- 回退官方 npm 源重试 ---', fallbackOutput]
            .filter(Boolean)
            .join('\n');
          cmdResult = fallbackResult;
        }

        return finalizeUpgradeResult(
          cmdResult,
          rawOutput,
          npmEnv,
          `更新超时（超过 ${Math.round(updateTimeoutMs / 1000)} 秒）`,
          '更新失败'
        );
      }

      if (target.kind === 'pnpm_global') {
        const targetSpec =
          knownLatestVersion !== null
            ? `${target.packageName}@${knownLatestVersion}`
            : `${target.packageName}@latest`;
        const env = sanitizeSubprocessEnv(baseEnv);
        const cmdResult = await runWithEnv(target.pnpmBin, ['add', '-g', targetSpec], env);
        rawOutput = [cmdResult.stdout, cmdResult.stderr].filter(Boolean).join('\n');
        return finalizeUpgradeResult(cmdResult, rawOutput, env, '更新超时', '更新失败');
      }

      if (target.kind === 'bun_global') {
        const targetSpec =
          knownLatestVersion !== null
            ? `${target.packageName}@${knownLatestVersion}`
            : `${target.packageName}@latest`;
        const env = sanitizeSubprocessEnv(baseEnv);
        const cmdResult = await runWithEnv(target.bunBin, ['add', '-g', targetSpec], env);
        rawOutput = [cmdResult.stdout, cmdResult.stderr].filter(Boolean).join('\n');
        return finalizeUpgradeResult(cmdResult, rawOutput, env, '更新超时', '更新失败');
      }

      if (target.kind === 'homebrew') {
        const env = sanitizeSubprocessEnv(baseEnv, {
          HOMEBREW_NO_AUTO_UPDATE: '1',
          HOMEBREW_NO_INSTALL_CLEANUP: '1'
        });
        const args =
          target.brewKind === 'cask'
            ? ['upgrade', '--cask', target.packageName]
            : ['upgrade', target.packageName];
        const cmdResult = await runWithEnv(target.brewBin, args, env);
        rawOutput = [cmdResult.stdout, cmdResult.stderr].filter(Boolean).join('\n');
        return finalizeUpgradeResult(
          cmdResult,
          rawOutput,
          env,
          'Homebrew 更新超时',
          'Homebrew 更新失败'
        );
      }

      if (target.kind === 'uv_tool') {
        const env = sanitizeSubprocessEnv(baseEnv);
        const cmdResult = await runWithEnv('uv', ['tool', 'upgrade', target.packageName], env);
        rawOutput = [cmdResult.stdout, cmdResult.stderr].filter(Boolean).join('\n');
        return finalizeUpgradeResult(cmdResult, rawOutput, env, 'uv 更新超时', 'uv 更新失败');
      }

      // native_cli: claude update / opencode upgrade / agy update
      const env = sanitizeSubprocessEnv(baseEnv);
      const args = target.kind === 'native_opencode' ? ['upgrade'] : ['update'];
      const cmdResult = await runWithEnv(target.executableToRun, args, env);
      rawOutput = [cmdResult.stdout, cmdResult.stderr].filter(Boolean).join('\n');
      return finalizeUpgradeResult(
        cmdResult,
        rawOutput,
        env,
        '官方 CLI 自更新超时',
        `${installation.kind} 自更新失败`
      );
    } catch (error) {
      if (error instanceof RuntimeModuleError) throw error;
      const rawMessage = error instanceof Error ? error.message : String(error);
      const safeErr = sanitizeOutputText(rawMessage, baseEnv, 400);
      const fallbackCmd = buildDisplayCommand(target, knownLatestVersion) ?? '';
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `无法启动更新命令（${safeErr}）${
          fallbackCmd ? `。可尝试在终端手动执行：${fallbackCmd}` : ''
        }`,
        'runtime_update_failed'
      );
    } finally {
      activeAbortControllers.delete(controller);
    }
  }

  async function maybeUpdateCodexDaemon(
    updatedInstallation: RuntimeInstallation,
    outputSummary: string
  ): Promise<string> {
    if (updatedInstallation.kind !== 'codex') return outputSummary;
    const codexHome =
      options.codexHomeDirectory?.trim() || baseEnv.CODEX_HOME?.trim() || path.join(homeDir, '.codex');
    const daemonDir = path.join(codexHome, 'packages', 'app-server-daemon');
    if (!existsSync(daemonDir)) return outputSummary;

    const env = sanitizeSubprocessEnv(baseEnv);
    const controller = new AbortController();
    activeAbortControllers.add(controller);
    try {
      const result = await runCmd({
        command: updatedInstallation.executablePath,
        args: ['app-server', 'daemon', 'update', '--from-cli', '--yes'],
        env,
        timeoutMs: daemonUpdateTimeoutMs,
        signal: controller.signal
      });
      const detail = sanitizeOutputText(
        [result.stdout, result.stderr].filter(Boolean).join('\n'),
        env,
        500
      );
      const line =
        !result.timedOut && result.exitCode === 0
          ? `[codex daemon] 已协同更新 app-server-daemon${detail ? `：${detail}` : ''}`
          : `[codex daemon] 协同更新未完成（不影响 CLI 升级）：${detail || `exit ${result.exitCode ?? 'timeout'}`}`;
      return sanitizeOutputText([outputSummary, line].filter(Boolean).join('\n'), env);
    } catch (error) {
      const msg = sanitizeOutputText(
        error instanceof Error ? error.message : String(error),
        env,
        300
      );
      return sanitizeOutputText(
        [outputSummary, `[codex daemon] 协同更新跳过：${msg}`].filter(Boolean).join('\n'),
        env
      );
    } finally {
      activeAbortControllers.delete(controller);
    }
  }

  function isPackageManagerUpgradeTarget(
    target: ResolvedTarget
  ): target is Extract<
    ResolvedTarget,
    {
      readonly kind:
        | 'npm_global'
        | 'pnpm_global'
        | 'bun_global'
        | 'homebrew'
        | 'uv_tool';
    }
  > {
    return (
      target.kind === 'npm_global' ||
      target.kind === 'pnpm_global' ||
      target.kind === 'bun_global' ||
      target.kind === 'homebrew' ||
      target.kind === 'uv_tool'
    );
  }

  async function executeQueuedUpdate(
    installation: RuntimeInstallation,
    target: ResolvedTarget,
    force: boolean
  ): Promise<RuntimeUpdateExecutionResult> {
    assertOpen();
    const runtimeId = installation.runtimeId;
    if (!force && host.isRuntimeBusy !== undefined) {
      let busy = false;
      try {
        busy = Boolean(await host.isRuntimeBusy(runtimeId));
      } catch (error) {
        if (
          error instanceof RuntimeModuleError &&
          (error.reasonCode === 'runtime_busy_active_executions' ||
            error.reasonCode === 'runtime_closed')
        ) {
          throw error;
        }
      }
      if (busy) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          '当前运行时有正在执行的对话回合，请等待回合结束或停止后再升级。',
          'runtime_busy_active_executions'
        );
      }
    }

    const existingInstallations = await host.listInstallations();
    const higherSibling = findHigherVersionedFamilySibling(installation, existingInstallations);
    if (higherSibling !== null) {
      const siblingVersion = formatInstalledVersion(higherSibling.version);
      const cachedSibling = cache.get(cacheKeyFor(higherSibling, null));
      const hasFreshSiblingCache =
        cachedSibling !== undefined && now().getTime() < cachedSibling.expiresAtMs;
      const siblingStatus = hasFreshSiblingCache ? cachedSibling.info.status : 'up_to_date';
      const siblingLatest = hasFreshSiblingCache
        ? cachedSibling.info.latestVersion
        : siblingVersion;
      const displayCommand =
        (hasFreshSiblingCache ? cachedSibling.info.displayCommand : null) ??
        buildDisplayCommand(target, siblingLatest) ??
        '';
      return {
        runtimeId,
        updatedRuntimeId: higherSibling.runtimeId,
        installation: higherSibling,
        previousVersion: installation.version,
        currentVersion: higherSibling.version,
        latestVersion: siblingLatest,
        updated: false,
        status: siblingStatus,
        strategy: target.strategy,
        strategyLabel: target.strategyLabel,
        displayCommand,
        durationMs: 0,
        outputSummary: `同一安装目录下已安装更高版本 v${siblingVersion}，已跳过对旧版本快照的重复升级。`,
        preferenceMigrated: false,
        migratedRuntimeConfigIds: []
      };
    }

    const previousVersion = installation.version;
    const startedAtMs = Date.now();
    const controller = new AbortController();
    activeAbortControllers.add(controller);
    let result: V2RuntimeUpgradeResult;
    try {
      try {
        result = await host.upgrade(runtimeId, { signal: controller.signal });
      } catch (error) {
        if (error instanceof RuntimeModuleError) throw error;
        const rawMessage = error instanceof Error ? error.message : String(error);
        const safeErr = sanitizeOutputText(rawMessage, baseEnv, 400);
        const fallbackCmd = buildDisplayCommand(target, null) ?? '';
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `无法启动更新命令（${safeErr}）${
            fallbackCmd ? `。可尝试在终端手动执行：${fallbackCmd}` : ''
          }`,
          'runtime_update_failed'
        );
      }
      if (
        result.kind === 'unsupported' &&
        result.reason !== 'managed_externally' &&
        isPackageManagerUpgradeTarget(target)
      ) {
        const cachedCheck = cache.get(cacheKeyFor(installation, null));
        const knownLatestVersion = cachedCheck?.info.latestVersion ?? null;
        if (target.kind === 'npm_global') {
          cleanupStaleNpmTempDirs(target, now().getTime());
        }
        const upgradeOutcome = await runUpgradeProcess(
          installation,
          target,
          knownLatestVersion,
          cachedCheck?.selectedRegistry
        );
        const daemonOutput = await maybeUpdateCodexDaemon(
          installation,
          upgradeOutcome.outputSummary
        );
        result = {
          runtimeId,
          kind: 'upgraded',
          previousVersion,
          ...(knownLatestVersion !== null
            ? { installedVersion: knownLatestVersion }
            : {}),
          output: daemonOutput
        };
      }
    } finally {
      activeAbortControllers.delete(controller);
    }
    try {
      await host.refreshProbe?.(runtimeId);
    } catch {
      // Probe refresh is best-effort after the upgrade attempt completes.
    }

    let updatedInstallation: RuntimeInstallation = installation;
    try {
      const allInstallations = await host.listInstallations();
      const found = allInstallations.find((item) => item.runtimeId === runtimeId);
      if (found !== undefined) updatedInstallation = found;
    } catch {
      // Keep pre-upgrade installation snapshot if listing fails post-update.
    }
    const currentVersion =
      result.installedVersion ??
      (updatedInstallation.version !== previousVersion
        ? updatedInstallation.version
        : result.kind === 'up_to_date' || result.kind === 'upgraded'
          ? updatedInstallation.version
          : previousVersion);
    updatedInstallation = { ...updatedInstallation, version: currentVersion };
    const cmpAfter = compareSemver(currentVersion, previousVersion);
    const updated =
      cmpAfter !== null
        ? cmpAfter > 0
        : stripLeadingV(currentVersion) !== stripLeadingV(previousVersion);
    const durationMs = Math.max(0, Date.now() - startedAtMs);
    const displayCommand = buildDisplayCommand(target, result.installedVersion ?? null) ?? '';
    const rawOutput =
      result.output ??
      (result.kind === 'upgraded'
        ? previousVersion || currentVersion
          ? `已升级 ${previousVersion || '未知'} → ${currentVersion || '最新'}`
          : '升级完成'
        : result.kind === 'up_to_date'
          ? '已是最新版本，无需升级'
          : result.kind === 'unsupported'
            ? result.reason
              ? `不支持自动升级：${result.reason}`
              : '不支持自动升级'
            : result.reason
              ? `升级失败：${result.reason}`
              : '升级失败');
    const outputSummary = sanitizeOutputText(rawOutput, baseEnv);

    if (result.kind === 'failed') {
      const reason = result.reason ?? 'runtime_update_failed';
      throw new RuntimeModuleError(
        'runtime_unavailable',
        sanitizeOutputText(result.reason ? `升级失败：${result.reason}` : '升级失败', baseEnv, 600),
        'runtime_update_failed'
      );
    }

    const status: RuntimeUpdateStatus =
      result.kind === 'unsupported' ? 'unsupported' : 'up_to_date';
    invalidateKindCache(installation.kind);
    const currentNorm = formatInstalledVersion(currentVersion);
    const latestVersion =
      result.kind === 'upgraded'
        ? currentNorm
        : result.kind === 'up_to_date'
          ? currentNorm
          : null;
    const freshInfo: RuntimeUpdateInfo = {
      runtimeId,
      kind: installation.kind,
      installedVersion: currentNorm,
      latestVersion,
      status,
      updateAvailable: false,
      canOneClickUpdate: result.kind !== 'unsupported',
      strategy: target.strategy,
      strategyLabel: target.strategyLabel,
      packageName: target.packageName,
      displayCommand: buildDisplayCommand(target, latestVersion),
      reason: result.kind === 'unsupported' ? (result.reason ?? null) : null,
      checkedAt: now().toISOString()
    };
    cache.set(cacheKeyFor(updatedInstallation), {
      info: freshInfo,
      expiresAtMs: now().getTime() + cacheTtlMs
    });
    return {
      runtimeId,
      updatedRuntimeId: updatedInstallation.runtimeId,
      installation: updatedInstallation,
      previousVersion,
      currentVersion,
      latestVersion,
      updated,
      status,
      strategy: target.strategy,
      strategyLabel: target.strategyLabel,
      displayCommand,
      durationMs,
      outputSummary,
      ...(result.kind === 'unsupported' ? { reason: result.reason ?? null } : {}),
      preferenceMigrated: false,
      migratedRuntimeConfigIds: []
    };
  }

  function pumpManagerQueue(lockKey: string): void {
    if (closed || runningManagerLocks.has(lockKey)) return;
    const queue = managerQueues.get(lockKey);
    if (!queue || queue.length === 0) {
      managerQueues.delete(lockKey);
      return;
    }
    const next = queue.shift()!;
    if (queue.length === 0) {
      managerQueues.delete(lockKey);
    }

    runningManagerLocks.add(lockKey);
    const runtimeId = next.installation.runtimeId;
    const existing = jobsByRuntimeId.get(runtimeId);
    const startedAtIso = now().toISOString();
    const startedAtMs = Date.now();
    if (existing && existing.jobId === next.jobId) {
      recordJobSnapshot({
        ...existing,
        status: 'running',
        startedAt: startedAtIso
      });
    }

    const runner = trackOperation(
      (async () => {
        try {
          const result = await executeQueuedUpdate(next.installation, next.target, next.force);
          const finishedAtIso = now().toISOString();
          const currentSnapshot = jobsByRuntimeId.get(runtimeId);
          const jobStatus: RuntimeUpdateJobStatus =
            result.status === 'unsupported' ? 'unsupported' : 'succeeded';
          const unsupportedReason =
            result.status === 'unsupported' ? (result.reason ?? 'update_unsupported') : null;
          recordJobSnapshot(
            {
              jobId: next.jobId,
              runtimeId,
              kind: next.installation.kind,
              status: jobStatus,
              strategy: result.strategy,
              strategyLabel: result.strategyLabel,
              lockKey: next.target.lockKey,
              previousVersion: result.previousVersion,
              targetVersion: result.latestVersion ?? currentSnapshot?.targetVersion ?? null,
              currentVersion: result.currentVersion,
              updatedRuntimeId: result.updatedRuntimeId,
              updated: result.updated,
              displayCommand: result.displayCommand || currentSnapshot?.displayCommand || null,
              outputSummary: result.outputSummary,
              errorCode: unsupportedReason,
              errorMessage: unsupportedReason,
              ...(unsupportedReason === null ? {} : { reason: unsupportedReason }),
              preferenceMigrated: result.preferenceMigrated,
              migratedRuntimeConfigIds: result.migratedRuntimeConfigIds,
              queuedAt: currentSnapshot?.queuedAt ?? startedAtIso,
              startedAt: currentSnapshot?.startedAt ?? startedAtIso,
              finishedAt: finishedAtIso,
              durationMs: result.durationMs
            },
            result.updatedRuntimeId
          );
          try {
            options.onUpdateSucceeded?.(result);
          } catch {
            // Ignore post-update notification callback errors.
          }
          next.resolve(result);
        } catch (error) {
          const finishedAtIso = now().toISOString();
          const currentSnapshot = jobsByRuntimeId.get(runtimeId);
          const errorCode =
            error instanceof RuntimeModuleError
              ? (error.reasonCode ?? 'runtime_update_failed')
              : 'runtime_update_failed';
          const rawMessage = error instanceof Error ? error.message : String(error);
          const errorMessage = sanitizeOutputText(rawMessage, baseEnv, 600);
          recordJobSnapshot({
            jobId: next.jobId,
            runtimeId,
            kind: next.installation.kind,
            status: 'failed',
            strategy: next.target.strategy,
            strategyLabel: next.target.strategyLabel,
            lockKey: next.target.lockKey,
            previousVersion: next.installation.version,
            targetVersion: currentSnapshot?.targetVersion ?? null,
            currentVersion: null,
            updatedRuntimeId: null,
            updated: false,
            displayCommand: currentSnapshot?.displayCommand ?? null,
            outputSummary: '',
            errorCode,
            errorMessage,
            preferenceMigrated: false,
            migratedRuntimeConfigIds: [],
            queuedAt: currentSnapshot?.queuedAt ?? startedAtIso,
            startedAt: currentSnapshot?.startedAt ?? startedAtIso,
            finishedAt: finishedAtIso,
            durationMs: Math.max(0, Date.now() - startedAtMs)
          });
          next.reject(error);
        } finally {
          if (activeJobsByRuntimeId.get(runtimeId)?.jobId === next.jobId) {
            activeJobsByRuntimeId.delete(runtimeId);
          }
          runningManagerLocks.delete(lockKey);
          pumpManagerQueue(lockKey);
        }
      })()
    );
    void runner;
  }

  function enqueueUpdate(
    installation: RuntimeInstallation,
    target: ResolvedTarget,
    force: boolean
  ): {
    readonly job: RuntimeUpdateJobSnapshot;
    readonly promise: Promise<RuntimeUpdateExecutionResult>;
  } {
    const runtimeId = installation.runtimeId;
    const jobId = `rtjob-${randomUUID()}`;
    const cached = cache.get(cacheKeyFor(installation, null));
    const targetVersion =
      cached?.info.status === 'update_available' ? cached.info.latestVersion : null;
    const displayCommand =
      cached?.info.displayCommand ?? buildDisplayCommand(target, targetVersion);
    const queuedAt = now().toISOString();

    let resolveJob!: (result: RuntimeUpdateExecutionResult) => void;
    let rejectJob!: (error: unknown) => void;
    const promise = new Promise<RuntimeUpdateExecutionResult>((resolve, reject) => {
      resolveJob = resolve;
      rejectJob = reject;
    });

    activeJobsByRuntimeId.set(runtimeId, { jobId, promise });

    const initialJob: RuntimeUpdateJobSnapshot = {
      jobId,
      runtimeId,
      kind: installation.kind,
      status: 'queued',
      strategy: target.strategy,
      strategyLabel: target.strategyLabel,
      lockKey: target.lockKey,
      previousVersion: installation.version,
      targetVersion,
      currentVersion: null,
      updatedRuntimeId: null,
      updated: false,
      displayCommand,
      outputSummary: '',
      errorCode: null,
      errorMessage: null,
      preferenceMigrated: false,
      migratedRuntimeConfigIds: [],
      queuedAt,
      startedAt: null,
      finishedAt: null,
      durationMs: null
    };

    const queueKey = target.lockKey ?? `manual:${runtimeId}`;
    const willStartImmediately = !runningManagerLocks.has(queueKey);
    if (!willStartImmediately) {
      recordJobSnapshot(initialJob);
    } else {
      jobsByRuntimeId.set(runtimeId, initialJob);
    }

    let queue = managerQueues.get(queueKey);
    if (queue === undefined) {
      queue = [];
      managerQueues.set(queueKey, queue);
    }
    queue.push({
      jobId,
      installation,
      target,
      force,
      resolve: resolveJob,
      reject: rejectJob
    });

    persistJobs();
    const timer = setTimeout(() => {
      pendingStartTimers.delete(timer);
      if (!closed) pumpManagerQueue(queueKey);
    }, 0);
    timer.unref?.();
    pendingStartTimers.add(timer);
    const currentJob = jobsByRuntimeId.get(runtimeId) ?? initialJob;
    return { job: currentJob, promise };
  }

  async function applyUpdate(
    runtimeId: string,
    opts?: { readonly force?: boolean }
  ): Promise<RuntimeUpdateExecutionResult> {
    assertOpen();
    const installation = await host.describeInstallation(runtimeId);
    const target = resolveUpdateTarget(installation);

    if (activeJobsByRuntimeId.has(runtimeId)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        '该运行时正在执行更新，请等待当前更新完成后重试。',
        'runtime_update_in_progress'
      );
    }

    const { promise } = enqueueUpdate(installation, target, opts?.force === true);
    return promise;
  }

  async function startBatchUpdates(
    opts?: RuntimeBatchUpdateOptions
  ): Promise<RuntimeBatchUpdateResult> {
    assertOpen();
    const force = opts?.force === true;
    let targetIds: string[];

    if (opts?.runtimeIds !== undefined) {
      targetIds = [...new Set(opts.runtimeIds)];
    } else {
      const checked = await checkAll({ refresh: false });
      targetIds = Object.values(checked.items)
        .filter((info) => info.updateAvailable && info.canOneClickUpdate)
        .map((info) => info.runtimeId);
    }

    if (targetIds.length === 0) {
      return { jobs: [] };
    }

    // Validate all requested runtimeIds exist before enqueuing any jobs.
    const installations: RuntimeInstallation[] = [];
    for (const id of targetIds) {
      installations.push(await host.describeInstallation(id));
    }

    const jobs: RuntimeUpdateJobSnapshot[] = [];
    for (const installation of installations) {
      const existingActive = activeJobsByRuntimeId.get(installation.runtimeId);
      if (existingActive !== undefined) {
        const snapshot = jobsByRuntimeId.get(installation.runtimeId);
        if (snapshot !== undefined) {
          jobs.push(snapshot);
          continue;
        }
      }

      const target = resolveUpdateTarget(installation);
      const { job, promise } = enqueueUpdate(installation, target, force);
      // Detach rejection handling so background batch failures never trigger unhandledRejection.
      void promise.catch(() => undefined);
      jobs.push(job);
    }

    return { jobs };
  }

  async function close(): Promise<void> {
    closed = true;
    for (const timer of pendingStartTimers) clearTimeout(timer);
    pendingStartTimers.clear();
    for (const controller of activeAbortControllers) {
      controller.abort();
    }
    activeAbortControllers.clear();

    // Cancel any queued jobs that have not started yet.
    const closedError = new RuntimeModuleError(
      'runtime_unavailable',
      'Runtime updater is closing.',
      'runtime_closed'
    );
    for (const [, queue] of managerQueues.entries()) {
      for (const task of queue) {
        if (activeJobsByRuntimeId.get(task.installation.runtimeId)?.jobId === task.jobId) {
          activeJobsByRuntimeId.delete(task.installation.runtimeId);
        }
        task.reject(closedError);
      }
    }
    managerQueues.clear();

    if (activeOperations.size > 0) {
      await Promise.allSettled([...activeOperations]);
    }
    cache.clear();
    inFlightChecks.clear();
  }

  return {
    checkAll: (opts) => trackOperation(checkAll(opts)),
    checkOne: (runtimeId, opts) => trackOperation(checkOne(runtimeId, opts)),
    applyUpdate: (runtimeId, opts) => trackOperation(applyUpdate(runtimeId, opts)),
    startBatchUpdates: (opts) => trackOperation(startBatchUpdates(opts)),
    getJobsSnapshot,
    close
  };
}

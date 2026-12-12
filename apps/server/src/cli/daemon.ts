import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_HOST, DEFAULT_PORT, isLoopbackHost } from '../config.js';
import { CliClientError } from './client.js';
import {
  isLoopbackHttpUrl,
  readRuntimeEndpoint,
  resolveServerEntrypoint,
  safeRemoveRuntimeEndpoint,
  type RuntimeEndpointMetadata
} from './endpoint.js';

export const DEFAULT_DAEMON_LABEL = 'com.sidera.daemon';
export const DEFAULT_DAEMON_TIMEOUT_SEC = 30;
export const DEFAULT_DAEMON_LOG_LINES = 100;
export const MAX_DAEMON_LOG_LINES = 2000;
export const MAX_DAEMON_LOG_TAIL_BYTES = 512 * 1024;

const DAEMON_LABEL_PATTERN = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const PLIST_MANAGED_MARKER = '<key>SideraManaged</key>';
const SYSTEMD_MANAGED_MARKER = '# Managed by SIDERA (sidera daemon install)';

const PROXY_URL_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy'
] as const;

const PROXY_BYPASS_ENV_KEYS = ['NO_PROXY', 'no_proxy'] as const;

const DETACHED_PASS_THROUGH_ENV_KEYS = [
  'PATH',
  'HOME',
  'TMPDIR',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'LANG',
  'LC_ALL',
  'TZ',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'SIDERA_WEB_DIST',
  'SIDERA_PROJECT_ROOT',
  'SIDERA_SHOW_PROJECT_ROOTS_IN_COMPOSER',
  'SIDERA_HERDR_CORE_PATH',
  'SIDERA_LOG_LEVEL'
] as const;

export type DaemonMode = 'auto' | 'supervisor' | 'detached';
export type DaemonLogStream = 'both' | 'stdout' | 'stderr';
export type DaemonSupervisorKind = 'launchd' | 'systemd' | 'unsupported';

export interface DaemonCommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type DaemonCommandRunner = (
  command: string,
  args: readonly string[],
  options?: { readonly timeoutMs?: number; readonly env?: NodeJS.ProcessEnv }
) => Promise<DaemonCommandResult>;

export interface DaemonRuntimeContext {
  readonly dataDir: string;
  readonly baseUrlOverride?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly uid?: number;
  readonly fetch?: typeof fetch;
  readonly commandRunner?: DaemonCommandRunner;
  readonly waitForSupervisorHealth?: boolean;
  readonly serverEntrypoint?: string;
}

export interface DaemonServiceOptions {
  readonly label?: string;
  readonly serviceDir?: string;
}

export interface DaemonInstallOptions extends DaemonServiceOptions {
  readonly host?: string;
  readonly port?: number;
  readonly start?: boolean;
  readonly timeoutSec?: number;
}

export interface DaemonStartOptions extends DaemonServiceOptions {
  readonly host?: string;
  readonly port?: number;
  readonly mode?: DaemonMode;
  readonly timeoutSec?: number;
}

export interface DaemonStopOptions extends DaemonServiceOptions {
  readonly timeoutSec?: number;
}

export interface DaemonLogsOptions {
  readonly lines?: number;
  readonly stream?: DaemonLogStream;
}

export interface DaemonStatusResult {
  readonly running: boolean;
  readonly mode: 'supervisor' | 'detached' | 'external' | 'stopped';
  readonly platform: NodeJS.Platform;
  readonly supervisor: DaemonSupervisorKind;
  readonly label: string;
  readonly serviceDir: string;
  readonly serviceFilePath: string;
  readonly installed: boolean;
  readonly loaded: boolean;
  readonly managed: boolean;
  readonly pid: number | null;
  readonly url: string | null;
  readonly host: string | null;
  readonly port: number | null;
  readonly dataDir: string;
  readonly startedAt: string | null;
  readonly version: string | null;
  readonly healthOk: boolean;
  readonly logsDir: string;
  readonly stdoutLogPath: string;
  readonly stderrLogPath: string;
}

export interface DaemonInstallResult {
  readonly installed: true;
  readonly platform: NodeJS.Platform;
  readonly supervisor: 'launchd' | 'systemd';
  readonly label: string;
  readonly serviceDir: string;
  readonly serviceFilePath: string;
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly started: boolean;
  readonly stdoutLogPath: string;
  readonly stderrLogPath: string;
}

export interface DaemonUninstallResult {
  readonly uninstalled: true;
  readonly alreadyUninstalled: boolean;
  readonly removed: boolean;
  readonly platform: NodeJS.Platform;
  readonly supervisor: 'launchd' | 'systemd';
  readonly label: string;
  readonly serviceDir: string;
  readonly serviceFilePath: string;
}

export interface DaemonStartResult {
  readonly running: true;
  readonly started: boolean;
  readonly alreadyRunning: boolean;
  readonly mode: 'supervisor' | 'detached';
  readonly pid: number | null;
  readonly url: string | null;
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly label: string;
  readonly serviceFilePath: string;
  readonly startedAt: string | null;
  readonly stdoutLogPath: string;
  readonly stderrLogPath: string;
}

export interface DaemonStopResult {
  readonly stopped: true;
  readonly alreadyStopped: boolean;
  readonly stalePidCleaned: boolean;
  readonly foreignPidIgnored: number | null;
  readonly mode: 'supervisor' | 'detached' | 'stopped';
  readonly pid: number | null;
  readonly dataDir: string;
  readonly label: string;
  readonly serviceFilePath: string;
}

export interface DaemonRestartResult {
  readonly restarted: true;
  readonly mode: 'supervisor' | 'detached';
  readonly pid: number | null;
  readonly url: string | null;
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly label: string;
  readonly serviceFilePath: string;
  readonly startedAt: string | null;
  readonly stdoutLogPath: string;
  readonly stderrLogPath: string;
}

export interface DaemonLogEntry {
  readonly stream: 'stdout' | 'stderr';
  readonly text: string;
}

export interface DaemonLogsResult {
  readonly dataDir: string;
  readonly logsDir: string;
  readonly stream: DaemonLogStream;
  readonly maxLines: number;
  readonly maxTailBytes: number;
  readonly stdoutLogPath: string;
  readonly stderrLogPath: string;
  readonly stdoutExists: boolean;
  readonly stderrExists: boolean;
  readonly stdoutLines: readonly string[];
  readonly stderrLines: readonly string[];
  readonly entries: readonly DaemonLogEntry[];
}

export function isManagedAgentCaller(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env.SIDERA_CALLER_TOKEN?.trim() ||
      env.SIDERA_EXECUTION_ID?.trim() ||
      env.SIDERA_DISPATCH_ID?.trim() ||
      env.SIDERA_SHARED_CALLER_DIR?.trim() ||
      env.SIDERA_AGENT_MANAGED === '1' ||
      env.SIDERA_AGENT_MANAGED === 'true'
  );
}

export function assertDaemonOwnerCaller(env: NodeJS.ProcessEnv = process.env): void {
  if (isManagedAgentCaller(env)) {
    throw new CliClientError(
      'daemon_owner_only',
      'Daemon lifecycle mutations (install, uninstall, start, stop, restart) are owner-only and forbidden inside managed agent sessions.',
      403
    );
  }
}

function stripIpv6Brackets(value: string): string {
  return value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
}

export function validateDaemonLabel(raw: string | undefined): string {
  const value = (raw ?? DEFAULT_DAEMON_LABEL).trim();
  if (value === '' || value.length > 128 || !DAEMON_LABEL_PATTERN.test(value)) {
    throw new CliClientError(
      'cli_usage_error',
      "Flag '--label' must match ^[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)+$ and be at most 128 characters.",
      2
    );
  }
  return value;
}

export function validateDaemonHost(raw: string | undefined): string {
  const value = stripIpv6Brackets((raw ?? DEFAULT_HOST).trim());
  if (!isLoopbackHost(value)) {
    throw new CliClientError(
      'cli_usage_error',
      `Flag '--host' must be a loopback address ('localhost', 127/8, or '::1'), received '${raw ?? ''}'.`,
      2
    );
  }
  return value;
}

export function validateDaemonPort(raw: number | string | undefined): number {
  if (raw === undefined) return DEFAULT_PORT;
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(num) || num < 0 || num > 65_535) {
    throw new CliClientError(
      'cli_usage_error',
      `Flag '--port' must be an integer between 0 and 65535, received '${String(raw)}'.`,
      2
    );
  }
  return num;
}

export function validateDaemonTimeoutSec(raw: number | string | undefined): number {
  if (raw === undefined) return DEFAULT_DAEMON_TIMEOUT_SEC;
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(num) || num <= 0 || num > 300) {
    throw new CliClientError(
      'cli_usage_error',
      `Flag '--timeout' must be a number in (0, 300] seconds, received '${String(raw)}'.`,
      2
    );
  }
  return num;
}

export function validateDaemonMode(raw: string | undefined): DaemonMode {
  const value = (raw ?? 'auto').trim();
  if (value !== 'auto' && value !== 'supervisor' && value !== 'detached') {
    throw new CliClientError(
      'cli_usage_error',
      "Flag '--mode' must be one of: auto, supervisor, detached.",
      2
    );
  }
  return value;
}

export function validateDaemonLogLines(raw: number | string | undefined): number {
  if (raw === undefined) return DEFAULT_DAEMON_LOG_LINES;
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(num) || num < 1 || num > MAX_DAEMON_LOG_LINES) {
    throw new CliClientError(
      'cli_usage_error',
      `Flag '--lines' must be an integer between 1 and ${MAX_DAEMON_LOG_LINES}.`,
      2
    );
  }
  return num;
}

export function validateDaemonLogStream(raw: string | undefined): DaemonLogStream {
  const value = (raw ?? 'both').trim();
  if (value !== 'both' && value !== 'stdout' && value !== 'stderr') {
    throw new CliClientError(
      'cli_usage_error',
      "Flag '--stream' must be one of: both, stdout, stderr.",
      2
    );
  }
  return value;
}

function defaultCommandRunner(
  command: string,
  args: readonly string[],
  options: { readonly timeoutMs?: number; readonly env?: NodeJS.ProcessEnv } = {}
): Promise<DaemonCommandResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        encoding: 'utf8',
        timeout: options.timeoutMs ?? 15_000,
        ...(options.env === undefined ? {} : { env: options.env })
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const errRecord = error as NodeJS.ErrnoException & { status?: number };
        const code =
          typeof errRecord.code === 'number'
            ? errRecord.code
            : typeof errRecord.status === 'number'
              ? errRecord.status
              : 1;
        resolve({
          code,
          stdout,
          stderr: stderr || error.message
        });
      }
    );
  });
}

function isMacOsSystemAliasSymlink(candidate: string, platform: NodeJS.Platform): boolean {
  if (platform !== 'darwin') return false;
  if (candidate !== '/var' && candidate !== '/tmp' && candidate !== '/etc') {
    return false;
  }
  try {
    return realpathSync(candidate) === `/private${candidate}`;
  } catch {
    return false;
  }
}

function assertPathAncestorsNoSymlink(
  targetPath: string,
  label: string,
  platform: NodeJS.Platform
): void {
  const resolved = path.resolve(targetPath);
  const root = path.parse(resolved).root;
  let current = resolved;
  while (current !== root) {
    try {
      const st = lstatSync(current);
      if (st.isSymbolicLink() && !isMacOsSystemAliasSymlink(current, platform)) {
        throw new CliClientError(
          'daemon_symlink_refused',
          `Refusing symlink along ${label} path: ${current}`,
          403
        );
      }
      if (current === resolved && !st.isDirectory()) {
        throw new CliClientError(
          'daemon_symlink_refused',
          `Expected non-symlink directory for ${label}: ${current}`,
          403
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw error;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function assertRegularFileOrMissingNoSymlink(filePath: string, label: string): boolean {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new CliClientError(
        'daemon_symlink_refused',
        `Refusing non-regular or symlink file for ${label}: ${filePath}`,
        403
      );
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

function ensureSafeDirectory(
  dirPath: string,
  mode: number,
  label: string,
  platform: NodeJS.Platform
): string {
  const resolved = path.resolve(dirPath);
  assertPathAncestorsNoSymlink(resolved, label, platform);
  mkdirSync(resolved, { recursive: true, mode });
  const st = lstatSync(resolved);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new CliClientError(
      'daemon_symlink_refused',
      `Expected non-symlink directory for ${label}: ${resolved}`,
      403
    );
  }
  try {
    chmodSync(resolved, mode);
  } catch {
    // Ignore permission normalization failure if filesystem disallows chmod.
  }
  return resolved;
}

function writeAtomicSecureFile(
  filePath: string,
  content: string,
  mode: number,
  label: string,
  platform: NodeJS.Platform
): void {
  const parentDir = path.dirname(filePath);
  assertPathAncestorsNoSymlink(parentDir, `${label} parent`, platform);
  assertRegularFileOrMissingNoSymlink(filePath, label);
  const tmpName = `.${path.basename(filePath)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(parentDir, tmpName);
  let fd: number | undefined;
  try {
    fd = openSync(
      tmpPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      mode
    );
    writeFileSync(fd, content, 'utf8');
    closeSync(fd);
    fd = undefined;
    chmodSync(tmpPath, mode);
    assertRegularFileOrMissingNoSymlink(filePath, label);
    renameSync(tmpPath, filePath);
    chmodSync(filePath, mode);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure.
    }
    throw error;
  }
}

function sanitizeLoopbackProxyValue(rawValue: string | undefined): string | undefined {
  const trimmed = rawValue?.trim();
  if (!trimmed || CONTROL_CHAR_PATTERN.test(trimmed)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (!isLoopbackHost(parsed.hostname)) return undefined;
  // Never persist credentials in LaunchAgent plists, systemd units, or child env.
  if (parsed.username !== '' || parsed.password !== '') return undefined;
  return trimmed;
}

export function buildDescriptorEnv(input: {
  readonly dataDir: string;
  readonly host: string;
  readonly port: number;
  readonly homeDir: string;
  readonly env: NodeJS.ProcessEnv;
}): Readonly<Record<string, string>> {
  const result: Record<string, string> = {};
  const rawPath = input.env.PATH?.trim() || '/usr/local/bin:/usr/bin:/bin';
  if (!CONTROL_CHAR_PATTERN.test(rawPath)) {
    result.PATH = rawPath;
  }
  result.HOME = input.homeDir;
  result.SIDERA_DATA_DIR = input.dataDir;
  result.SIDERA_HOST = input.host;
  result.SIDERA_PORT = String(input.port);

  for (const key of PROXY_URL_ENV_KEYS) {
    const clean = sanitizeLoopbackProxyValue(input.env[key]);
    if (clean !== undefined) {
      result[key] = clean;
    }
  }
  for (const key of PROXY_BYPASS_ENV_KEYS) {
    const val = input.env[key]?.trim();
    if (val && !CONTROL_CHAR_PATTERN.test(val) && !val.includes('@')) {
      result[key] = val;
    }
  }
  return result;
}

function buildCleanDetachedEnv(input: {
  readonly dataDir: string;
  readonly host: string;
  readonly port: number;
  readonly env: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  const clean: Record<string, string> = {};
  for (const key of DETACHED_PASS_THROUGH_ENV_KEYS) {
    const val = input.env[key];
    if (val !== undefined && val !== '') {
      clean[key] = val;
    }
  }
  for (const key of PROXY_URL_ENV_KEYS) {
    const cleanProxy = sanitizeLoopbackProxyValue(input.env[key]);
    if (cleanProxy !== undefined) {
      clean[key] = cleanProxy;
    }
  }
  for (const key of PROXY_BYPASS_ENV_KEYS) {
    const val = input.env[key]?.trim();
    if (val && !CONTROL_CHAR_PATTERN.test(val) && !val.includes('@')) {
      clean[key] = val;
    }
  }
  clean.SIDERA_DATA_DIR = input.dataDir;
  clean.SIDERA_HOST = input.host;
  clean.SIDERA_PORT = String(input.port);
  return clean;
}

function assertNoControlChars(value: string, label: string): string {
  if (CONTROL_CHAR_PATTERN.test(value)) {
    throw new CliClientError(
      'cli_usage_error',
      `Descriptor field '${label}' contains disallowed control characters.`,
      2
    );
  }
  return value;
}

export function escapeXmlText(value: string): string {
  assertNoControlChars(value, 'plist value');
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function escapeSystemdSpecifiers(value: string, label: string): string {
  assertNoControlChars(value, label);
  return value.replaceAll('%', '%%');
}

export function quoteSystemdExecArg(value: string, label = 'ExecStart arg'): string {
  const escaped = escapeSystemdSpecifiers(value, label).replaceAll('$', () => '$$');
  if (/[\s"'\\$`]/.test(escaped)) {
    return `"${escaped.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
  }
  return escaped;
}

export function quoteSystemdEnvAssignment(key: string, value: string): string {
  const escapedKey = escapeSystemdSpecifiers(key, 'env key');
  const escapedValue = escapeSystemdSpecifiers(value, `env ${key}`);
  const combined = `${escapedKey}=${escapedValue}`
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"');
  return `Environment="${combined}"`;
}

export function renderLaunchdPlist(plan: {
  readonly label: string;
  readonly programArguments: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly workingDirectory: string;
  readonly stdoutLogPath: string;
  readonly stderrLogPath: string;
}): string {
  const envLines = Object.entries(plan.env).flatMap(([key, value]) => [
    `    <key>${escapeXmlText(key)}</key>`,
    `    <string>${escapeXmlText(value)}</string>`
  ]);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXmlText(plan.label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...plan.programArguments.map((arg) => `    <string>${escapeXmlText(arg)}</string>`),
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...envLines,
    '  </dict>',
    '  <key>WorkingDirectory</key>',
    `  <string>${escapeXmlText(plan.workingDirectory)}</string>`,
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXmlText(plan.stdoutLogPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXmlText(plan.stderrLogPath)}</string>`,
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>ThrottleInterval</key>',
    '  <integer>5</integer>',
    '  <key>ExitTimeOut</key>',
    '  <integer>30</integer>',
    '  <key>ProcessType</key>',
    '  <string>Interactive</string>',
    `  ${PLIST_MANAGED_MARKER}`,
    '  <true/>',
    '</dict>',
    '</plist>',
    ''
  ].join('\n');
}

export function renderSystemdUnit(plan: {
  readonly label: string;
  readonly programArguments: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly workingDirectory: string;
  readonly stdoutLogPath: string;
  readonly stderrLogPath: string;
}): string {
  const cleanLabel = assertNoControlChars(plan.label, 'label');
  const envLines = Object.entries(plan.env).map(([key, value]) =>
    quoteSystemdEnvAssignment(key, value)
  );
  const execStart = plan.programArguments
    .map((arg, index) => quoteSystemdExecArg(arg, `ExecStart[${index}]`))
    .join(' ');
  return [
    SYSTEMD_MANAGED_MARKER,
    '[Unit]',
    `Description=SIDERA Local Daemon (${cleanLabel})`,
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${escapeSystemdSpecifiers(plan.workingDirectory, 'WorkingDirectory')}`,
    ...envLines,
    `ExecStart=${execStart}`,
    'Restart=on-failure',
    'RestartSec=3',
    'TimeoutStopSec=30',
    `StandardOutput=append:${escapeSystemdSpecifiers(plan.stdoutLogPath, 'StandardOutput')}`,
    `StandardError=append:${escapeSystemdSpecifiers(plan.stderrLogPath, 'StandardError')}`,
    '',
    '[Install]',
    'WantedBy=default.target',
    ''
  ].join('\n');
}

export function redactDaemonSecrets(
  text: string,
  knownSecrets: readonly string[] = []
): string {
  let output = text;
  const distinctSecrets = [...new Set(knownSecrets)]
    .filter((secret) => secret.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const secret of distinctSecrets) {
    output = output.replaceAll(secret, '[REDACTED]');
  }
  output = output.replace(
    /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^\s/@:]+(?::[^\s/@]*)?@)/g,
    '$1[REDACTED]@'
  );
  output = output.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[REDACTED]');
  output = output.replace(
    /\b(localCliToken|SIDERA_CALLER_TOKEN|x-sidera-cli-token|authorization|api_?key|secret|password|passwd)((?:\\?["'])?\s*[:=]\s*)(?:\\"(?:\\\\.|[^"\\])*\\"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/gi,
    '$1$2[REDACTED]'
  );
  output = output.replace(/\bsidera-v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED]');
  output = output.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]');
  output = output.replace(/\bAIza[A-Za-z0-9_-]{20,}\b/g, '[REDACTED]');
  output = output.replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED]');
  return output;
}

function getLogsPaths(dataDir: string): {
  readonly logsDir: string;
  readonly stdoutLogPath: string;
  readonly stderrLogPath: string;
  readonly pidFilePath: string;
} {
  const resolvedDataDir = path.resolve(dataDir);
  const logsDir = path.join(resolvedDataDir, 'logs');
  return {
    logsDir,
    stdoutLogPath: path.join(logsDir, 'daemon.out.log'),
    stderrLogPath: path.join(logsDir, 'daemon.err.log'),
    pidFilePath: path.join(resolvedDataDir, 'daemon.pid')
  };
}

function ensureLogsReadyForWrite(
  dataDir: string,
  platform: NodeJS.Platform
): { readonly outPath: string; readonly errPath: string; readonly logsDir: string } {
  const resolvedDataDir = ensureSafeDirectory(dataDir, 0o700, 'dataDir', platform);
  const logsDir = ensureSafeDirectory(
    path.join(resolvedDataDir, 'logs'),
    0o700,
    'daemon logs directory',
    platform
  );
  const outPath = path.join(logsDir, 'daemon.out.log');
  const errPath = path.join(logsDir, 'daemon.err.log');

  for (const [logPath, label] of [
    [outPath, 'daemon.out.log'],
    [errPath, 'daemon.err.log']
  ] as const) {
    const fd = openLogFileFd(logPath, label, platform);
    try {
      closeSync(fd);
    } catch {
      // Ignore close failure.
    }
  }
  return { outPath, errPath, logsDir };
}

function openLogFileFd(logPath: string, label: string, platform: NodeJS.Platform): number {
  assertPathAncestorsNoSymlink(path.dirname(logPath), `${label} directory`, platform);
  assertRegularFileOrMissingNoSymlink(logPath, label);
  let fd: number | undefined;
  try {
    fd = openSync(
      logPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | fsConstants.O_NOFOLLOW,
      0o600
    );
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new CliClientError(
        'daemon_symlink_refused',
        `Refusing non-regular file for ${label}: ${logPath}`,
        403
      );
    }
    fchmodSync(fd, 0o600);
    return fd;
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure.
      }
    }
    if ((error as NodeJS.ErrnoException)?.code === 'ELOOP') {
      throw new CliClientError(
        'daemon_symlink_refused',
        `Refusing symlink file for ${label}: ${logPath}`,
        403
      );
    }
    throw error;
  }
}

function readTailLinesBounded(
  filePath: string,
  maxLines: number,
  knownSecrets: readonly string[],
  label: string,
  platform: NodeJS.Platform
): { readonly exists: boolean; readonly lines: readonly string[] } {
  assertPathAncestorsNoSymlink(path.dirname(filePath), `${label} directory`, platform);
  assertRegularFileOrMissingNoSymlink(filePath, label);

  let fd: number | undefined;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new CliClientError(
        'daemon_symlink_refused',
        `Refusing non-regular file for ${label}: ${filePath}`,
        403
      );
    }
    const size = st.size;
    if (size === 0) {
      return { exists: true, lines: [] };
    }
    const bytesToRead = Math.min(size, MAX_DAEMON_LOG_TAIL_BYTES);
    const startOffset = size - bytesToRead;
    const buffer = Buffer.allocUnsafe(bytesToRead);
    let totalRead = 0;
    while (totalRead < bytesToRead) {
      const n = readSync(fd, buffer, totalRead, bytesToRead - totalRead, startOffset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    let text = buffer.subarray(0, totalRead).toString('utf8');
    if (startOffset > 0) {
      const firstNewline = text.indexOf('\n');
      if (firstNewline >= 0) {
        text = text.slice(firstNewline + 1);
      }
    }
    const splitLines = text.split(/\r?\n/);
    if (splitLines.length > 0 && splitLines[splitLines.length - 1] === '') {
      splitLines.pop();
    }
    const sliced = splitLines.slice(-maxLines);
    return {
      exists: true,
      lines: sliced.map((line) => redactDaemonSecrets(line, knownSecrets))
    };
  } catch (error) {
    const errno = (error as NodeJS.ErrnoException)?.code;
    if (errno === 'ENOENT') {
      return { exists: false, lines: [] };
    }
    if (errno === 'ELOOP') {
      throw new CliClientError(
        'daemon_symlink_refused',
        `Refusing symlink file for ${label}: ${filePath}`,
        403
      );
    }
    throw error;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure.
      }
    }
  }
}

function collectKnownSecrets(dataDir: string, env: NodeJS.ProcessEnv): readonly string[] {
  const secrets: string[] = [];
  const endpoint = readRuntimeEndpoint(dataDir);
  if (endpoint?.localCliToken) {
    secrets.push(endpoint.localCliToken);
  }
  if (env.SIDERA_CALLER_TOKEN?.trim()) {
    secrets.push(env.SIDERA_CALLER_TOKEN.trim());
  }
  return secrets;
}

function resolveDescriptorLocation(input: {
  readonly label: string;
  readonly serviceDir?: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly homeDir: string;
}): {
  readonly supervisor: DaemonSupervisorKind;
  readonly serviceDir: string;
  readonly serviceFilePath: string;
  readonly unitName: string;
} {
  const supervisor: DaemonSupervisorKind =
    input.platform === 'darwin'
      ? 'launchd'
      : input.platform === 'linux'
        ? 'systemd'
        : 'unsupported';

  let resolvedDir: string;
  if (input.serviceDir !== undefined && input.serviceDir.trim() !== '') {
    resolvedDir = path.isAbsolute(input.serviceDir.trim())
      ? path.resolve(input.serviceDir.trim())
      : path.resolve(input.cwd, input.serviceDir.trim());
  } else if (supervisor === 'launchd') {
    resolvedDir = path.join(input.homeDir, 'Library', 'LaunchAgents');
  } else if (supervisor === 'systemd') {
    const xdgConfig = input.env.XDG_CONFIG_HOME?.trim();
    resolvedDir = xdgConfig
      ? path.join(path.resolve(xdgConfig), 'systemd', 'user')
      : path.join(input.homeDir, '.config', 'systemd', 'user');
  } else {
    resolvedDir = path.join(input.homeDir, '.sidera', 'services');
  }

  const ext = supervisor === 'launchd' ? '.plist' : '.service';
  const unitName = `${input.label}${ext}`;
  return {
    supervisor,
    serviceDir: resolvedDir,
    serviceFilePath: path.join(resolvedDir, unitName),
    unitName
  };
}

function readDescriptorMetadata(
  serviceFilePath: string,
  supervisor: DaemonSupervisorKind,
  platform: NodeJS.Platform
): { readonly exists: boolean; readonly managed: boolean } {
  const parentDir = path.dirname(serviceFilePath);
  assertPathAncestorsNoSymlink(parentDir, 'service descriptor directory', platform);
  const exists = assertRegularFileOrMissingNoSymlink(serviceFilePath, 'service descriptor');
  if (!exists) {
    return { exists: false, managed: false };
  }
  const content = readFileSync(serviceFilePath, 'utf8');
  const managed =
    supervisor === 'launchd'
      ? content.includes(PLIST_MANAGED_MARKER)
      : supervisor === 'systemd'
        ? content.includes(SYSTEMD_MANAGED_MARKER)
        : false;
  return { exists: true, managed };
}

function readPidFile(pidFilePath: string, platform: NodeJS.Platform): number | undefined {
  assertPathAncestorsNoSymlink(path.dirname(pidFilePath), 'daemon.pid directory', platform);
  if (!assertRegularFileOrMissingNoSymlink(pidFilePath, 'daemon.pid')) {
    return undefined;
  }
  const raw = readFileSync(pidFilePath, 'utf8').trim();
  if (!/^\d+$/.test(raw)) return undefined;
  const pid = Number(raw);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function removePidFileIfRegular(pidFilePath: string, platform: NodeJS.Platform): boolean {
  assertPathAncestorsNoSymlink(path.dirname(pidFilePath), 'daemon.pid directory', platform);
  if (!assertRegularFileOrMissingNoSymlink(pidFilePath, 'daemon.pid')) {
    return false;
  }
  try {
    unlinkSync(pidFilePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw error;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

function matchesSideraProcessCommand(commandLine: string): boolean {
  const normalized = commandLine.trim().toLowerCase();
  if (normalized === '') return false;
  return (
    normalized.includes('sidera') ||
    normalized.includes('apps/server') ||
    normalized.includes('main.js') ||
    normalized.includes('main.ts')
  );
}

interface HealthProbeResult {
  readonly ok: boolean;
  readonly service: string | null;
  readonly version: string | null;
  readonly startedAt: string | null;
}

async function probeHealthEndpoint(
  baseUrl: string,
  fetchImpl: typeof fetch
): Promise<HealthProbeResult> {
  if (!isLoopbackHttpUrl(baseUrl)) {
    return { ok: false, service: null, version: null, startedAt: null };
  }
  const targetUrl = new URL('/api/health', baseUrl).toString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const response = await fetchImpl(targetUrl, {
      method: 'GET',
      redirect: 'error',
      headers: { accept: 'application/json' },
      signal: controller.signal
    });
    if (!response.ok) {
      return { ok: false, service: null, version: null, startedAt: null };
    }
    const payload = (await response.json()) as Record<string, unknown>;
    const service = typeof payload?.service === 'string' ? payload.service : null;
    if (service !== 'sidera') {
      return { ok: false, service, version: null, startedAt: null };
    }
    return {
      ok: true,
      service,
      version: typeof payload.version === 'string' ? payload.version : null,
      startedAt: typeof payload.startedAt === 'string' ? payload.startedAt : null
    };
  } catch {
    return { ok: false, service: null, version: null, startedAt: null };
  } finally {
    clearTimeout(timer);
  }
}

async function verifySideraProcessIdentity(input: {
  readonly pid: number;
  readonly endpoint: RuntimeEndpointMetadata | undefined;
  readonly commandRunner: DaemonCommandRunner;
  readonly fetchImpl: typeof fetch;
}): Promise<boolean> {
  if (!Number.isInteger(input.pid) || input.pid <= 1 || input.pid === process.pid) {
    return false;
  }
  if (!isProcessAlive(input.pid)) {
    return false;
  }
  const psRes = await input.commandRunner('ps', ['-p', String(input.pid), '-o', 'command=']);
  const psStdout = psRes.stdout.trim();
  if (psRes.code === 0 && psStdout !== '') {
    return matchesSideraProcessCommand(psStdout);
  }
  if (input.endpoint !== undefined && input.endpoint.pid === input.pid) {
    const health = await probeHealthEndpoint(input.endpoint.url, input.fetchImpl);
    return health.ok;
  }
  return false;
}

interface ResolvedDaemonCandidates {
  readonly verifiedPid: number | null;
  readonly pidFromFileAlive: boolean;
  readonly pidFromFileVerified: boolean;
  readonly foreignPidIgnored: number | null;
}

async function resolveVerifiedDaemonCandidates(input: {
  readonly supervisorPid?: number | null;
  readonly endpoint: RuntimeEndpointMetadata | undefined;
  readonly pidFromFile: number | undefined;
  readonly commandRunner: DaemonCommandRunner;
  readonly fetchImpl: typeof fetch;
  readonly inspectPidFromFile?: boolean;
}): Promise<ResolvedDaemonCandidates> {
  const orderedCandidates: number[] = [];
  for (const raw of [input.supervisorPid, input.endpoint?.pid, input.pidFromFile]) {
    if (
      typeof raw === 'number' &&
      Number.isInteger(raw) &&
      raw > 0 &&
      !orderedCandidates.includes(raw)
    ) {
      orderedCandidates.push(raw);
    }
  }

  const inspectionCache = new Map<number, { readonly alive: boolean; readonly verified: boolean }>();
  const inspectPid = async (
    pid: number
  ): Promise<{ readonly alive: boolean; readonly verified: boolean }> => {
    const cached = inspectionCache.get(pid);
    if (cached !== undefined) return cached;
    const alive = isProcessAlive(pid);
    const verified = alive
      ? await verifySideraProcessIdentity({
          pid,
          endpoint: input.endpoint,
          commandRunner: input.commandRunner,
          fetchImpl: input.fetchImpl
        })
      : false;
    const result = { alive, verified };
    inspectionCache.set(pid, result);
    return result;
  };

  let verifiedPid: number | null = null;
  let foreignPidIgnored: number | null = null;

  for (const pid of orderedCandidates) {
    const result = await inspectPid(pid);
    if (result.verified) {
      verifiedPid = pid;
      break;
    }
    if (result.alive && foreignPidIgnored === null) {
      foreignPidIgnored = pid;
    }
  }

  let pidFromFileAlive = false;
  let pidFromFileVerified = false;
  if (input.pidFromFile !== undefined && input.inspectPidFromFile !== false) {
    const fileResult = await inspectPid(input.pidFromFile);
    pidFromFileAlive = fileResult.alive;
    pidFromFileVerified = fileResult.verified;
    if (fileResult.alive && !fileResult.verified && foreignPidIgnored === null) {
      foreignPidIgnored = input.pidFromFile;
    }
  }

  return {
    verifiedPid,
    pidFromFileAlive,
    pidFromFileVerified,
    foreignPidIgnored
  };
}

async function querySupervisorState(input: {
  readonly supervisor: DaemonSupervisorKind;
  readonly label: string;
  readonly unitName: string;
  readonly uid: number;
  readonly installed: boolean;
  readonly commandRunner: DaemonCommandRunner;
}): Promise<{ readonly loaded: boolean; readonly active: boolean; readonly pid: number | null }> {
  if (!input.installed || input.supervisor === 'unsupported') {
    return { loaded: false, active: false, pid: null };
  }
  if (input.supervisor === 'launchd') {
    const res = await input.commandRunner('launchctl', [
      'print',
      `gui/${input.uid}/${input.label}`
    ]);
    if (res.code !== 0) {
      return { loaded: false, active: false, pid: null };
    }
    const pidMatch = /\bpid\s*=\s*(\d+)/.exec(res.stdout);
    const pid = pidMatch ? Number(pidMatch[1]) : null;
    const validPid = pid !== null && Number.isInteger(pid) && pid > 1 ? pid : null;
    return {
      loaded: true,
      active: validPid !== null,
      pid: validPid
    };
  }
  const activeRes = await input.commandRunner('systemctl', [
    '--user',
    'is-active',
    input.unitName
  ]);
  const state = activeRes.stdout.trim();
  const loaded = activeRes.code === 0 && (state === 'active' || state === 'activating');
  const active = activeRes.code === 0 && state === 'active';
  if (!loaded) {
    return { loaded: false, active: false, pid: null };
  }
  const pidRes = await input.commandRunner('systemctl', [
    '--user',
    'show',
    input.unitName,
    '--property=MainPID',
    '--value'
  ]);
  const pidVal = Number(pidRes.stdout.trim());
  return {
    loaded: true,
    active,
    pid: Number.isInteger(pidVal) && pidVal > 1 ? pidVal : null
  };
}

function getDaemonUid(ctx: DaemonRuntimeContext): number {
  if (ctx.uid !== undefined) return ctx.uid;
  return typeof process.getuid === 'function' ? process.getuid() : 0;
}

function shouldWaitForSupervisorHealth(ctx: DaemonRuntimeContext): boolean {
  return ctx.waitForSupervisorHealth ?? ctx.commandRunner === undefined;
}

function requireSupportedSupervisor(
  supervisor: DaemonSupervisorKind,
  platform: NodeJS.Platform
): asserts supervisor is 'launchd' | 'systemd' {
  if (supervisor === 'unsupported') {
    throw new CliClientError(
      'daemon_supervisor_unsupported',
      `System supervisor management is unsupported on platform '${platform}'. Use '--mode detached'.`
    );
  }
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function isLaunchdNotLoadedFailure(res: DaemonCommandResult): boolean {
  const combined = `${res.stdout}\n${res.stderr}`.toLowerCase();
  return (
    res.code === 3 ||
    res.code === 36 ||
    res.code === 113 ||
    combined.includes('could not find service') ||
    combined.includes('no such process') ||
    combined.includes('service could not be found')
  );
}

async function runLaunchdStop(
  uid: number,
  label: string,
  commandRunner: DaemonCommandRunner
): Promise<void> {
  const target = `gui/${uid}/${label}`;
  const res = await commandRunner('launchctl', ['bootout', target]);
  if (res.code !== 0 && !isLaunchdNotLoadedFailure(res)) {
    throw new CliClientError(
      'daemon_stop_failed',
      `launchctl bootout failed (${res.code}): ${res.stderr.trim() || res.stdout.trim() || target}`
    );
  }
}

type LaunchdActionMode = 'reload' | 'start' | 'restart';

async function runLaunchdAction(input: {
  readonly mode: LaunchdActionMode;
  readonly uid: number;
  readonly label: string;
  readonly plistPath: string;
  readonly commandRunner: DaemonCommandRunner;
  readonly precheckedLoaded?: boolean;
}): Promise<{ readonly wasLoaded: boolean }> {
  const domainTarget = `gui/${input.uid}`;
  const serviceTarget = `${domainTarget}/${input.label}`;
  const loaded =
    input.precheckedLoaded ??
    (await input.commandRunner('launchctl', ['print', serviceTarget])).code === 0;

  const bootstrapService = async (): Promise<void> => {
    const bootstrap = await input.commandRunner('launchctl', [
      'bootstrap',
      domainTarget,
      input.plistPath
    ]);
    if (bootstrap.code !== 0) {
      throw new CliClientError(
        'daemon_start_failed',
        `launchctl bootstrap failed (${bootstrap.code}): ${bootstrap.stderr.trim() || bootstrap.stdout.trim() || serviceTarget}`
      );
    }
  };

  const kickstartService = async (killExisting: boolean): Promise<void> => {
    const args = killExisting ? ['kickstart', '-k', serviceTarget] : ['kickstart', serviceTarget];
    const kick = await input.commandRunner('launchctl', args);
    if (kick.code !== 0) {
      throw new CliClientError(
        'daemon_start_failed',
        `launchctl ${args.join(' ')} failed (${kick.code}): ${kick.stderr.trim() || kick.stdout.trim() || serviceTarget}`
      );
    }
  };

  if (input.mode === 'reload') {
    if (loaded) {
      await runLaunchdStop(input.uid, input.label, input.commandRunner);
    }
    await input.commandRunner('launchctl', ['enable', serviceTarget]);
    await bootstrapService();
    await kickstartService(true);
    return { wasLoaded: loaded };
  }

  if (input.mode === 'start') {
    await input.commandRunner('launchctl', ['enable', serviceTarget]);
    if (!loaded) {
      await bootstrapService();
    }
    await kickstartService(false);
    return { wasLoaded: loaded };
  }

  // mode === 'restart'
  await input.commandRunner('launchctl', ['enable', serviceTarget]);
  if (loaded) {
    const kick = await input.commandRunner('launchctl', ['kickstart', '-k', serviceTarget]);
    if (kick.code === 0) {
      return { wasLoaded: true };
    }
    await runLaunchdStop(input.uid, input.label, input.commandRunner);
  }
  await bootstrapService();
  await kickstartService(false);
  return { wasLoaded: loaded };
}

function isExcludedEndpoint(
  endpoint: RuntimeEndpointMetadata,
  excluded: { readonly pid: number; readonly startedAt?: string } | undefined
): boolean {
  if (excluded === undefined) return false;
  if (endpoint.pid !== excluded.pid) return false;
  if (excluded.startedAt !== undefined && endpoint.startedAt !== excluded.startedAt) {
    return false;
  }
  return true;
}

async function waitForHealthUrl(input: {
  readonly dataDir: string;
  readonly expectedPid?: number;
  readonly excludeEndpoint?: { readonly pid: number; readonly startedAt?: string };
  readonly timeoutMs: number;
  readonly fetchImpl: typeof fetch;
}): Promise<{
  readonly endpoint: RuntimeEndpointMetadata | undefined;
  readonly health: HealthProbeResult;
}> {
  const deadline = Date.now() + input.timeoutMs;
  for (;;) {
    const endpoint = readRuntimeEndpoint(input.dataDir);
    if (
      endpoint !== undefined &&
      (input.expectedPid === undefined || endpoint.pid === input.expectedPid) &&
      !isExcludedEndpoint(endpoint, input.excludeEndpoint)
    ) {
      const health = await probeHealthEndpoint(endpoint.url, input.fetchImpl);
      if (health.ok) {
        return { endpoint, health };
      }
    }
    if (Date.now() >= deadline) {
      return {
        endpoint,
        health: { ok: false, service: null, version: null, startedAt: null }
      };
    }
    await sleepMs(50);
  }
}

export async function getDaemonStatus(
  ctx: DaemonRuntimeContext,
  options: DaemonServiceOptions = {}
): Promise<DaemonStatusResult> {
  const cwd = ctx.cwd ?? process.cwd();
  const env = ctx.env ?? process.env;
  const platform = ctx.platform ?? process.platform;
  const homeDir = ctx.homeDir ?? os.homedir();
  const fetchImpl = ctx.fetch ?? fetch;
  const commandRunner = ctx.commandRunner ?? defaultCommandRunner;
  const dataDir = path.resolve(ctx.dataDir);
  const label = validateDaemonLabel(options.label);
  const { logsDir, stdoutLogPath, stderrLogPath, pidFilePath } = getLogsPaths(dataDir);
  const descriptor = resolveDescriptorLocation({
    label,
    ...(options.serviceDir === undefined ? {} : { serviceDir: options.serviceDir }),
    cwd,
    env,
    platform,
    homeDir
  });
  const descriptorMeta = readDescriptorMetadata(
    descriptor.serviceFilePath,
    descriptor.supervisor,
    platform
  );
  const supervisorState = await querySupervisorState({
    supervisor: descriptor.supervisor,
    label,
    unitName: descriptor.unitName,
    uid: getDaemonUid(ctx),
    installed: descriptorMeta.exists,
    commandRunner
  });

  const endpoint = readRuntimeEndpoint(dataDir);
  const pidFromFile = readPidFile(pidFilePath, platform);
  const candidates = await resolveVerifiedDaemonCandidates({
    supervisorPid: supervisorState.pid,
    endpoint,
    pidFromFile,
    commandRunner,
    fetchImpl,
    inspectPidFromFile: false
  });
  const verifiedPid = candidates.verifiedPid;

  const probeBaseUrl =
    ctx.baseUrlOverride ?? (endpoint !== undefined ? endpoint.url : undefined);
  const health =
    probeBaseUrl !== undefined
      ? await probeHealthEndpoint(probeBaseUrl, fetchImpl)
      : { ok: false, service: null, version: null, startedAt: null };

  const running =
    health.ok ||
    verifiedPid !== null ||
    supervisorState.loaded;
  const mode: DaemonStatusResult['mode'] = !running
    ? 'stopped'
    : supervisorState.loaded
      ? 'supervisor'
      : pidFromFile !== undefined || endpoint !== undefined
        ? 'detached'
        : 'external';

  return {
    running,
    mode,
    platform,
    supervisor: descriptor.supervisor,
    label,
    serviceDir: descriptor.serviceDir,
    serviceFilePath: descriptor.serviceFilePath,
    installed: descriptorMeta.exists,
    loaded: supervisorState.loaded,
    managed: descriptorMeta.managed,
    pid: verifiedPid,
    url: endpoint?.url ?? (health.ok && probeBaseUrl ? probeBaseUrl : null),
    host: endpoint?.host ?? null,
    port: endpoint?.port ?? null,
    dataDir,
    startedAt: endpoint?.startedAt ?? health.startedAt,
    version: endpoint?.version ?? health.version,
    healthOk: health.ok,
    logsDir,
    stdoutLogPath,
    stderrLogPath
  };
}

export async function installDaemon(
  ctx: DaemonRuntimeContext,
  options: DaemonInstallOptions = {}
): Promise<DaemonInstallResult> {
  const env = ctx.env ?? process.env;
  assertDaemonOwnerCaller(env);

  const cwd = ctx.cwd ?? process.cwd();
  const platform = ctx.platform ?? process.platform;
  const homeDir = ctx.homeDir ?? os.homedir();
  const fetchImpl = ctx.fetch ?? fetch;
  const commandRunner = ctx.commandRunner ?? defaultCommandRunner;
  const label = validateDaemonLabel(options.label);
  const host = validateDaemonHost(options.host);
  const port = validateDaemonPort(options.port);
  const timeoutSec = validateDaemonTimeoutSec(options.timeoutSec);
  const startNow = options.start !== false;
  const dataDir = path.resolve(ctx.dataDir);
  const descriptor = resolveDescriptorLocation({
    label,
    ...(options.serviceDir === undefined ? {} : { serviceDir: options.serviceDir }),
    cwd,
    env,
    platform,
    homeDir
  });
  requireSupportedSupervisor(descriptor.supervisor, platform);

  // Verify descriptor path & parent directory before creating data/log directories.
  ensureSafeDirectory(descriptor.serviceDir, 0o755, 'service descriptor directory', platform);
  assertRegularFileOrMissingNoSymlink(descriptor.serviceFilePath, 'service descriptor');

  const { outPath: stdoutLogPath, errPath: stderrLogPath } = ensureLogsReadyForWrite(
    dataDir,
    platform
  );

  const previousEndpoint = startNow ? readRuntimeEndpoint(dataDir) : undefined;
  let wasActiveBeforeInstall = false;
  if (descriptor.supervisor === 'systemd' && startNow) {
    const activeRes = await commandRunner('systemctl', [
      '--user',
      'is-active',
      descriptor.unitName
    ]);
    const activeState = activeRes.stdout.trim();
    wasActiveBeforeInstall =
      activeRes.code === 0 && (activeState === 'active' || activeState === 'activating');
  }

  const serverEntrypoint = ctx.serverEntrypoint ?? resolveServerEntrypoint();
  const programArguments = [
    process.execPath,
    serverEntrypoint,
    'serve',
    '--host',
    host,
    '--port',
    String(port),
    '--data-dir',
    dataDir
  ];
  const descriptorEnv = buildDescriptorEnv({ dataDir, host, port, homeDir, env });
  const content =
    descriptor.supervisor === 'launchd'
      ? renderLaunchdPlist({
          label,
          programArguments,
          env: descriptorEnv,
          workingDirectory: homeDir,
          stdoutLogPath,
          stderrLogPath
        })
      : renderSystemdUnit({
          label,
          programArguments,
          env: descriptorEnv,
          workingDirectory: homeDir,
          stdoutLogPath,
          stderrLogPath
        });

  writeAtomicSecureFile(
    descriptor.serviceFilePath,
    content,
    0o644,
    'service descriptor',
    platform
  );

  const uid = getDaemonUid(ctx);
  let reloadedExisting = false;
  if (descriptor.supervisor === 'launchd') {
    if (startNow) {
      const result = await runLaunchdAction({
        mode: 'reload',
        uid,
        label,
        plistPath: descriptor.serviceFilePath,
        commandRunner
      });
      reloadedExisting = result.wasLoaded;
    } else {
      await commandRunner('launchctl', ['enable', `gui/${uid}/${label}`]);
    }
  } else {
    const reload = await commandRunner('systemctl', ['--user', 'daemon-reload']);
    if (reload.code !== 0) {
      throw new CliClientError(
        'daemon_install_failed',
        `systemctl --user daemon-reload failed (${reload.code}): ${reload.stderr.trim() || reload.stdout.trim()}`
      );
    }
    const enableRes = await commandRunner('systemctl', ['--user', 'enable', descriptor.unitName]);
    if (enableRes.code !== 0) {
      throw new CliClientError(
        'daemon_install_failed',
        `systemctl --user enable ${descriptor.unitName} failed (${enableRes.code}): ${enableRes.stderr.trim() || enableRes.stdout.trim()}`
      );
    }
    if (startNow) {
      reloadedExisting = wasActiveBeforeInstall;
      const startVerb = wasActiveBeforeInstall ? 'restart' : 'start';
      const actionRes = await commandRunner('systemctl', [
        '--user',
        startVerb,
        descriptor.unitName
      ]);
      if (actionRes.code !== 0) {
        throw new CliClientError(
          'daemon_install_failed',
          `systemctl --user ${startVerb} ${descriptor.unitName} failed (${actionRes.code}): ${actionRes.stderr.trim() || actionRes.stdout.trim()}`
        );
      }
    }
  }

  // Wait for /api/health against real OS supervisors (or when explicitly enabled in tests).
  if (startNow && shouldWaitForSupervisorHealth(ctx)) {
    const waited = await waitForHealthUrl({
      dataDir,
      ...(reloadedExisting && previousEndpoint !== undefined
        ? {
            excludeEndpoint: {
              pid: previousEndpoint.pid,
              startedAt: previousEndpoint.startedAt
            }
          }
        : {}),
      timeoutMs: timeoutSec * 1000,
      fetchImpl
    });
    if (!waited.health.ok) {
      const secrets = collectKnownSecrets(dataDir, env);
      const errTail = readTailLinesBounded(stderrLogPath, 20, secrets, 'daemon.err.log', platform)
        .lines.join('\n');
      throw new CliClientError(
        'daemon_start_failed',
        `Installed service '${label}' did not become healthy within ${timeoutSec}s.${errTail ? `\n${errTail}` : ''}`
      );
    }
  }

  return {
    installed: true,
    platform,
    supervisor: descriptor.supervisor,
    label,
    serviceDir: descriptor.serviceDir,
    serviceFilePath: descriptor.serviceFilePath,
    host,
    port,
    dataDir,
    started: startNow,
    stdoutLogPath,
    stderrLogPath
  };
}

export async function uninstallDaemon(
  ctx: DaemonRuntimeContext,
  options: DaemonServiceOptions = {}
): Promise<DaemonUninstallResult> {
  const env = ctx.env ?? process.env;
  assertDaemonOwnerCaller(env);

  const cwd = ctx.cwd ?? process.cwd();
  const platform = ctx.platform ?? process.platform;
  const homeDir = ctx.homeDir ?? os.homedir();
  const commandRunner = ctx.commandRunner ?? defaultCommandRunner;
  const label = validateDaemonLabel(options.label);
  const descriptor = resolveDescriptorLocation({
    label,
    ...(options.serviceDir === undefined ? {} : { serviceDir: options.serviceDir }),
    cwd,
    env,
    platform,
    homeDir
  });
  requireSupportedSupervisor(descriptor.supervisor, platform);

  const parentDir = path.dirname(descriptor.serviceFilePath);
  assertPathAncestorsNoSymlink(parentDir, 'service descriptor directory', platform);
  const exists = assertRegularFileOrMissingNoSymlink(
    descriptor.serviceFilePath,
    'service descriptor'
  );
  if (!exists) {
    return {
      uninstalled: true,
      alreadyUninstalled: true,
      removed: false,
      platform,
      supervisor: descriptor.supervisor,
      label,
      serviceDir: descriptor.serviceDir,
      serviceFilePath: descriptor.serviceFilePath
    };
  }

  const uid = getDaemonUid(ctx);
  if (descriptor.supervisor === 'launchd') {
    await runLaunchdStop(uid, label, commandRunner);
    try {
      unlinkSync(descriptor.serviceFilePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw error;
      }
    }
  } else {
    const disableRes = await commandRunner('systemctl', [
      '--user',
      'disable',
      '--now',
      descriptor.unitName
    ]);
    if (
      disableRes.code !== 0 &&
      !/not loaded|not found|does not exist/i.test(`${disableRes.stdout}\n${disableRes.stderr}`)
    ) {
      throw new CliClientError(
        'daemon_uninstall_failed',
        `systemctl --user disable --now failed (${disableRes.code}): ${disableRes.stderr.trim() || disableRes.stdout.trim()}`
      );
    }
    try {
      unlinkSync(descriptor.serviceFilePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw error;
      }
    }
    await commandRunner('systemctl', ['--user', 'daemon-reload']);
  }

  return {
    uninstalled: true,
    alreadyUninstalled: false,
    removed: true,
    platform,
    supervisor: descriptor.supervisor,
    label,
    serviceDir: descriptor.serviceDir,
    serviceFilePath: descriptor.serviceFilePath
  };
}

export async function startDaemon(
  ctx: DaemonRuntimeContext,
  options: DaemonStartOptions = {}
): Promise<DaemonStartResult> {
  const env = ctx.env ?? process.env;
  assertDaemonOwnerCaller(env);

  const cwd = ctx.cwd ?? process.cwd();
  const platform = ctx.platform ?? process.platform;
  const homeDir = ctx.homeDir ?? os.homedir();
  const fetchImpl = ctx.fetch ?? fetch;
  const commandRunner = ctx.commandRunner ?? defaultCommandRunner;
  const label = validateDaemonLabel(options.label);
  const host = validateDaemonHost(options.host);
  const port = validateDaemonPort(options.port);
  const requestedMode = validateDaemonMode(options.mode);
  const timeoutSec = validateDaemonTimeoutSec(options.timeoutSec);
  const dataDir = path.resolve(ctx.dataDir);
  const { logsDir, stdoutLogPath, stderrLogPath, pidFilePath } = getLogsPaths(dataDir);

  const descriptor = resolveDescriptorLocation({
    label,
    ...(options.serviceDir === undefined ? {} : { serviceDir: options.serviceDir }),
    cwd,
    env,
    platform,
    homeDir
  });
  const descriptorMeta = readDescriptorMetadata(
    descriptor.serviceFilePath,
    descriptor.supervisor,
    platform
  );

  const effectiveMode: 'supervisor' | 'detached' =
    requestedMode === 'supervisor'
      ? 'supervisor'
      : requestedMode === 'detached'
        ? 'detached'
        : descriptor.supervisor !== 'unsupported' && descriptorMeta.exists
          ? 'supervisor'
          : 'detached';

  if (effectiveMode === 'supervisor') {
    requireSupportedSupervisor(descriptor.supervisor, platform);
    if (!descriptorMeta.exists) {
      throw new CliClientError(
        'daemon_not_installed',
        `Service descriptor not found at '${descriptor.serviceFilePath}'. Run 'sidera daemon install' first or pass '--mode detached'.`
      );
    }
    const uid = getDaemonUid(ctx);
    const supervisorState = await querySupervisorState({
      supervisor: descriptor.supervisor,
      label,
      unitName: descriptor.unitName,
      uid,
      installed: true,
      commandRunner
    });
    const existingEndpoint = readRuntimeEndpoint(dataDir);

    if (descriptor.supervisor === 'launchd') {
      if (supervisorState.loaded && supervisorState.pid !== null) {
        const verified = await verifySideraProcessIdentity({
          pid: supervisorState.pid,
          endpoint: existingEndpoint,
          commandRunner,
          fetchImpl
        });
        if (verified) {
          const matchingEndpoint =
            existingEndpoint !== undefined &&
            (existingEndpoint.pid === supervisorState.pid ||
              (await probeHealthEndpoint(existingEndpoint.url, fetchImpl)).ok)
              ? existingEndpoint
              : undefined;
          return {
            running: true,
            started: false,
            alreadyRunning: true,
            mode: 'supervisor',
            pid: supervisorState.pid,
            url: matchingEndpoint?.url ?? null,
            host: matchingEndpoint?.host ?? host,
            port: matchingEndpoint?.port ?? port,
            dataDir,
            label,
            serviceFilePath: descriptor.serviceFilePath,
            startedAt: matchingEndpoint?.startedAt ?? null,
            stdoutLogPath,
            stderrLogPath
          };
        }
      }
      await runLaunchdAction({
        mode: 'start',
        uid,
        label,
        plistPath: descriptor.serviceFilePath,
        commandRunner,
        precheckedLoaded: supervisorState.loaded
      });
    } else {
      if (supervisorState.active && existingEndpoint !== undefined) {
        const health = await probeHealthEndpoint(existingEndpoint.url, fetchImpl);
        if (health.ok) {
          const candidates = await resolveVerifiedDaemonCandidates({
            supervisorPid: supervisorState.pid,
            endpoint: existingEndpoint,
            pidFromFile: undefined,
            commandRunner,
            fetchImpl,
            inspectPidFromFile: false
          });
          return {
            running: true,
            started: false,
            alreadyRunning: true,
            mode: 'supervisor',
            pid: candidates.verifiedPid ?? supervisorState.pid ?? existingEndpoint.pid,
            url: existingEndpoint.url,
            host: existingEndpoint.host,
            port: existingEndpoint.port,
            dataDir,
            label,
            serviceFilePath: descriptor.serviceFilePath,
            startedAt: existingEndpoint.startedAt,
            stdoutLogPath,
            stderrLogPath
          };
        }
      }
      const startRes = await commandRunner('systemctl', ['--user', 'start', descriptor.unitName]);
      if (startRes.code !== 0) {
        throw new CliClientError(
          'daemon_start_failed',
          `systemctl --user start failed (${startRes.code}): ${startRes.stderr.trim() || startRes.stdout.trim()}`
        );
      }
    }

    let endpoint = readRuntimeEndpoint(dataDir);
    let pid = endpoint?.pid ?? null;
    if (shouldWaitForSupervisorHealth(ctx)) {
      const waited = await waitForHealthUrl({
        dataDir,
        timeoutMs: timeoutSec * 1000,
        fetchImpl
      });
      if (!waited.health.ok) {
        throw new CliClientError(
          'daemon_start_failed',
          `Supervisor daemon '${label}' did not become healthy within ${timeoutSec}s.`
        );
      }
      endpoint = waited.endpoint;
      pid = endpoint?.pid ?? null;
    }

    return {
      running: true,
      started: true,
      alreadyRunning: false,
      mode: 'supervisor',
      pid,
      url: endpoint?.url ?? null,
      host: endpoint?.host ?? host,
      port: endpoint?.port ?? port,
      dataDir,
      label,
      serviceFilePath: descriptor.serviceFilePath,
      startedAt: endpoint?.startedAt ?? null,
      stdoutLogPath,
      stderrLogPath
    };
  }

  // Detached mode: verify existing daemon before spawning to avoid double-launch.
  const existingEndpoint = readRuntimeEndpoint(dataDir);
  const pidFromFile = readPidFile(pidFilePath, platform);
  const existingCandidates = await resolveVerifiedDaemonCandidates({
    endpoint: existingEndpoint,
    pidFromFile,
    commandRunner,
    fetchImpl
  });
  if (pidFromFile !== undefined && !existingCandidates.pidFromFileVerified) {
    removePidFileIfRegular(pidFilePath, platform);
  }
  if (existingCandidates.verifiedPid !== null && existingEndpoint !== undefined) {
    const health = await probeHealthEndpoint(existingEndpoint.url, fetchImpl);
    if (health.ok) {
      return {
        running: true,
        started: false,
        alreadyRunning: true,
        mode: 'detached',
        pid: existingCandidates.verifiedPid,
        url: existingEndpoint.url,
        host: existingEndpoint.host,
        port: existingEndpoint.port,
        dataDir,
        label,
        serviceFilePath: descriptor.serviceFilePath,
        startedAt: existingEndpoint.startedAt,
        stdoutLogPath,
        stderrLogPath
      };
    }
  }

  const resolvedDataDir = ensureSafeDirectory(dataDir, 0o700, 'dataDir', platform);
  ensureSafeDirectory(logsDir, 0o700, 'daemon logs directory', platform);
  const cleanOutPath = path.join(resolvedDataDir, 'logs', 'daemon.out.log');
  const cleanErrPath = path.join(resolvedDataDir, 'logs', 'daemon.err.log');
  const cleanPidPath = path.join(resolvedDataDir, 'daemon.pid');

  const serverEntrypoint = ctx.serverEntrypoint ?? resolveServerEntrypoint();
  if (!assertRegularFileOrMissingNoSymlink(serverEntrypoint, 'server entrypoint')) {
    throw new CliClientError(
      'daemon_start_failed',
      `SIDERA server entrypoint not found at '${serverEntrypoint}'. Run 'npm run build' first.`
    );
  }

  const childArgs = [
    serverEntrypoint,
    'serve',
    '--host',
    host,
    '--port',
    String(port),
    '--data-dir',
    resolvedDataDir
  ];
  const cleanEnv = buildCleanDetachedEnv({
    dataDir: resolvedDataDir,
    host,
    port,
    env
  });

  const childState: {
    exited: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | null;
    spawnError: Error | null;
  } = {
    exited: null,
    spawnError: null
  };
  let childPid: number | undefined;

  const outFd = openLogFileFd(cleanOutPath, 'daemon.out.log', platform);
  let errFd: number | undefined;
  try {
    errFd = openLogFileFd(cleanErrPath, 'daemon.err.log', platform);
    const child = spawn(process.execPath, childArgs, {
      detached: true,
      stdio: ['ignore', outFd, errFd],
      env: cleanEnv,
      cwd: resolvedDataDir
    });
    child.once('error', (error) => {
      childState.spawnError = error;
    });
    child.once('exit', (code, signal) => {
      childState.exited = { code, signal };
    });
    child.unref();
    childPid = child.pid;
  } finally {
    try {
      closeSync(outFd);
    } catch {
      // Ignore close failure.
    }
    if (errFd !== undefined) {
      try {
        closeSync(errFd);
      } catch {
        // Ignore close failure.
      }
    }
  }

  if (childPid === undefined || !Number.isInteger(childPid) || childPid <= 1) {
    throw new CliClientError(
      'daemon_start_failed',
      `Failed to obtain valid PID for detached SIDERA daemon${childState.spawnError ? `: ${childState.spawnError.message}` : '.'}`
    );
  }

  writeAtomicSecureFile(cleanPidPath, `${childPid}\n`, 0o600, 'daemon.pid', platform);

  const deadline = Date.now() + timeoutSec * 1000;
  for (;;) {
    if (childState.spawnError !== null) {
      if (readPidFile(cleanPidPath, platform) === childPid) {
        removePidFileIfRegular(cleanPidPath, platform);
      }
      throw new CliClientError(
        'daemon_start_failed',
        `Failed to launch SIDERA daemon: ${childState.spawnError.message}`
      );
    }
    if (childState.exited !== null) {
      if (readPidFile(cleanPidPath, platform) === childPid) {
        removePidFileIfRegular(cleanPidPath, platform);
      }
      const secrets = collectKnownSecrets(resolvedDataDir, env);
      const errTail = readTailLinesBounded(
        cleanErrPath,
        20,
        secrets,
        'daemon.err.log',
        platform
      ).lines.join('\n');
      throw new CliClientError(
        'daemon_start_failed',
        `SIDERA daemon exited prematurely (code=${childState.exited.code ?? 'null'}, signal=${childState.exited.signal ?? 'none'})${errTail ? `:\n${errTail}` : '.'}`
      );
    }

    const endpoint = readRuntimeEndpoint(resolvedDataDir);
    if (endpoint !== undefined && endpoint.pid === childPid) {
      const health = await probeHealthEndpoint(endpoint.url, fetchImpl);
      if (health.ok) {
        return {
          running: true,
          started: true,
          alreadyRunning: false,
          mode: 'detached',
          pid: childPid,
          url: endpoint.url,
          host: endpoint.host,
          port: endpoint.port,
          dataDir: resolvedDataDir,
          label,
          serviceFilePath: descriptor.serviceFilePath,
          startedAt: endpoint.startedAt,
          stdoutLogPath: cleanOutPath,
          stderrLogPath: cleanErrPath
        };
      }
    }

    if (Date.now() >= deadline) {
      if (
        await verifySideraProcessIdentity({
          pid: childPid,
          endpoint,
          commandRunner,
          fetchImpl
        })
      ) {
        try {
          process.kill(childPid, 'SIGTERM');
        } catch {
          // Ignore best-effort cleanup on startup timeout.
        }
      }
      if (readPidFile(cleanPidPath, platform) === childPid) {
        removePidFileIfRegular(cleanPidPath, platform);
      }
      const secrets = collectKnownSecrets(resolvedDataDir, env);
      const errTail = readTailLinesBounded(
        cleanErrPath,
        20,
        secrets,
        'daemon.err.log',
        platform
      ).lines.join('\n');
      throw new CliClientError(
        'daemon_start_failed',
        `Timed out after ${timeoutSec}s waiting for detached SIDERA daemon health readiness${errTail ? `:\n${errTail}` : '.'}`
      );
    }

    await sleepMs(50);
  }
}

export async function stopDaemon(
  ctx: DaemonRuntimeContext,
  options: DaemonStopOptions = {}
): Promise<DaemonStopResult> {
  const env = ctx.env ?? process.env;
  assertDaemonOwnerCaller(env);

  const cwd = ctx.cwd ?? process.cwd();
  const platform = ctx.platform ?? process.platform;
  const homeDir = ctx.homeDir ?? os.homedir();
  const fetchImpl = ctx.fetch ?? fetch;
  const commandRunner = ctx.commandRunner ?? defaultCommandRunner;
  const label = validateDaemonLabel(options.label);
  const timeoutSec = validateDaemonTimeoutSec(options.timeoutSec);
  const dataDir = path.resolve(ctx.dataDir);
  const { pidFilePath } = getLogsPaths(dataDir);

  const descriptor = resolveDescriptorLocation({
    label,
    ...(options.serviceDir === undefined ? {} : { serviceDir: options.serviceDir }),
    cwd,
    env,
    platform,
    homeDir
  });
  const descriptorMeta = readDescriptorMetadata(
    descriptor.serviceFilePath,
    descriptor.supervisor,
    platform
  );
  const supervisorState = await querySupervisorState({
    supervisor: descriptor.supervisor,
    label,
    unitName: descriptor.unitName,
    uid: getDaemonUid(ctx),
    installed: descriptorMeta.exists,
    commandRunner
  });

  if (supervisorState.loaded) {
    requireSupportedSupervisor(descriptor.supervisor, platform);
    const uid = getDaemonUid(ctx);
    if (descriptor.supervisor === 'launchd') {
      await runLaunchdStop(uid, label, commandRunner);
    } else {
      const stopRes = await commandRunner('systemctl', ['--user', 'stop', descriptor.unitName]);
      if (stopRes.code !== 0) {
        throw new CliClientError(
          'daemon_stop_failed',
          `systemctl --user stop failed (${stopRes.code}): ${stopRes.stderr.trim() || stopRes.stdout.trim()}`
        );
      }
    }
    if (shouldWaitForSupervisorHealth(ctx) && supervisorState.pid !== null) {
      const deadline = Date.now() + timeoutSec * 1000;
      while (isProcessAlive(supervisorState.pid)) {
        if (Date.now() >= deadline) {
          throw new CliClientError(
            'daemon_stop_timeout',
            `Supervisor daemon PID ${supervisorState.pid} did not exit within ${timeoutSec}s.`
          );
        }
        await sleepMs(50);
      }
    }
    removePidFileIfRegular(pidFilePath, platform);
    return {
      stopped: true,
      alreadyStopped: false,
      stalePidCleaned: false,
      foreignPidIgnored: null,
      mode: 'supervisor',
      pid: supervisorState.pid,
      dataDir,
      label,
      serviceFilePath: descriptor.serviceFilePath
    };
  }

  const endpoint = readRuntimeEndpoint(dataDir);
  const pidFromFile = readPidFile(pidFilePath, platform);
  const candidates = await resolveVerifiedDaemonCandidates({
    supervisorPid: supervisorState.pid,
    endpoint,
    pidFromFile,
    commandRunner,
    fetchImpl
  });

  let stalePidCleaned = false;
  if (pidFromFile !== undefined && !candidates.pidFromFileVerified) {
    stalePidCleaned = removePidFileIfRegular(pidFilePath, platform);
  }

  if (candidates.verifiedPid === null) {
    if (!stalePidCleaned) {
      stalePidCleaned = removePidFileIfRegular(pidFilePath, platform);
    }
    if (endpoint !== undefined && !isProcessAlive(endpoint.pid)) {
      safeRemoveRuntimeEndpoint(dataDir, {
        pid: endpoint.pid,
        localCliToken: endpoint.localCliToken
      });
    }
    return {
      stopped: true,
      alreadyStopped: true,
      stalePidCleaned,
      foreignPidIgnored: candidates.foreignPidIgnored,
      mode: 'stopped',
      pid: null,
      dataDir,
      label,
      serviceFilePath: descriptor.serviceFilePath
    };
  }

  const targetPid = candidates.verifiedPid;
  try {
    process.kill(targetPid, 'SIGTERM');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ESRCH') {
      const cleaned = removePidFileIfRegular(pidFilePath, platform) || stalePidCleaned;
      return {
        stopped: true,
        alreadyStopped: true,
        stalePidCleaned: cleaned,
        foreignPidIgnored: candidates.foreignPidIgnored,
        mode: 'stopped',
        pid: null,
        dataDir,
        label,
        serviceFilePath: descriptor.serviceFilePath
      };
    }
    throw new CliClientError(
      'daemon_stop_failed',
      `Failed to send SIGTERM to SIDERA daemon PID ${targetPid}: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  const deadline = Date.now() + timeoutSec * 1000;
  for (;;) {
    const stillAlive = isProcessAlive(targetPid);
    const currentEndpoint = readRuntimeEndpoint(dataDir);
    if (!stillAlive) {
      if (currentEndpoint !== undefined && currentEndpoint.pid === targetPid) {
        safeRemoveRuntimeEndpoint(dataDir, {
          pid: currentEndpoint.pid,
          localCliToken: currentEndpoint.localCliToken
        });
      }
      break;
    }
    if (Date.now() >= deadline) {
      throw new CliClientError(
        'daemon_stop_timeout',
        `SIDERA daemon PID ${targetPid} did not exit and clean runtime-endpoint.json within ${timeoutSec}s.`
      );
    }
    await sleepMs(50);
  }

  removePidFileIfRegular(pidFilePath, platform);
  return {
    stopped: true,
    alreadyStopped: false,
    stalePidCleaned,
    foreignPidIgnored: candidates.foreignPidIgnored,
    mode: 'detached',
    pid: targetPid,
    dataDir,
    label,
    serviceFilePath: descriptor.serviceFilePath
  };
}

export async function restartDaemon(
  ctx: DaemonRuntimeContext,
  options: DaemonStartOptions = {}
): Promise<DaemonRestartResult> {
  const env = ctx.env ?? process.env;
  assertDaemonOwnerCaller(env);

  const cwd = ctx.cwd ?? process.cwd();
  const platform = ctx.platform ?? process.platform;
  const homeDir = ctx.homeDir ?? os.homedir();
  const fetchImpl = ctx.fetch ?? fetch;
  const commandRunner = ctx.commandRunner ?? defaultCommandRunner;
  const dataDir = path.resolve(ctx.dataDir);
  const priorEndpoint = readRuntimeEndpoint(dataDir);
  const label = validateDaemonLabel(options.label);
  const host = validateDaemonHost(options.host ?? priorEndpoint?.host);
  const port = validateDaemonPort(options.port ?? priorEndpoint?.port);
  const requestedMode = validateDaemonMode(options.mode);
  const timeoutSec = validateDaemonTimeoutSec(options.timeoutSec);
  const { stdoutLogPath, stderrLogPath } = getLogsPaths(dataDir);

  const descriptor = resolveDescriptorLocation({
    label,
    ...(options.serviceDir === undefined ? {} : { serviceDir: options.serviceDir }),
    cwd,
    env,
    platform,
    homeDir
  });
  const descriptorMeta = readDescriptorMetadata(
    descriptor.serviceFilePath,
    descriptor.supervisor,
    platform
  );
  const effectiveMode: 'supervisor' | 'detached' =
    requestedMode === 'supervisor'
      ? 'supervisor'
      : requestedMode === 'detached'
        ? 'detached'
        : descriptor.supervisor !== 'unsupported' && descriptorMeta.exists
          ? 'supervisor'
          : 'detached';

  if (effectiveMode === 'supervisor') {
    requireSupportedSupervisor(descriptor.supervisor, platform);
    if (!descriptorMeta.exists) {
      throw new CliClientError(
        'daemon_not_installed',
        `Service descriptor not found at '${descriptor.serviceFilePath}'. Run 'sidera daemon install' first or pass '--mode detached'.`
      );
    }
    const previousEndpoint = priorEndpoint;
    const uid = getDaemonUid(ctx);
    if (descriptor.supervisor === 'launchd') {
      await runLaunchdAction({
        mode: 'restart',
        uid,
        label,
        plistPath: descriptor.serviceFilePath,
        commandRunner
      });
    } else {
      const res = await commandRunner('systemctl', ['--user', 'restart', descriptor.unitName]);
      if (res.code !== 0) {
        throw new CliClientError(
          'daemon_restart_failed',
          `systemctl --user restart failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`
        );
      }
    }

    let endpoint = readRuntimeEndpoint(dataDir);
    if (shouldWaitForSupervisorHealth(ctx)) {
      const waited = await waitForHealthUrl({
        dataDir,
        ...(previousEndpoint === undefined
          ? {}
          : {
              excludeEndpoint: {
                pid: previousEndpoint.pid,
                startedAt: previousEndpoint.startedAt
              }
            }),
        timeoutMs: timeoutSec * 1000,
        fetchImpl
      });
      if (!waited.health.ok) {
        throw new CliClientError(
          'daemon_start_failed',
          `Supervisor daemon '${label}' did not become healthy within ${timeoutSec}s after restart.`
        );
      }
      endpoint = waited.endpoint;
    }

    return {
      restarted: true,
      mode: 'supervisor',
      pid: endpoint?.pid ?? null,
      url: endpoint?.url ?? null,
      host: endpoint?.host ?? host,
      port: endpoint?.port ?? port,
      dataDir,
      label,
      serviceFilePath: descriptor.serviceFilePath,
      startedAt: endpoint?.startedAt ?? null,
      stdoutLogPath,
      stderrLogPath
    };
  }

  await stopDaemon(ctx, {
    label,
    ...(options.serviceDir === undefined ? {} : { serviceDir: options.serviceDir }),
    timeoutSec
  });
  const started = await startDaemon(ctx, {
    host,
    port,
    mode: 'detached',
    label,
    ...(options.serviceDir === undefined ? {} : { serviceDir: options.serviceDir }),
    timeoutSec
  });
  return {
    restarted: true,
    mode: 'detached',
    pid: started.pid,
    url: started.url,
    host: started.host,
    port: started.port,
    dataDir: started.dataDir,
    label: started.label,
    serviceFilePath: started.serviceFilePath,
    startedAt: started.startedAt,
    stdoutLogPath: started.stdoutLogPath,
    stderrLogPath: started.stderrLogPath
  };
}

export async function readDaemonLogs(
  ctx: DaemonRuntimeContext,
  options: DaemonLogsOptions = {}
): Promise<DaemonLogsResult> {
  const env = ctx.env ?? process.env;
  const platform = ctx.platform ?? process.platform;
  const dataDir = path.resolve(ctx.dataDir);
  const maxLines = validateDaemonLogLines(options.lines);
  const stream = validateDaemonLogStream(options.stream);
  const { logsDir, stdoutLogPath, stderrLogPath } = getLogsPaths(dataDir);
  const knownSecrets = collectKnownSecrets(dataDir, env);

  assertPathAncestorsNoSymlink(logsDir, 'daemon logs directory', platform);

  const stdoutResult =
    stream === 'stderr'
      ? { exists: false, lines: [] as string[] }
      : readTailLinesBounded(stdoutLogPath, maxLines, knownSecrets, 'daemon.out.log', platform);
  const stderrResult =
    stream === 'stdout'
      ? { exists: false, lines: [] as string[] }
      : readTailLinesBounded(stderrLogPath, maxLines, knownSecrets, 'daemon.err.log', platform);

  const entries: DaemonLogEntry[] = [];
  if (stream === 'both' || stream === 'stdout') {
    for (const text of stdoutResult.lines) {
      entries.push({ stream: 'stdout', text });
    }
  }
  if (stream === 'both' || stream === 'stderr') {
    for (const text of stderrResult.lines) {
      entries.push({ stream: 'stderr', text });
    }
  }

  return {
    dataDir,
    logsDir,
    stream,
    maxLines,
    maxTailBytes: MAX_DAEMON_LOG_TAIL_BYTES,
    stdoutLogPath,
    stderrLogPath,
    stdoutExists: stdoutResult.exists,
    stderrExists: stderrResult.exists,
    stdoutLines: stdoutResult.lines,
    stderrLines: stderrResult.lines,
    entries
  };
}

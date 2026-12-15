import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { RuntimeModuleError } from '../errors.js';
import { getOarRuntimeCatalogEntry, isOarRuntimeKind, type OarRuntimeKind } from './catalog.js';
import {
  defaultClaudeConfigDir,
  defaultCodexHome,
  defaultNativeDataDirectory,
  defaultXdgConfigHome,
  type ResolvedOarRuntimeEnvironment
} from './environment.js';

const MAX_BRIDGED_FILE_BYTES = 8 * 1024 * 1024;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const CODEX_STRIPPED_TOP_KEYS = new Set(['mcp_servers', 'plugins', 'skills']);
const CODEX_STRIPPED_FEATURE_KEYS = new Set(['plugins', 'skills']);
const CLAUDE_SETTINGS_STRIPPED_KEYS = [
  'mcpServers',
  'enabledPlugins',
  'extraKnownMarketplaces',
  'enabledMcpjsonServers',
  'disabledMcpjsonServers',
  'enableAllProjectMcpServers'
] as const;
const CLAUDE_GLOBAL_ALLOWED_KEYS = [
  'oauthAccount',
  'hasCompletedOnboarding',
  'userID',
  'numStartups',
  'installMethod'
] as const;
const OPENCODE_CONFIG_STRIPPED_KEYS = [
  'mcp',
  'mcpServers',
  'plugin',
  'plugins',
  'skills',
  'instructions'
] as const;
const PI_SETTINGS_STRIPPED_KEYS = [
  'skills',
  'packages',
  'extensions',
  'mcpServers',
  'mcp'
] as const;
const GEMINI_SETTINGS_STRIPPED_KEYS = [
  'mcpServers',
  'mcp',
  'skills',
  'extensions'
] as const;
const GENERIC_AUTH_FILENAMES = [
  'auth.json',
  'credentials.json',
  '.credentials.json',
  'oauth_creds.json',
  'google_accounts.json',
  'token.json'
] as const;
const GENERIC_DEFAULT_DOTDIRS: Partial<Record<OarRuntimeKind, string>> = {
  kimi: '.kimi-code',
  grok: '.grok',
  qwen: '.qwen',
  dsh: '.dsh',
  factory: '.factory',
  qoder: '.qoder',
  codebuddy: '.codebuddy',
  bottega: '.bottega'
};

export interface PrepareIsolatedAgentHomeOptions {
  readonly dataRoot: string;
  readonly kind: OarRuntimeKind;
  readonly scopeId: string;
  readonly resolvedEnv: ResolvedOarRuntimeEnvironment;
  readonly copyNativeAuth: boolean;
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly homeDirectory?: string;
}

export interface IsolatedAgentHomeResult {
  readonly isolatedRoot: string;
  readonly envOverrides: Readonly<Record<string, string | null>>;
  readonly bridgedFiles: readonly string[];
  readonly strippedSections: readonly string[];
}

function isolationError(message: string): RuntimeModuleError {
  return new RuntimeModuleError('runtime_unavailable', message, 'isolated_agent_home_failed');
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function safeScopeDirectoryName(scopeId: string): string {
  return createHash('sha256').update(scopeId).digest('hex').slice(0, 32);
}

function pathsOverlap(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  if (a === b) return true;
  const relAB = path.relative(a, b);
  if (relAB !== '' && !relAB.startsWith('..') && !path.isAbsolute(relAB)) return true;
  const relBA = path.relative(b, a);
  return relBA !== '' && !relBA.startsWith('..') && !path.isAbsolute(relBA);
}

function ensurePrivateDirectory(dirPath: string, enforceMode = true): void {
  let existed = true;
  try {
    const stat = lstatSync(dirPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw isolationError('Isolated agent home directory path is a symlink or non-directory.');
    }
  } catch (error) {
    if (error instanceof RuntimeModuleError) throw error;
    if (errorCode(error) !== 'ENOENT') {
      throw isolationError('Unable to inspect isolated agent home directory.');
    }
    existed = false;
  }

  if (!existed) {
    try {
      mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    } catch {
      throw isolationError('Unable to create isolated agent home directory.');
    }
  }

  let after;
  try {
    after = lstatSync(dirPath);
  } catch {
    throw isolationError('Unable to verify isolated agent home directory.');
  }
  if (after.isSymbolicLink() || !after.isDirectory()) {
    throw isolationError('Isolated agent home directory became a symlink or non-directory.');
  }
  const uidMatches = typeof process.getuid !== 'function' || after.uid === process.getuid();
  if (enforceMode && (!existed || uidMatches)) {
    try {
      chmodSync(dirPath, 0o700);
    } catch {
      throw isolationError('Unable to set 0700 permissions on isolated agent home directory.');
    }
  }
}

function ensureDirectoryChain(baseRoot: string, segments: readonly string[]): string {
  const resolvedBase = path.resolve(baseRoot);
  const resolvedTmp = path.resolve(os.tmpdir());
  ensurePrivateDirectory(
    resolvedBase,
    resolvedBase !== resolvedTmp && path.dirname(resolvedTmp) !== resolvedBase
  );
  let current = resolvedBase;
  for (const segment of segments) {
    current = path.join(current, segment);
    ensurePrivateDirectory(current, true);
  }
  return current;
}

function ensureCleanEmptyDirectory(dirPath: string): void {
  ensurePrivateDirectory(dirPath, true);
  let entries: string[];
  try {
    entries = readdirSync(dirPath);
  } catch {
    throw isolationError('Unable to read isolated skills directory.');
  }
  for (const name of entries) {
    rmSync(path.join(dirPath, name), { recursive: true, force: true });
  }
}

function assertDestinationSafe(destPath: string): void {
  try {
    const stat = lstatSync(destPath);
    if (stat.isSymbolicLink() || stat.isDirectory()) {
      throw isolationError('Isolated agent home file target is a symlink or directory.');
    }
  } catch (error) {
    if (error instanceof RuntimeModuleError) throw error;
    if (errorCode(error) !== 'ENOENT') {
      throw isolationError('Unable to inspect isolated agent home file target.');
    }
  }
}

function removeStaleRegularFile(destPath: string): void {
  try {
    const stat = lstatSync(destPath);
    if (stat.isSymbolicLink() || stat.isDirectory()) {
      throw isolationError('Isolated agent home file target is a symlink or directory.');
    }
    unlinkSync(destPath);
  } catch (error) {
    if (error instanceof RuntimeModuleError) throw error;
    if (errorCode(error) !== 'ENOENT') {
      throw isolationError('Unable to remove stale isolated agent home file.');
    }
  }
}

function atomicWritePrivateFile(destPath: string, content: string | Buffer): void {
  assertDestinationSafe(destPath);
  const tmpPath = path.join(
    path.dirname(destPath),
    `.${path.basename(destPath)}.tmp-${randomUUID()}`
  );
  try {
    writeFileSync(tmpPath, content, {
      encoding: typeof content === 'string' ? 'utf8' : undefined,
      mode: 0o600,
      flag: 'wx'
    });
    chmodSync(tmpPath, 0o600);
    assertDestinationSafe(destPath);
    renameSync(tmpPath, destPath);
    chmodSync(destPath, 0o600);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure.
    }
    if (error instanceof RuntimeModuleError) throw error;
    throw isolationError('Unable to write isolated agent home file.');
  }
}

function readRegularSourceFile(filePath: string): Buffer | undefined {
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return undefined;
    if (stat.size > MAX_BRIDGED_FILE_BYTES) return undefined;
    return readFileSync(filePath);
  } catch {
    return undefined;
  }
}

function bridgeRawFile(
  sourcePath: string,
  destPath: string,
  label: string,
  copyNativeAuth: boolean,
  bridgedFiles: string[]
): void {
  if (!copyNativeAuth) {
    removeStaleRegularFile(destPath);
    return;
  }
  const bytes = readRegularSourceFile(sourcePath);
  if (bytes === undefined) {
    removeStaleRegularFile(destPath);
    return;
  }
  atomicWritePrivateFile(destPath, bytes);
  bridgedFiles.push(label);
}

function stripJsoncCommentsAndTrailingCommas(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i += 1;
      if (i < raw.length) out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  let cleaned = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i]!;
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j]!)) j += 1;
      if (out[j] === '}' || out[j] === ']') continue;
    }
    cleaned += ch;
  }
  return cleaned;
}

function bridgeSanitizedJsonFile(
  sourcePaths: readonly string[],
  destPath: string,
  label: string,
  copyNativeAuth: boolean,
  filter: { readonly mode: 'omit' | 'pick'; readonly keys: readonly string[] },
  bridgedFiles: string[],
  strippedSections: string[],
  allowJsonc = false
): void {
  if (!copyNativeAuth) {
    removeStaleRegularFile(destPath);
    return;
  }
  let rawBytes: Buffer | undefined;
  for (const candidate of sourcePaths) {
    rawBytes = readRegularSourceFile(candidate);
    if (rawBytes !== undefined) break;
  }
  if (rawBytes === undefined) {
    removeStaleRegularFile(destPath);
    return;
  }
  let parsed: unknown;
  try {
    const text = rawBytes.toString('utf8');
    parsed = JSON.parse(allowJsonc ? stripJsoncCommentsAndTrailingCommas(text) : text);
  } catch {
    removeStaleRegularFile(destPath);
    return;
  }
  if (!isPlainRecord(parsed)) {
    removeStaleRegularFile(destPath);
    return;
  }

  const keySet = new Set(filter.keys);
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (filter.mode === 'omit') {
      if (keySet.has(key)) {
        strippedSections.push(`${label}:${key}`);
        continue;
      }
      sanitized[key] = value;
    } else {
      if (keySet.has(key)) {
        sanitized[key] = value;
      } else {
        strippedSections.push(`${label}:${key}`);
      }
    }
  }
  if (Object.keys(sanitized).length === 0) {
    removeStaleRegularFile(destPath);
    return;
  }
  atomicWritePrivateFile(destPath, `${JSON.stringify(sanitized, null, 2)}\n`);
  bridgedFiles.push(label);
}

function parseFirstTomlKey(input: string): { readonly key: string; readonly rest: string } | undefined {
  const trimmed = input.trimStart();
  if (trimmed === '') return undefined;
  if (trimmed[0] === '"') {
    let i = 1;
    let raw = '"';
    while (i < trimmed.length) {
      const ch = trimmed[i]!;
      raw += ch;
      if (ch === '\\' && i + 1 < trimmed.length) {
        raw += trimmed[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '"') {
        try {
          const decoded = JSON.parse(raw);
          if (typeof decoded !== 'string') return undefined;
          return { key: decoded, rest: trimmed.slice(i + 1) };
        } catch {
          return undefined;
        }
      }
      i += 1;
    }
    return undefined;
  }
  if (trimmed[0] === "'") {
    const end = trimmed.indexOf("'", 1);
    if (end < 0) return undefined;
    return { key: trimmed.slice(1, end), rest: trimmed.slice(end + 1) };
  }
  const match = /^([A-Za-z0-9_-]+)/.exec(trimmed);
  if (!match) return undefined;
  return { key: match[1]!, rest: trimmed.slice(match[1]!.length) };
}

function scanTomlLineState(
  line: string,
  state: { multiline: '"""' | "'''" | null; depth: number }
): void {
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (state.multiline === '"""') {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (line.startsWith('"""', i)) {
        state.multiline = null;
        i += 2;
      }
      continue;
    }
    if (state.multiline === "'''") {
      if (line.startsWith("'''", i)) {
        state.multiline = null;
        i += 2;
      }
      continue;
    }
    if (ch === '#') return;
    if (line.startsWith('"""', i)) {
      state.multiline = '"""';
      i += 2;
      continue;
    }
    if (line.startsWith("'''", i)) {
      state.multiline = "'''";
      i += 2;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < line.length) {
        if (line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line[i] === '"') break;
        i += 1;
      }
      continue;
    }
    if (ch === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) return;
      i = end;
      continue;
    }
    if (ch === '[' || ch === '{') {
      state.depth += 1;
    } else if (ch === ']' || ch === '}') {
      state.depth = Math.max(0, state.depth - 1);
    }
  }
}

function parseTomlHeaderRoot(trimmed: string): { readonly root: string; readonly raw: string } | undefined {
  if (!trimmed.startsWith('[')) return undefined;
  const isArrayTable = trimmed.startsWith('[[');
  const openLen = isArrayTable ? 2 : 1;
  let inQuote: '"' | "'" | null = null;
  let closeIndex = -1;
  for (let i = openLen; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (inQuote === '"') {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') inQuote = null;
      continue;
    }
    if (inQuote === "'") {
      if (ch === "'") inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === ']') {
      if (isArrayTable) {
        if (trimmed[i + 1] === ']') {
          closeIndex = i;
          break;
        }
      } else {
        closeIndex = i;
        break;
      }
    }
  }
  if (closeIndex < 0) return undefined;
  const trailing = trimmed.slice(closeIndex + openLen).trim();
  if (trailing !== '' && !trailing.startsWith('#')) return undefined;
  const inner = trimmed.slice(openLen, closeIndex).trim();
  const parsed = parseFirstTomlKey(inner);
  if (!parsed) return undefined;
  return { root: parsed.key, raw: inner };
}

/**
 * Removes global MCP server, plugin, and skill sections/keys from a host Codex
 * `config.toml` while preserving non-MCP provider, auth, and project trust
 * settings.
 */
export function stripCodexConfigToml(raw: string): {
  readonly content: string;
  readonly stripped: readonly string[];
} {
  const lines = raw.split(/\r?\n/);
  const kept: string[] = [];
  const stripped: string[] = [];
  const state: { multiline: '"""' | "'''" | null; depth: number } = {
    multiline: null,
    depth: 0
  };
  let currentSectionRoot: string | null = null;
  let skippingSection = false;
  let skippingAssignment = false;

  for (const line of lines) {
    if (state.multiline !== null || state.depth > 0) {
      scanTomlLineState(line, state);
      if (!skippingSection && !skippingAssignment) {
        kept.push(line);
      }
      if (state.multiline === null && state.depth === 0) {
        skippingAssignment = false;
      }
      continue;
    }

    skippingAssignment = false;
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      if (!skippingSection) kept.push(line);
      continue;
    }

    const header = parseTomlHeaderRoot(trimmed);
    if (header !== undefined) {
      currentSectionRoot = header.root;
      if (CODEX_STRIPPED_TOP_KEYS.has(header.root)) {
        skippingSection = true;
        stripped.push(header.raw);
      } else {
        skippingSection = false;
        kept.push(line);
      }
      continue;
    }

    if (skippingSection) {
      scanTomlLineState(line, state);
      continue;
    }

    const parsedKey = parseFirstTomlKey(trimmed);
    if (parsedKey !== undefined) {
      const rest = parsedKey.rest.trimStart();
      if (rest.startsWith('=') || rest.startsWith('.')) {
        const dropTop =
          currentSectionRoot === null && CODEX_STRIPPED_TOP_KEYS.has(parsedKey.key);
        const dropFeature =
          currentSectionRoot === 'features' && CODEX_STRIPPED_FEATURE_KEYS.has(parsedKey.key);
        if (dropTop || dropFeature) {
          stripped.push(
            currentSectionRoot === null ? parsedKey.key : `${currentSectionRoot}.${parsedKey.key}`
          );
          scanTomlLineState(line, state);
          if (state.multiline !== null || state.depth > 0) {
            skippingAssignment = true;
          }
          continue;
        }
      }
    }

    scanTomlLineState(line, state);
    kept.push(line);
  }

  const normalized = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  const content =
    normalized === ''
      ? '# Isolated SIDERA Codex home\n'
      : `# Isolated SIDERA Codex home\n${normalized}\n`;
  return { content, stripped };
}

function assertDistinctFromSource(isolatedRoot: string, sourceDir: string | undefined): void {
  if (sourceDir !== undefined && pathsOverlap(isolatedRoot, sourceDir)) {
    throw isolationError('Isolated agent home must not overlap the source runtime directory.');
  }
}

/**
 * Prepares an isolated `0o700` per-agent runtime home under
 * `<dataRoot>/isolated-homes/<kind>/<safeScopeDir>/`, bridging only auth/config
 * state needed for `native_current` execution while withholding host-global
 * skills and MCP server definitions.
 *
 * Host directories are never mutated. `nativeStatus.inspect()` and
 * `nativeUsageReader` are never redirected and continue reading real host paths.
 */
export function prepareIsolatedAgentHome(
  options: PrepareIsolatedAgentHomeOptions
): IsolatedAgentHomeResult {
  if (!isOarRuntimeKind(options.kind)) {
    throw isolationError(`Unsupported runtime kind '${options.kind}'.`);
  }
  const hostEnv = options.hostEnv ?? process.env;
  const home = options.homeDirectory ?? options.resolvedEnv.home ?? os.homedir();
  const safeScopeDir = safeScopeDirectoryName(options.scopeId);
  const isolatedRoot = ensureDirectoryChain(options.dataRoot, [
    'isolated-homes',
    options.kind,
    safeScopeDir
  ]);
  const bridgedFiles: string[] = [];
  const strippedSections: string[] = [];
  const { copyNativeAuth, kind, resolvedEnv } = options;

  if (kind === 'codex') {
    const sourceCodexHome = path.resolve(
      resolvedEnv.storeDirectory ?? defaultCodexHome(hostEnv, home)
    );
    assertDistinctFromSource(isolatedRoot, sourceCodexHome);
    ensureCleanEmptyDirectory(path.join(isolatedRoot, 'skills'));
    ensurePrivateDirectory(path.join(isolatedRoot, 'sessions'), true);

    bridgeRawFile(
      path.join(sourceCodexHome, 'auth.json'),
      path.join(isolatedRoot, 'auth.json'),
      'auth.json',
      copyNativeAuth,
      bridgedFiles
    );

    const destConfig = path.join(isolatedRoot, 'config.toml');
    const sourceConfigBytes = copyNativeAuth
      ? readRegularSourceFile(path.join(sourceCodexHome, 'config.toml'))
      : undefined;
    if (sourceConfigBytes !== undefined) {
      const stripped = stripCodexConfigToml(sourceConfigBytes.toString('utf8'));
      atomicWritePrivateFile(destConfig, stripped.content);
      bridgedFiles.push('config.toml');
      strippedSections.push(...stripped.stripped.map((item) => `config.toml:${item}`));
    } else {
      atomicWritePrivateFile(destConfig, '# Isolated SIDERA Codex home\n');
    }

    return {
      isolatedRoot,
      envOverrides: { CODEX_HOME: isolatedRoot },
      bridgedFiles,
      strippedSections
    };
  }

  if (kind === 'claude') {
    const sourceClaudeDir = path.resolve(
      resolvedEnv.storeDirectory ?? defaultClaudeConfigDir(hostEnv, home)
    );
    assertDistinctFromSource(isolatedRoot, sourceClaudeDir);
    ensureCleanEmptyDirectory(path.join(isolatedRoot, 'skills'));
    ensureCleanEmptyDirectory(path.join(isolatedRoot, 'commands'));

    bridgeRawFile(
      path.join(sourceClaudeDir, '.credentials.json'),
      path.join(isolatedRoot, '.credentials.json'),
      '.credentials.json',
      copyNativeAuth,
      bridgedFiles
    );
    bridgeSanitizedJsonFile(
      [path.join(sourceClaudeDir, 'settings.json')],
      path.join(isolatedRoot, 'settings.json'),
      'settings.json',
      copyNativeAuth,
      { mode: 'omit', keys: CLAUDE_SETTINGS_STRIPPED_KEYS },
      bridgedFiles,
      strippedSections
    );
    // Standard Claude Code stores `.claude.json` at `$HOME/.claude.json` rather
    // than inside `~/.claude/`, while redirecting `CLAUDE_CONFIG_DIR` makes the
    // CLI look inside the config dir itself. Only fall back to the sibling
    // `.claude.json` when using a standard `.claude` directory (or default
    // `<home>/.claude`) so custom `CLAUDE_CONFIG_DIR` profiles stay isolated
    // from unrelated `$HOME/.claude.json`.
    const claudeGlobalCandidates = [path.join(sourceClaudeDir, '.claude.json')];
    if (path.basename(sourceClaudeDir) === '.claude') {
      const siblingCandidate = path.join(path.dirname(sourceClaudeDir), '.claude.json');
      if (!claudeGlobalCandidates.includes(siblingCandidate)) {
        claudeGlobalCandidates.push(siblingCandidate);
      }
    }
    const homeCandidate = path.resolve(home, '.claude.json');
    if (
      sourceClaudeDir === path.resolve(home, '.claude') &&
      !claudeGlobalCandidates.includes(homeCandidate)
    ) {
      claudeGlobalCandidates.push(homeCandidate);
    }
    bridgeSanitizedJsonFile(
      claudeGlobalCandidates,
      path.join(isolatedRoot, '.claude.json'),
      '.claude.json',
      copyNativeAuth,
      { mode: 'pick', keys: CLAUDE_GLOBAL_ALLOWED_KEYS },
      bridgedFiles,
      strippedSections
    );

    return {
      isolatedRoot,
      envOverrides: { CLAUDE_CONFIG_DIR: isolatedRoot },
      bridgedFiles,
      strippedSections
    };
  }

  if (kind === 'opencode') {
    const sourceDataHome = path.resolve(
      resolvedEnv.storeDirectory ?? defaultNativeDataDirectory(hostEnv, process.platform, home)
    );
    const configuredXdgConfig = resolvedEnv.env.XDG_CONFIG_HOME?.trim();
    const sourceConfigHome = path.resolve(
      configuredXdgConfig !== undefined &&
        configuredXdgConfig !== '' &&
        path.isAbsolute(configuredXdgConfig)
        ? configuredXdgConfig
        : defaultXdgConfigHome(hostEnv, home)
    );
    assertDistinctFromSource(isolatedRoot, sourceDataHome);
    assertDistinctFromSource(isolatedRoot, sourceConfigHome);

    const isolatedXdgConfig = ensurePrivateDirectoryPath(isolatedRoot, 'xdg-config');
    const isolatedOcConfig = ensurePrivateDirectoryPath(isolatedXdgConfig, 'opencode');
    ensureCleanEmptyDirectory(path.join(isolatedOcConfig, 'skills'));
    ensureCleanEmptyDirectory(path.join(isolatedOcConfig, 'skill'));

    const isolatedXdgData = ensurePrivateDirectoryPath(isolatedRoot, 'xdg-data');
    const isolatedOcData = ensurePrivateDirectoryPath(isolatedXdgData, 'opencode');

    bridgeRawFile(
      path.join(sourceDataHome, 'opencode', 'auth.json'),
      path.join(isolatedOcData, 'auth.json'),
      'xdg-data/opencode/auth.json',
      copyNativeAuth,
      bridgedFiles
    );
    bridgeSanitizedJsonFile(
      [
        path.join(sourceConfigHome, 'opencode', 'opencode.json'),
        path.join(sourceConfigHome, 'opencode', 'opencode.jsonc'),
        path.join(sourceConfigHome, 'opencode', 'config.json')
      ],
      path.join(isolatedOcConfig, 'opencode.json'),
      'xdg-config/opencode/opencode.json',
      copyNativeAuth,
      { mode: 'omit', keys: OPENCODE_CONFIG_STRIPPED_KEYS },
      bridgedFiles,
      strippedSections,
      true
    );

    return {
      isolatedRoot,
      envOverrides: {
        XDG_CONFIG_HOME: isolatedXdgConfig,
        XDG_DATA_HOME: isolatedXdgData,
        OPENCODE_CONFIG: null,
        OPENCODE_CONFIG_DIR: null
      },
      bridgedFiles,
      strippedSections
    };
  }

  if (kind === 'pi') {
    const sourcePiDir = path.resolve(resolvedEnv.storeDirectory ?? path.join(home, '.pi', 'agent'));
    assertDistinctFromSource(isolatedRoot, sourcePiDir);
    ensureCleanEmptyDirectory(path.join(isolatedRoot, 'skills'));

    bridgeRawFile(
      path.join(sourcePiDir, 'auth.json'),
      path.join(isolatedRoot, 'auth.json'),
      'auth.json',
      copyNativeAuth,
      bridgedFiles
    );
    bridgeRawFile(
      path.join(sourcePiDir, 'models.json'),
      path.join(isolatedRoot, 'models.json'),
      'models.json',
      copyNativeAuth,
      bridgedFiles
    );
    bridgeSanitizedJsonFile(
      [path.join(sourcePiDir, 'settings.json')],
      path.join(isolatedRoot, 'settings.json'),
      'settings.json',
      copyNativeAuth,
      { mode: 'omit', keys: PI_SETTINGS_STRIPPED_KEYS },
      bridgedFiles,
      strippedSections
    );

    return {
      isolatedRoot,
      envOverrides: {
        PI_CODING_AGENT_DIR: isolatedRoot,
        OAR_PI_AGENT_DIR: isolatedRoot
      },
      bridgedFiles,
      strippedSections
    };
  }

  if (kind === 'antigravity') {
    const sourceGeminiDir = path.resolve(resolvedEnv.storeDirectory ?? path.join(home, '.gemini'));
    assertDistinctFromSource(isolatedRoot, sourceGeminiDir);
    ensureCleanEmptyDirectory(path.join(isolatedRoot, 'skills'));
    const isolatedConfig = ensurePrivateDirectoryPath(isolatedRoot, 'config');
    ensureCleanEmptyDirectory(path.join(isolatedConfig, 'skills'));
    const isolatedAgyCli = ensurePrivateDirectoryPath(isolatedRoot, 'antigravity-cli');
    ensureCleanEmptyDirectory(path.join(isolatedAgyCli, 'skills'));
    ensureCleanEmptyDirectory(path.join(isolatedAgyCli, 'mcp'));

    bridgeRawFile(
      path.join(sourceGeminiDir, 'antigravity-cli', 'antigravity-oauth-token'),
      path.join(isolatedAgyCli, 'antigravity-oauth-token'),
      'antigravity-cli/antigravity-oauth-token',
      copyNativeAuth,
      bridgedFiles
    );
    for (const filename of ['oauth_creds.json', 'google_accounts.json', 'installation_id'] as const) {
      bridgeRawFile(
        path.join(sourceGeminiDir, filename),
        path.join(isolatedRoot, filename),
        filename,
        copyNativeAuth,
        bridgedFiles
      );
    }
    bridgeSanitizedJsonFile(
      [path.join(sourceGeminiDir, 'settings.json')],
      path.join(isolatedRoot, 'settings.json'),
      'settings.json',
      copyNativeAuth,
      { mode: 'omit', keys: GEMINI_SETTINGS_STRIPPED_KEYS },
      bridgedFiles,
      strippedSections
    );

    return {
      isolatedRoot,
      envOverrides: { GEMINI_HOME: isolatedRoot },
      bridgedFiles,
      strippedSections
    };
  }

  const catalog = getOarRuntimeCatalogEntry(kind);
  const storeEnvName = catalog?.storeDirectoryEnv;
  ensureCleanEmptyDirectory(path.join(isolatedRoot, 'skills'));

  if (storeEnvName === 'XDG_DATA_HOME') {
    const sourceDataHome = path.resolve(
      resolvedEnv.storeDirectory ?? defaultNativeDataDirectory(hostEnv, process.platform, home)
    );
    assertDistinctFromSource(isolatedRoot, sourceDataHome);
    const isolatedXdgConfig = ensurePrivateDirectoryPath(isolatedRoot, 'xdg-config');
    const isolatedXdgData = ensurePrivateDirectoryPath(isolatedRoot, 'xdg-data');
    return {
      isolatedRoot,
      envOverrides: {
        XDG_CONFIG_HOME: isolatedXdgConfig,
        XDG_DATA_HOME: isolatedXdgData
      },
      bridgedFiles,
      strippedSections
    };
  }

  if (storeEnvName !== undefined) {
    const defaultDotDir = GENERIC_DEFAULT_DOTDIRS[kind];
    const sourceDir =
      resolvedEnv.storeDirectory ??
      (defaultDotDir !== undefined ? path.join(home, defaultDotDir) : undefined);
    assertDistinctFromSource(isolatedRoot, sourceDir);
    if (sourceDir !== undefined) {
      for (const filename of GENERIC_AUTH_FILENAMES) {
        bridgeRawFile(
          path.join(sourceDir, filename),
          path.join(isolatedRoot, filename),
          filename,
          copyNativeAuth,
          bridgedFiles
        );
      }
      bridgeSanitizedJsonFile(
        [path.join(sourceDir, 'settings.json')],
        path.join(isolatedRoot, 'settings.json'),
        'settings.json',
        copyNativeAuth,
        { mode: 'omit', keys: GEMINI_SETTINGS_STRIPPED_KEYS },
        bridgedFiles,
        strippedSections
      );
    }
    return {
      isolatedRoot,
      envOverrides: { [storeEnvName]: isolatedRoot },
      bridgedFiles,
      strippedSections
    };
  }

  return { isolatedRoot, envOverrides: {}, bridgedFiles, strippedSections };
}

function ensurePrivateDirectoryPath(parent: string, child: string): string {
  const dir = path.join(parent, child);
  ensurePrivateDirectory(dir, true);
  return dir;
}

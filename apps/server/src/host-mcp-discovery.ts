import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  validateMcpDefinition,
  type McpDefinition
} from '@sidera/runtime';

const MAX_CONFIG_FILE_BYTES = 2 * 1024 * 1024;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SECRET_PARAM_SUBSTRING =
  /(?:token|api[-_]?key|apikey|access[-_]?token|secret|password|passwd|pwd|authorization|bearer|credential|private[-_]?key|client[-_]?secret|access[-_]?key|signing[-_]?key|signature)/i;
const SECRET_PARAM_SEGMENT = /^(?:auth|oauth|cred|creds|pat|sig|key|pass|cookie|jwt|sid)$/i;
const CLI_FLAG_NAME = /^--?([A-Za-z][A-Za-z0-9_-]*)$/;
const CLI_FLAG_EQUALS = /^(--?([A-Za-z][A-Za-z0-9_-]*)=)(.*)$/s;
const HEADER_FLAG_NAME = /^(?:-H|--header)$/i;
const HEADER_PAIR = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/s;
const BEARER_PREFIX = /^(bearer\s+)(.+)$/i;
const HTTP_URL_PREFIX = /^https?:\/\//i;
const URL_WITH_USERINFO = /^([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@(.+)$/i;

export interface HostMcpCandidateSource {
  readonly source: string;
  readonly format: 'json' | 'codex-toml';
  readonly path: string;
  /** Top-level JSON property holding the server map (defaults to `'mcpServers'`). */
  readonly containerKey?: string;
}

export interface HostMcpDiscoveryOptions {
  /** Optional custom candidate sources for deterministic testing. */
  readonly sources?: readonly HostMcpCandidateSource[];
  readonly homeDirectory?: string;
  readonly platform?: NodeJS.Platform;
}

export interface DiscoveredHostMcpEntry {
  readonly key: string;
  readonly name: string;
  readonly source: string;
  readonly transport: 'stdio' | 'http';
  readonly summary: string;
  readonly importable: boolean;
  readonly hasInlineEnv: boolean;
  readonly envKeys: readonly string[];
  readonly headerKeys: readonly string[];
  readonly skipReason?: string;
  /** Validated, secret-stripped definition for server-side import only (never serialized in GET DTOs). */
  readonly definition?: McpDefinition;
  readonly digest?: string;
}

export interface DiscoveredHostMcpDto {
  readonly key: string;
  readonly name: string;
  readonly source: string;
  readonly transport: 'stdio' | 'http';
  readonly summary: string;
  readonly status: 'new' | 'already_imported';
  readonly importable: boolean;
  readonly hasInlineEnv: boolean;
  readonly envKeys: readonly string[];
  readonly headerKeys: readonly string[];
  readonly skipReason?: string;
  readonly existingResourceId?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeRecord(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>;
}

function setSafe(target: Record<string, unknown>, key: string, value: unknown): void {
  if (FORBIDDEN_KEYS.has(key)) return;
  target[key] = value;
}

function readConfigFileBounded(filePath: string): string | undefined {
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return undefined;
    if (stat.size > MAX_CONFIG_FILE_BYTES) return undefined;
    return readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

export function defaultHostMcpSources(
  home: string = os.homedir(),
  platform: NodeJS.Platform = process.platform
): readonly HostMcpCandidateSource[] {
  const claudeDesktopPath =
    platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
      : path.join(home, '.config', 'Claude', 'claude_desktop_config.json');
  return [
    { source: 'claude-desktop', format: 'json', path: claudeDesktopPath, containerKey: 'mcpServers' },
    { source: 'claude-cli', format: 'json', path: path.join(home, '.claude.json'), containerKey: 'mcpServers' },
    { source: 'cursor', format: 'json', path: path.join(home, '.cursor', 'mcp.json'), containerKey: 'mcpServers' },
    { source: 'codex', format: 'codex-toml', path: path.join(home, '.codex', 'config.toml') },
    { source: 'gemini', format: 'json', path: path.join(home, '.gemini', 'settings.json'), containerKey: 'mcpServers' }
  ];
}

function isSecretParamName(raw: string): boolean {
  if (SECRET_PARAM_SUBSTRING.test(raw)) return true;
  const normalized = raw.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
  return normalized.split(/[-_.]+/).some((segment) => SECRET_PARAM_SEGMENT.test(segment));
}

function isSecretFlagName(token: string): boolean {
  const match = CLI_FLAG_NAME.exec(token);
  return match !== null && isSecretParamName(match[1]!);
}

function isSecretHeaderValue(value: string): boolean {
  if (BEARER_PREFIX.test(value.trim())) return true;
  const pair = HEADER_PAIR.exec(value);
  return pair !== null && (isSecretParamName(pair[1]!) || BEARER_PREFIX.test(pair[2]!.trim()));
}

function redactGenericUrlForSummary(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const auth = parsed.username !== '' || parsed.password !== '' ? '[REDACTED]@' : '';
    const queryKeys = [...new Set(parsed.searchParams.keys())];
    const query =
      queryKeys.length === 0 ? '' : `?${queryKeys.map((key) => `${key}=[REDACTED]`).join('&')}`;
    const hash =
      parsed.hash === ''
        ? ''
        : parsed.hash.includes('=') || isSecretParamName(parsed.hash.slice(1))
          ? '#[REDACTED]'
          : parsed.hash;
    return `${parsed.protocol}//${auth}${parsed.host}${parsed.pathname}${query}${hash}`;
  } catch {
    const match = URL_WITH_USERINFO.exec(rawUrl);
    if (!match) return '[invalid url]';
    const tail = match[3]!.split(/[?#]/, 1)[0]!;
    return `${match[1]}[REDACTED]@${tail}`;
  }
}

function redactArgToken(token: string, previous: string | undefined): string {
  if (previous !== undefined && isSecretFlagName(previous)) {
    return '[REDACTED]';
  }
  if (previous !== undefined && HEADER_FLAG_NAME.test(previous) && isSecretHeaderValue(token)) {
    const pair = HEADER_PAIR.exec(token);
    return pair !== null ? `${pair[1]}: [REDACTED]` : '[REDACTED]';
  }
  const eqMatch = CLI_FLAG_EQUALS.exec(token);
  if (eqMatch) {
    const prefix = eqMatch[1]!;
    const flagName = eqMatch[2]!;
    const value = eqMatch[3]!;
    const flagOnly = prefix.slice(0, -1);
    if (isSecretParamName(flagName)) {
      return value === '' ? prefix : `${prefix}[REDACTED]`;
    }
    if (HEADER_FLAG_NAME.test(flagOnly) && isSecretHeaderValue(value)) {
      return `${prefix}[REDACTED]`;
    }
    if (HTTP_URL_PREFIX.test(value)) {
      return `${prefix}${redactUrlForSummary(value)}`;
    }
    if (URL_WITH_USERINFO.test(value)) {
      return `${prefix}${redactGenericUrlForSummary(value)}`;
    }
    const eqBearer = BEARER_PREFIX.exec(value);
    if (eqBearer) return `${prefix}${eqBearer[1]}[REDACTED]`;
    return token;
  }
  const bearerMatch = BEARER_PREFIX.exec(token);
  if (bearerMatch) return `${bearerMatch[1]}[REDACTED]`;
  if (HTTP_URL_PREFIX.test(token)) {
    return redactUrlForSummary(token);
  }
  if (URL_WITH_USERINFO.test(token)) {
    return redactGenericUrlForSummary(token);
  }
  return token;
}

function redactUrlForSummary(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '[unsupported url]';
    }
    const auth = parsed.username !== '' || parsed.password !== '' ? '[REDACTED]@' : '';
    const queryKeys = [...new Set([...parsed.searchParams.keys()])];
    const query =
      queryKeys.length === 0 ? '' : `?${queryKeys.map((key) => `${key}=[REDACTED]`).join('&')}`;
    const hash =
      parsed.hash === ''
        ? ''
        : parsed.hash.includes('=') || isSecretParamName(parsed.hash.slice(1))
          ? '#[REDACTED]'
          : parsed.hash;
    return `${parsed.protocol}//${auth}${parsed.host}${parsed.pathname}${query}${hash}`;
  } catch {
    return '[invalid url]';
  }
}

function hasSecretFragment(hash: string): boolean {
  if (hash === '' || hash === '#') return false;
  const fragment = hash.slice(1);
  if (isSecretParamName(fragment)) return true;
  const params = new URLSearchParams(fragment);
  for (const key of params.keys()) {
    if (isSecretParamName(key)) return true;
  }
  return false;
}

function sanitizeParsedUrl(
  rawUrl: string,
  parsed: URL
): { readonly url: string; readonly hadSecret: boolean } {
  let hadSecret = parsed.username !== '' || parsed.password !== '';
  parsed.username = '';
  parsed.password = '';
  for (const key of new Set(parsed.searchParams.keys())) {
    if (isSecretParamName(key)) {
      parsed.searchParams.delete(key);
      hadSecret = true;
    }
  }
  if (hasSecretFragment(parsed.hash)) {
    parsed.hash = '';
    hadSecret = true;
  }
  return { url: hadSecret ? parsed.toString() : rawUrl, hadSecret };
}

function sanitizeHttpUrlForImport(
  rawUrl: string
): { readonly url: string; readonly hadSecret: boolean } | undefined {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return undefined;
  }
  return sanitizeParsedUrl(rawUrl, parsed);
}

function sanitizeEmbeddedUrlArg(
  value: string
): { readonly ok: true; readonly url: string; readonly hadSecret: boolean } | { readonly ok: false } {
  if (HTTP_URL_PREFIX.test(value)) {
    const sanitized = sanitizeHttpUrlForImport(value);
    if (sanitized !== undefined) {
      return { ok: true, url: sanitized.url, hadSecret: sanitized.hadSecret };
    }
    return URL_WITH_USERINFO.test(value) || value.includes('?') || value.includes('#')
      ? { ok: false }
      : { ok: true, url: value, hadSecret: false };
  }
  if (URL_WITH_USERINFO.test(value)) {
    try {
      const parsed = new URL(value);
      const sanitized = sanitizeParsedUrl(value, parsed);
      return { ok: true, url: sanitized.url, hadSecret: true };
    } catch {
      return { ok: false };
    }
  }
  return { ok: true, url: value, hadSecret: false };
}

type SanitizedStdioCommand =
  | { readonly ok: true; readonly command: string[]; readonly hadInlineArgSecret: boolean }
  | { readonly ok: false; readonly skipReason: 'inline_command_secret_not_importable' };

function sanitizeStdioCommandForImport(command: readonly string[]): SanitizedStdioCommand {
  const executable = command[0]!;
  const execEq = CLI_FLAG_EQUALS.exec(executable);
  if (
    URL_WITH_USERINFO.test(executable) ||
    BEARER_PREFIX.test(executable) ||
    (execEq !== null && isSecretParamName(execEq[2]!)) ||
    (HTTP_URL_PREFIX.test(executable) && (sanitizeHttpUrlForImport(executable)?.hadSecret ?? false))
  ) {
    return { ok: false, skipReason: 'inline_command_secret_not_importable' };
  }

  const sanitized: string[] = [executable];
  let hadInlineArgSecret = false;
  const args = command.slice(1);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (isSecretFlagName(arg)) {
      if (i + 1 < args.length) i += 1;
      hadInlineArgSecret = true;
      continue;
    }
    if (HEADER_FLAG_NAME.test(arg)) {
      const next = args[i + 1];
      if (next !== undefined && isSecretHeaderValue(next)) {
        i += 1;
        hadInlineArgSecret = true;
        continue;
      }
    }
    const eqMatch = CLI_FLAG_EQUALS.exec(arg);
    if (eqMatch !== null) {
      const prefix = eqMatch[1]!;
      const flagName = eqMatch[2]!;
      const value = eqMatch[3]!;
      const flagOnly = prefix.slice(0, -1);
      if (isSecretParamName(flagName)) {
        hadInlineArgSecret = true;
        continue;
      }
      if (HEADER_FLAG_NAME.test(flagOnly) && isSecretHeaderValue(value)) {
        hadInlineArgSecret = true;
        continue;
      }
      if (BEARER_PREFIX.test(value)) {
        hadInlineArgSecret = true;
        continue;
      }
      const embedded = sanitizeEmbeddedUrlArg(value);
      if (!embedded.ok) {
        return { ok: false, skipReason: 'inline_command_secret_not_importable' };
      }
      if (embedded.hadSecret) {
        sanitized.push(`${prefix}${embedded.url}`);
        hadInlineArgSecret = true;
        continue;
      }
      sanitized.push(arg);
      continue;
    }
    if (BEARER_PREFIX.test(arg)) {
      hadInlineArgSecret = true;
      continue;
    }
    const embedded = sanitizeEmbeddedUrlArg(arg);
    if (!embedded.ok) {
      return { ok: false, skipReason: 'inline_command_secret_not_importable' };
    }
    if (embedded.hadSecret) {
      sanitized.push(embedded.url);
      hadInlineArgSecret = true;
      continue;
    }
    sanitized.push(arg);
  }
  return { ok: true, command: sanitized, hadInlineArgSecret };
}

function collectMapKeys(raw: unknown): string[] {
  if (!isPlainRecord(raw)) return [];
  return Object.keys(raw)
    .filter((key) => key !== '' && !FORBIDDEN_KEYS.has(key))
    .sort((left, right) => left.localeCompare(right, 'en'));
}

function mergeSortedKeys(...lists: readonly (readonly string[])[]): string[] {
  const seen = new Set<string>();
  for (const list of lists) {
    for (const item of list) seen.add(item);
  }
  return [...seen].sort((left, right) => left.localeCompare(right, 'en'));
}

function formatRedactedKeySuffix(
  envKeys: readonly string[],
  headerKeys: readonly string[]
): string {
  const parts: string[] = [];
  if (envKeys.length > 0) {
    parts.push(`env: ${envKeys.map((key) => `${key}=[REDACTED]`).join(', ')}`);
  }
  if (headerKeys.length > 0) {
    parts.push(`headers: ${headerKeys.map((key) => `${key}=[REDACTED]`).join(', ')}`);
  }
  return parts.length === 0 ? '' : ` · ${parts.join(' · ')}`;
}

function buildEntryKey(source: string, name: string): string {
  return createHash('sha256').update(`${source}\0${name}`).digest('hex').slice(0, 16);
}

function normalizeServerEntry(
  source: string,
  name: string,
  rawConfig: unknown
): DiscoveredHostMcpEntry | undefined {
  const trimmedName = name.trim();
  if (trimmedName === '' || FORBIDDEN_KEYS.has(trimmedName)) return undefined;
  const key = buildEntryKey(source, trimmedName);
  if (!isPlainRecord(rawConfig)) {
    return {
      key,
      name: trimmedName,
      source,
      transport: 'stdio',
      summary: '[invalid configuration]',
      importable: false,
      hasInlineEnv: false,
      envKeys: [],
      headerKeys: [],
      skipReason: 'invalid_mcp_definition'
    };
  }

  const envKeys = mergeSortedKeys(collectMapKeys(rawConfig.env), collectMapKeys(rawConfig.environment));
  const headerKeys = mergeSortedKeys(
    collectMapKeys(rawConfig.headers),
    collectMapKeys(rawConfig.http_headers)
  );
  const hasInlineEnv = envKeys.length > 0 || headerKeys.length > 0;
  const enabled = rawConfig.enabled !== false && rawConfig.disabled !== true;
  const type = typeof rawConfig.type === 'string' ? rawConfig.type.trim().toLowerCase() : '';
  const hasCommand = rawConfig.command !== undefined || type === 'stdio' || type === 'local';
  const hasUrl = rawConfig.url !== undefined;
  const suffix = formatRedactedKeySuffix(envKeys, headerKeys);

  if (hasCommand && !hasUrl) {
    let command: string[] | undefined;
    if (Array.isArray(rawConfig.command) && rawConfig.command.every((part) => typeof part === 'string')) {
      command = [...rawConfig.command];
    } else if (typeof rawConfig.command === 'string' && rawConfig.command.trim() !== '') {
      if (rawConfig.args === undefined) {
        command = [rawConfig.command];
      } else if (
        Array.isArray(rawConfig.args) &&
        rawConfig.args.every((part) => typeof part === 'string')
      ) {
        command = [rawConfig.command, ...rawConfig.args];
      }
    }
    const cwd = rawConfig.cwd;
    const summaryBase =
      command !== undefined && command.length > 0
        ? command.map((token, index) => redactArgToken(token, command[index - 1])).join(' ')
        : '[invalid stdio command]';
    const summary = `${summaryBase}${suffix}`.slice(0, 500);

    if (command === undefined || command.length === 0 || (cwd !== undefined && typeof cwd !== 'string')) {
      return {
        key,
        name: trimmedName,
        source,
        transport: 'stdio',
        summary,
        importable: false,
        hasInlineEnv,
        envKeys,
        headerKeys,
        skipReason: 'invalid_mcp_definition'
      };
    }

    const sanitizedCommand = sanitizeStdioCommandForImport(command);
    if (!sanitizedCommand.ok) {
      return {
        key,
        name: trimmedName,
        source,
        transport: 'stdio',
        summary,
        importable: false,
        hasInlineEnv: true,
        envKeys,
        headerKeys,
        skipReason: sanitizedCommand.skipReason
      };
    }
    const effectiveHasInlineEnv = hasInlineEnv || sanitizedCommand.hadInlineArgSecret;

    // Strip inline env/header values and inline CLI/URL secrets on import so
    // plaintext host secrets are never persisted into catalog storage or
    // returned by resource package APIs.
    try {
      const validated = validateMcpDefinition({
        format: 'sidera-mcp-v1',
        transport: 'stdio',
        enabled,
        command: sanitizedCommand.command,
        ...(cwd === undefined ? {} : { cwd })
      });
      return {
        key,
        name: trimmedName,
        source,
        transport: 'stdio',
        summary,
        importable: true,
        hasInlineEnv: effectiveHasInlineEnv,
        envKeys,
        headerKeys,
        definition: validated.definition,
        digest: validated.digest
      };
    } catch {
      return {
        key,
        name: trimmedName,
        source,
        transport: 'stdio',
        summary,
        importable: false,
        hasInlineEnv: effectiveHasInlineEnv,
        envKeys,
        headerKeys,
        skipReason: 'invalid_mcp_definition'
      };
    }
  }

  if (hasUrl || type === 'http' || type === 'remote' || type === 'streamable-http' || type === 'sse') {
    const rawUrl = typeof rawConfig.url === 'string' ? rawConfig.url.trim() : '';
    const summary = `${rawUrl === '' ? '[missing url]' : redactUrlForSummary(rawUrl)}${suffix}`.slice(
      0,
      500
    );
    const sanitizedUrl = sanitizeHttpUrlForImport(rawUrl);
    if (sanitizedUrl === undefined) {
      return {
        key,
        name: trimmedName,
        source,
        transport: 'http',
        summary,
        importable: false,
        hasInlineEnv,
        envKeys,
        headerKeys,
        skipReason: 'invalid_mcp_definition'
      };
    }
    const effectiveHasInlineEnv = hasInlineEnv || sanitizedUrl.hadSecret;
    try {
      const validated = validateMcpDefinition({
        format: 'sidera-mcp-v1',
        transport: 'http',
        enabled,
        url: sanitizedUrl.url
      });
      return {
        key,
        name: trimmedName,
        source,
        transport: 'http',
        summary,
        importable: true,
        hasInlineEnv: effectiveHasInlineEnv,
        envKeys,
        headerKeys,
        definition: validated.definition,
        digest: validated.digest
      };
    } catch {
      return {
        key,
        name: trimmedName,
        source,
        transport: 'http',
        summary,
        importable: false,
        hasInlineEnv: effectiveHasInlineEnv,
        envKeys,
        headerKeys,
        skipReason: 'invalid_mcp_definition'
      };
    }
  }

  return {
    key,
    name: trimmedName,
    source,
    transport: 'stdio',
    summary: `[unsupported mcp entry]${suffix}`,
    importable: false,
    hasInlineEnv,
    envKeys,
    headerKeys,
    skipReason: 'invalid_mcp_definition'
  };
}

function parseJsonSource(source: HostMcpCandidateSource, raw: string): DiscoveredHostMcpEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!isPlainRecord(parsed)) return [];
  const containerKey = source.containerKey ?? 'mcpServers';
  const container = parsed[containerKey];
  if (!isPlainRecord(container)) return [];

  const entries: DiscoveredHostMcpEntry[] = [];
  const seen = new Set<string>();
  for (const [name, config] of Object.entries(container)) {
    const normalized = normalizeServerEntry(source.source, name, config);
    if (normalized === undefined || seen.has(normalized.key)) continue;
    seen.add(normalized.key);
    entries.push(normalized);
  }
  return entries;
}

class TomlScanner {
  readonly text: string;
  pos = 0;

  constructor(text: string) {
    this.text = text;
  }

  eof(): boolean {
    return this.pos >= this.text.length;
  }

  peek(offset = 0): string | undefined {
    return this.text[this.pos + offset];
  }

  startsWith(prefix: string): boolean {
    return this.text.startsWith(prefix, this.pos);
  }

  skipInlineWhitespace(): void {
    while (!this.eof()) {
      const ch = this.peek();
      if (ch === ' ' || ch === '\t') {
        this.pos += 1;
      } else {
        break;
      }
    }
  }

  skipWhitespaceAndComments(): void {
    while (!this.eof()) {
      const ch = this.peek();
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        this.pos += 1;
      } else if (ch === '#') {
        this.skipToEndOfLine();
      } else {
        break;
      }
    }
  }

  skipToEndOfLine(): void {
    while (!this.eof() && this.peek() !== '\n') {
      this.pos += 1;
    }
    if (this.peek() === '\n') this.pos += 1;
  }

  readKeySegment(): string | undefined {
    this.skipInlineWhitespace();
    const ch = this.peek();
    if (ch === undefined) return undefined;
    if (ch === '"') return this.readBasicString();
    if (ch === "'") return this.readLiteralString();
    const start = this.pos;
    while (!this.eof()) {
      const cur = this.peek()!;
      if (/^[A-Za-z0-9_-]$/.test(cur)) {
        this.pos += 1;
      } else {
        break;
      }
    }
    return this.pos > start ? this.text.slice(start, this.pos) : undefined;
  }

  readDottedKey(): string[] | undefined {
    const parts: string[] = [];
    const first = this.readKeySegment();
    if (first === undefined) return undefined;
    parts.push(first);
    while (!this.eof()) {
      this.skipInlineWhitespace();
      if (this.peek() !== '.') break;
      this.pos += 1;
      const next = this.readKeySegment();
      if (next === undefined) return undefined;
      parts.push(next);
    }
    return parts;
  }

  readBasicString(): string | undefined {
    if (this.startsWith('"""')) {
      this.pos += 3;
      if (this.peek() === '\r' && this.peek(1) === '\n') this.pos += 2;
      else if (this.peek() === '\n') this.pos += 1;
      let out = '';
      while (!this.eof()) {
        if (this.startsWith('"""')) {
          this.pos += 3;
          return out;
        }
        const ch = this.peek()!;
        if (ch === '\\') {
          this.pos += 1;
          const esc = this.readEscape();
          if (esc === undefined) return undefined;
          out += esc;
        } else {
          out += ch;
          this.pos += 1;
        }
      }
      return undefined;
    }
    if (this.peek() !== '"') return undefined;
    this.pos += 1;
    let out = '';
    while (!this.eof()) {
      const ch = this.peek()!;
      if (ch === '"') {
        this.pos += 1;
        return out;
      }
      if (ch === '\n' || ch === '\r') return undefined;
      if (ch === '\\') {
        this.pos += 1;
        const esc = this.readEscape();
        if (esc === undefined) return undefined;
        out += esc;
      } else {
        out += ch;
        this.pos += 1;
      }
    }
    return undefined;
  }

  readEscape(): string | undefined {
    const ch = this.peek();
    if (ch === undefined) return undefined;
    this.pos += 1;
    switch (ch) {
      case 'b':
        return '\b';
      case 't':
        return '\t';
      case 'n':
        return '\n';
      case 'f':
        return '\f';
      case 'r':
        return '\r';
      case '"':
        return '"';
      case '\\':
        return '\\';
      case 'u': {
        const hex = this.text.slice(this.pos, this.pos + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return undefined;
        this.pos += 4;
        return String.fromCharCode(parseInt(hex, 16));
      }
      case 'U': {
        const hex = this.text.slice(this.pos, this.pos + 8);
        if (!/^[0-9a-fA-F]{8}$/.test(hex)) return undefined;
        const code = parseInt(hex, 16);
        if (code > 0x10ffff) return undefined;
        this.pos += 8;
        return String.fromCodePoint(code);
      }
      case ' ':
      case '\t':
      case '\r':
      case '\n': {
        while (!this.eof() && /[\s]/.test(this.peek()!)) this.pos += 1;
        return '';
      }
      default:
        return undefined;
    }
  }

  readLiteralString(): string | undefined {
    if (this.startsWith("'''")) {
      this.pos += 3;
      if (this.peek() === '\r' && this.peek(1) === '\n') this.pos += 2;
      else if (this.peek() === '\n') this.pos += 1;
      const end = this.text.indexOf("'''", this.pos);
      if (end < 0) {
        this.pos = this.text.length;
        return undefined;
      }
      const value = this.text.slice(this.pos, end);
      this.pos = end + 3;
      return value;
    }
    if (this.peek() !== "'") return undefined;
    this.pos += 1;
    const start = this.pos;
    while (!this.eof()) {
      const ch = this.peek()!;
      if (ch === "'") {
        const value = this.text.slice(start, this.pos);
        this.pos += 1;
        return value;
      }
      if (ch === '\n' || ch === '\r') return undefined;
      this.pos += 1;
    }
    return undefined;
  }

  readValue(): { readonly ok: boolean; readonly value?: unknown } {
    this.skipInlineWhitespace();
    const ch = this.peek();
    if (ch === undefined) return { ok: false };
    if (ch === '"') {
      const value = this.readBasicString();
      return value === undefined ? { ok: false } : { ok: true, value };
    }
    if (ch === "'") {
      const value = this.readLiteralString();
      return value === undefined ? { ok: false } : { ok: true, value };
    }
    if (ch === '[') return this.readArray();
    if (ch === '{') return this.readInlineTable();
    const start = this.pos;
    while (!this.eof()) {
      const cur = this.peek()!;
      if (cur === '#' || cur === '\n' || cur === '\r' || cur === ',' || cur === ']' || cur === '}') {
        break;
      }
      this.pos += 1;
    }
    const token = this.text.slice(start, this.pos).trim();
    if (token === '') return { ok: false };
    if (token === 'true') return { ok: true, value: true };
    if (token === 'false') return { ok: true, value: false };
    const normalizedNum = token.replace(/_/g, '');
    if (/^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(normalizedNum)) {
      const parsed = Number(normalizedNum);
      if (Number.isFinite(parsed)) return { ok: true, value: parsed };
    }
    return { ok: true, value: token };
  }

  readArray(): { readonly ok: boolean; readonly value?: unknown[] } {
    this.pos += 1; // '['
    const items: unknown[] = [];
    while (!this.eof()) {
      this.skipWhitespaceAndComments();
      if (this.peek() === ']') {
        this.pos += 1;
        return { ok: true, value: items };
      }
      const item = this.readValue();
      if (!item.ok) return { ok: false };
      items.push(item.value);
      this.skipWhitespaceAndComments();
      if (this.peek() === ',') {
        this.pos += 1;
        continue;
      }
      if (this.peek() === ']') {
        this.pos += 1;
        return { ok: true, value: items };
      }
      return { ok: false };
    }
    return { ok: false };
  }

  readInlineTable(): { readonly ok: boolean; readonly value?: Record<string, unknown> } {
    this.pos += 1; // '{'
    const table = safeRecord();
    while (!this.eof()) {
      this.skipInlineWhitespace();
      if (this.peek() === '}') {
        this.pos += 1;
        return { ok: true, value: table };
      }
      const keyPath = this.readDottedKey();
      if (keyPath === undefined) return { ok: false };
      this.skipInlineWhitespace();
      if (this.peek() !== '=') return { ok: false };
      this.pos += 1;
      const val = this.readValue();
      if (!val.ok) return { ok: false };
      assignNested(table, keyPath, val.value);
      this.skipInlineWhitespace();
      if (this.peek() === ',') {
        this.pos += 1;
        continue;
      }
      if (this.peek() === '}') {
        this.pos += 1;
        return { ok: true, value: table };
      }
      return { ok: false };
    }
    return { ok: false };
  }
}

function assignNested(
  root: Record<string, unknown>,
  keyPath: readonly string[],
  value: unknown
): void {
  if (keyPath.length === 0) return;
  let current = root;
  for (let i = 0; i < keyPath.length - 1; i += 1) {
    const segment = keyPath[i]!;
    if (FORBIDDEN_KEYS.has(segment)) return;
    const existing = current[segment];
    if (isPlainRecord(existing)) {
      current = existing;
    } else {
      const created = safeRecord();
      setSafe(current, segment, created);
      current = created;
    }
  }
  const leaf = keyPath[keyPath.length - 1]!;
  setSafe(current, leaf, value);
}

function ensureNestedTable(
  root: Record<string, unknown>,
  keyPath: readonly string[]
): Record<string, unknown> | undefined {
  let current = root;
  for (const segment of keyPath) {
    if (FORBIDDEN_KEYS.has(segment)) return undefined;
    const existing = current[segment];
    if (isPlainRecord(existing)) {
      current = existing;
    } else if (existing === undefined) {
      const created = safeRecord();
      setSafe(current, segment, created);
      current = created;
    } else {
      return undefined;
    }
  }
  return current;
}

/**
 * Extracts `[mcp_servers.<name>]` definitions (including nested `.env`,
 * `.headers`, and `.http_headers` subtables) from a Codex `config.toml`.
 * Read-only, dependency-free, and resilient to unrelated or malformed sections.
 */
export function parseCodexMcpServersToml(raw: string): Readonly<Record<string, unknown>> {
  const scanner = new TomlScanner(raw);
  const root = safeRecord();
  let currentSection: string[] = [];
  let inArrayTable = false;

  while (!scanner.eof()) {
    scanner.skipWhitespaceAndComments();
    if (scanner.eof()) break;

    if (scanner.peek() === '[') {
      const isArray = scanner.startsWith('[[');
      scanner.pos += isArray ? 2 : 1;
      const keyPath = scanner.readDottedKey();
      scanner.skipInlineWhitespace();
      const closed = isArray ? scanner.startsWith(']]') : scanner.peek() === ']';
      if (keyPath === undefined || !closed) {
        currentSection = ['__invalid__'];
        inArrayTable = true;
        scanner.skipToEndOfLine();
        continue;
      }
      scanner.pos += isArray ? 2 : 1;
      scanner.skipToEndOfLine();
      inArrayTable = isArray;
      currentSection = keyPath;
      if (!isArray && keyPath[0] === 'mcp_servers' && keyPath.length >= 2) {
        ensureNestedTable(root, keyPath);
      }
      continue;
    }

    const keyPath = scanner.readDottedKey();
    scanner.skipInlineWhitespace();
    if (keyPath === undefined || scanner.peek() !== '=') {
      scanner.skipToEndOfLine();
      continue;
    }
    scanner.pos += 1;
    const val = scanner.readValue();
    scanner.skipToEndOfLine();
    if (!val.ok || inArrayTable) continue;

    const fullPath = [...currentSection, ...keyPath];
    if (fullPath[0] !== 'mcp_servers') continue;
    assignNested(root, fullPath, val.value);
  }

  const servers = root.mcp_servers;
  return isPlainRecord(servers) ? servers : safeRecord();
}

function parseCodexTomlSource(source: HostMcpCandidateSource, raw: string): DiscoveredHostMcpEntry[] {
  const servers = parseCodexMcpServersToml(raw);
  const entries: DiscoveredHostMcpEntry[] = [];
  const seen = new Set<string>();
  for (const [name, config] of Object.entries(servers)) {
    const normalized = normalizeServerEntry(source.source, name, config);
    if (normalized === undefined || seen.has(normalized.key)) continue;
    seen.add(normalized.key);
    entries.push(normalized);
  }
  return entries;
}

/**
 * Read-only scan of standard local MCP client configurations (Claude Desktop,
 * Claude CLI, Cursor, Codex CLI, Antigravity/Gemini). Never writes to external
 * files and never includes plaintext env/header values in preview summaries.
 */
export function discoverHostMcpServers(
  options: HostMcpDiscoveryOptions = {}
): readonly DiscoveredHostMcpEntry[] {
  const sources =
    options.sources ?? defaultHostMcpSources(options.homeDirectory, options.platform);
  const entries: DiscoveredHostMcpEntry[] = [];
  const seenKeys = new Set<string>();

  for (const source of sources) {
    const raw = readConfigFileBounded(source.path);
    if (raw === undefined) continue;
    const parsed =
      source.format === 'codex-toml'
        ? parseCodexTomlSource(source, raw)
        : parseJsonSource(source, raw);
    for (const entry of parsed) {
      if (seenKeys.has(entry.key)) continue;
      seenKeys.add(entry.key);
      entries.push(entry);
    }
  }

  entries.sort(
    (left, right) =>
      left.name.localeCompare(right.name, 'en') || left.source.localeCompare(right.source, 'en')
  );
  return entries;
}

export function toDiscoveredHostMcpDto(
  entry: DiscoveredHostMcpEntry,
  existingResourceId?: string
): DiscoveredHostMcpDto {
  return {
    key: entry.key,
    name: entry.name,
    source: entry.source,
    transport: entry.transport,
    summary: entry.summary,
    status: existingResourceId === undefined ? 'new' : 'already_imported',
    importable: entry.importable,
    hasInlineEnv: entry.hasInlineEnv,
    envKeys: entry.envKeys,
    headerKeys: entry.headerKeys,
    ...(entry.skipReason === undefined ? {} : { skipReason: entry.skipReason }),
    ...(existingResourceId === undefined ? {} : { existingResourceId })
  };
}

import { execFile } from 'node:child_process';
import { constants as fsConstants, rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import type { McpServer } from '@botiverse/oar';

import { RuntimeModuleError } from '../errors.js';
import { redactText } from '../event-projection.js';

const execFileAsync = promisify(execFile);

const FORBIDDEN_MCP_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

export type MakeFifoFn = (filePath: string) => Promise<boolean>;

export interface StrictFifoMcpHandoff {
  readonly kind: 'fifo';
  readonly path: string;
  start(): void;
  end(): void;
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

/**
 * Shared POSIX `mkfifo -m 600` implementation used by BOTH preflight probing
 * and actual Claude/Qoder credential handoff so probe and open never diverge
 * on PATH lookup (`R2-02`).
 */
export const defaultMakeFifo: MakeFifoFn = async (filePath: string): Promise<boolean> => {
  if (process.platform === 'win32') return false;
  const existingPath = process.env.PATH ?? '';
  const pathParts = existingPath.split(':').filter(Boolean);
  for (const dir of ['/usr/bin', '/bin']) {
    if (!pathParts.includes(dir)) pathParts.push(dir);
  }
  try {
    await execFileAsync('mkfifo', ['-m', '600', filePath], {
      timeout: 5_000,
      windowsHide: true,
      env: { ...process.env, PATH: pathParts.join(':') }
    });
    return true;
  } catch {
    return false;
  }
};

export async function probeStrictFifoAvailable(
  makeFifo: MakeFifoFn = defaultMakeFifo
): Promise<boolean> {
  if (process.platform === 'win32') return false;
  let dir: string | undefined;
  try {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sidera-fifo-probe-'));
    await fs.chmod(dir, 0o700);
    const fifoPath = path.join(dir, 'probe.fifo');
    const created = await makeFifo(fifoPath);
    if (!created) return false;
    const stats = await fs.lstat(fifoPath);
    return stats.isFIFO();
  } catch {
    return false;
  } finally {
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

function isHttpMcpServer(
  server: McpServer
): server is Extract<McpServer, { readonly type: 'http' }> {
  return 'type' in server && server.type === 'http';
}

export function optionsHasMcpCredentials(servers?: readonly McpServer[]): boolean {
  if (servers === undefined || servers.length === 0) return false;
  for (const server of servers) {
    if (isHttpMcpServer(server)) {
      if (server.origin === 'serveMcpTools') return true;
      if (server.headers !== undefined && Object.keys(server.headers).length > 0) return true;
    } else if (server.env !== undefined && Object.keys(server.env).length > 0) {
      return true;
    }
  }
  return false;
}

export function extractMcpSensitiveValues(servers?: readonly McpServer[]): readonly string[] {
  if (servers === undefined || servers.length === 0) return [];
  const values = new Set<string>();
  const add = (raw: string): void => {
    const trimmed = raw.trim();
    if (trimmed.length >= 4) values.add(trimmed);
    const scheme = /^\s*\S+\s+(.+?)\s*$/u.exec(trimmed);
    if (scheme?.[1] && scheme[1].trim().length >= 4) {
      values.add(scheme[1].trim());
    }
    if (/^[a-z][a-z\d+.-]*:\/\//iu.test(trimmed)) {
      try {
        const parsed = new URL(trimmed);
        if (parsed.password.length >= 4) {
          values.add(parsed.password);
          try {
            const decoded = decodeURIComponent(parsed.password);
            if (decoded.length >= 4) values.add(decoded);
          } catch {
            // Keep raw password registered even if percent-encoding is malformed.
          }
        }
      } catch {
        // Not a valid URL.
      }
    }
  };
  for (const server of servers) {
    if (isHttpMcpServer(server)) {
      if (server.headers) {
        for (const value of Object.values(server.headers)) add(value);
      }
    } else if (server.env) {
      for (const value of Object.values(server.env)) add(value);
    }
  }
  return [...values].sort((left, right) => right.length - left.length);
}

const PROXY_URL_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy'
] as const;

const MIN_STANDALONE_PROXY_SECRET_LENGTH = 3;
const SHORT_ALPHA_SECRET_MAX_LENGTH = 7;
const PROXY_URL_USERINFO_TEST = /(?:https?|socks[45]h?):\/\/[^/\s@"']+@/i;
const PROXY_URL_USERINFO_REPLACE = /(https?|socks[45]h?):\/\/[^/\s@"']+@/gi;
const RAW_URL_USERINFO_CAPTURE = /^[a-z][a-z\d+.-]*:\/\/([^/\s]+)@/iu;

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function redactProxyUrlUserinfo(text: string): string {
  if (!PROXY_URL_USERINFO_TEST.test(text)) return text;
  return text.replace(PROXY_URL_USERINFO_REPLACE, '$1://[redacted]@');
}

/**
 * Extracts sensitive values from proxy URL environment variables (`HTTP_PROXY`,
 * `HTTPS_PROXY`, `ALL_PROXY` and lowercase variants): full URL with userinfo,
 * `userinfo@` fragment, non-empty `password` (raw + decoded, including short
 * passwords `>= 3` chars), and username-only token (when password is empty,
 * raw + decoded, `>= 3` chars).
 */
export function extractProxySensitiveValues(
  env?: Readonly<Record<string, string | null | undefined>>
): readonly string[] {
  if (env === undefined) return [];
  const values = new Set<string>();
  const addStandalone = (raw: string): void => {
    if (raw.length >= MIN_STANDALONE_PROXY_SECRET_LENGTH) {
      values.add(raw);
    }
    try {
      const decoded = decodeURIComponent(raw);
      if (decoded.length >= MIN_STANDALONE_PROXY_SECRET_LENGTH) {
        values.add(decoded);
      }
    } catch {
      // Keep raw value registered even if percent-encoding is malformed.
    }
  };

  for (const key of PROXY_URL_ENV_KEYS) {
    const raw = env[key];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed === '') continue;

    const rawUserinfoMatch = RAW_URL_USERINFO_CAPTURE.exec(trimmed);
    let parsed: URL | undefined;
    try {
      parsed = new URL(trimmed);
    } catch {
      parsed = undefined;
    }

    const hasParsedUserinfo =
      parsed !== undefined && (parsed.username !== '' || parsed.password !== '');
    if (!hasParsedUserinfo && rawUserinfoMatch === null) continue;

    values.add(trimmed);
    if (rawUserinfoMatch?.[1]) {
      values.add(`${rawUserinfoMatch[1]}@`);
    }

    if (hasParsedUserinfo && parsed !== undefined) {
      if (parsed.password !== '') {
        values.add(`${parsed.username}:${parsed.password}@`);
        addStandalone(parsed.password);
      } else if (parsed.username !== '') {
        values.add(`${parsed.username}@`);
        addStandalone(parsed.username);
      }
    } else if (rawUserinfoMatch?.[1]) {
      const userinfo = rawUserinfoMatch[1];
      const colon = userinfo.indexOf(':');
      if (colon >= 0) {
        const password = userinfo.slice(colon + 1);
        if (password !== '') {
          addStandalone(password);
        } else {
          const username = userinfo.slice(0, colon);
          if (username !== '') addStandalone(username);
        }
      } else {
        addStandalone(userinfo);
      }
    }
  }

  const callerToken = env.SIDERA_CALLER_TOKEN;
  if (typeof callerToken === 'string') {
    const trimmedToken = callerToken.trim();
    if (trimmedToken.length >= MIN_STANDALONE_PROXY_SECRET_LENGTH) {
      values.add(trimmedToken);
    }
  }

  return [...values].sort((left, right) => right.length - left.length);
}

interface CompiledSecretMatcher {
  readonly raw: string;
  readonly isShortAlpha: boolean;
  readonly boundaryPattern?: RegExp;
}

interface CompiledSecretSet {
  readonly matchers: readonly CompiledSecretMatcher[];
  readonly replacePattern?: RegExp;
  readonly streamingReplacePattern?: RegExp;
}

const REDACTED_MARKER = '[redacted]';
const PARTIAL_PROXY_URL_TAIL = /(?:https?|socks[45]h?):\/\/[^/\s@"']{0,2048}$/i;

const PROTOCOL_PRESERVED_KEYS = new Set<string>([
  'kind',
  'type',
  'code',
  'status',
  'failure',
  'phase',
  'role',
  'action',
  'direction',
  'result',
  'via',
  'origin',
  'admission',
  'queued',
  'method',
  'credential',
  'metering',
  'option',
  'reasonCode',
  'nativeSessionRef',
  'id',
  'resolvedId',
  'sessionId',
  'inputId',
  'inputIds',
  'messageId',
  'callId',
  'toolCallId',
  'turnId',
  'requestId',
  'compactionId',
  'taskId',
  'spanId',
  'accountId',
  'providerId',
  'modelId',
  'model',
  'provider',
  'effort',
  'effortLevels',
  'defaultEffort',
  'variant',
  'serviceTier',
  'serviceTiers',
  'defaultServiceTier',
  'cursor',
  'seq',
  'sequence',
  'timestamp',
  'occurredAt',
  'createdAt',
  'receivedAt',
  'resetsAt',
  'grantedAt',
  'expiresAt',
  'name',
  'toolName',
  'tool',
  'server',
  'agentPath',
  'parent',
  'child',
  'forkAnchor',
  'responseTo',
  'carries',
  'installedVersion',
  'requiredVersion',
  'source',
  'configured'
]);

const FREEFORM_REDACT_KEYS = new Set<string>([
  'raw',
  'native',
  'args',
  'structuredOutput',
  'input'
]);

const ACCOUNT_USAGE_REASON_CODES = new Set<string>([
  'access_token_expired',
  'not_authenticated',
  'credentials_missing',
  'scope_missing',
  'credentials_rejected',
  'version_unsupported',
  'capability_unavailable',
  'unsupported_installation',
  'unsupported_auth_mode',
  'unsupported_auth_storage',
  'auth_configuration_unavailable',
  'endpoint_unavailable',
  'quota_unavailable'
]);

function isFreeformSubtreeKey(parent: Record<string, unknown>, key: string): boolean {
  return FREEFORM_REDACT_KEYS.has(key) || (parent.type === 'other' && key === 'value');
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isModelInputModalityArray(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => item === 'text' || item === 'image');
}

function shouldPreserveProtocolField(
  parent: Record<string, unknown>,
  key: string,
  value: unknown
): boolean {
  if (PROTOCOL_PRESERVED_KEYS.has(key)) {
    return typeof value === 'string' || isStringArray(value);
  }
  if (key === 'outcome' && typeof value === 'string') {
    return true;
  }
  if (key === 'reason' && typeof value === 'string') {
    if (parent.kind === 'input_dropped') return true;
    if (
      (parent.kind === 'unavailable' ||
        parent.kind === 'reauth_required' ||
        parent.kind === 'unsupported') &&
      ACCOUNT_USAGE_REASON_CODES.has(value)
    ) {
      return true;
    }
    return false;
  }
  if (key === 'input' && typeof parent.id === 'string' && isModelInputModalityArray(value)) {
    return true;
  }
  return false;
}

function buildCombinedReplacePattern(
  matchers: readonly CompiledSecretMatcher[],
  streaming: boolean
): RegExp | undefined {
  if (matchers.length === 0) return undefined;
  const toFragment = (matcher: CompiledSecretMatcher): string => {
    const escaped = escapeRegexLiteral(matcher.raw);
    if (!matcher.isShortAlpha) return escaped;
    return streaming
      ? `(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9]|$)`
      : `(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`;
  };
  const longer: string[] = [];
  const shorterOrEqual: string[] = [];
  for (const matcher of matchers) {
    if (matcher.raw.length > REDACTED_MARKER.length) {
      longer.push(toFragment(matcher));
    } else {
      shorterOrEqual.push(toFragment(matcher));
    }
  }
  const parts = [...longer, escapeRegexLiteral(REDACTED_MARKER), ...shorterOrEqual];
  return new RegExp(parts.join('|'), 'g');
}

function compileSecretSet(secrets: readonly string[]): CompiledSecretSet {
  const matchers: CompiledSecretMatcher[] = orderSecretsDescending(secrets).map((secret) => {
    if (secret.length <= SHORT_ALPHA_SECRET_MAX_LENGTH && /^[A-Za-z]+$/.test(secret)) {
      const escaped = escapeRegexLiteral(secret);
      return {
        raw: secret,
        isShortAlpha: true,
        boundaryPattern: new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, 'g')
      };
    }
    return { raw: secret, isShortAlpha: false };
  });
  return {
    matchers,
    replacePattern: buildCombinedReplacePattern(matchers, false),
    streamingReplacePattern: buildCombinedReplacePattern(matchers, true)
  };
}

function textMatchesSecret(text: string, compiled: CompiledSecretSet): boolean {
  if (PROXY_URL_USERINFO_TEST.test(text)) return true;
  for (const matcher of compiled.matchers) {
    if (matcher.boundaryPattern !== undefined) {
      matcher.boundaryPattern.lastIndex = 0;
      if (matcher.boundaryPattern.test(text)) return true;
    } else if (text.includes(matcher.raw)) {
      return true;
    }
  }
  return false;
}

function orderSecretsDescending(secrets: readonly string[]): readonly string[] {
  const unique = new Set<string>();
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      unique.add(secret);
    }
  }
  return [...unique].sort((left, right) => right.length - left.length);
}

function replaceExactSecrets(
  text: string,
  compiled: CompiledSecretSet,
  streaming = false
): string {
  const pattern = streaming ? compiled.streamingReplacePattern : compiled.replacePattern;
  if (pattern === undefined) {
    return redactProxyUrlUserinfo(text);
  }
  pattern.lastIndex = 0;
  const result = text.replace(pattern, REDACTED_MARKER);
  return redactProxyUrlUserinfo(result);
}

function redactStructuredValue<T>(
  value: T,
  compiled: CompiledSecretSet,
  initialFreeform: boolean
): T {
  const visitedProtocol = new Set<object>();
  const visitedFreeform = new Set<object>();

  const hasMatch = (input: unknown, freeform: boolean): boolean => {
    if (typeof input === 'string') {
      return textMatchesSecret(input, compiled);
    }
    if (input === null || typeof input !== 'object') return false;
    if (
      ArrayBuffer.isView(input) ||
      input instanceof ArrayBuffer ||
      input instanceof Date ||
      input instanceof RegExp
    ) {
      return false;
    }
    const visited = freeform ? visitedFreeform : visitedProtocol;
    if (visited.has(input)) return false;
    visited.add(input);
    if (Array.isArray(input)) {
      return input.some((item) => hasMatch(item, freeform));
    }
    if (input instanceof Error) {
      if (hasMatch(input.message, true)) return true;
      if (typeof input.stack === 'string' && hasMatch(input.stack, true)) return true;
      if ('cause' in input && hasMatch((input as { cause?: unknown }).cause, freeform)) return true;
      const record = input as unknown as Record<string, unknown>;
      for (const key of Object.keys(input)) {
        if (key === 'name' || key === 'message' || key === 'stack' || key === 'cause') continue;
        const entry = record[key];
        if (!freeform && shouldPreserveProtocolField(record, key, entry)) continue;
        if (freeform && hasMatch(key, true)) return true;
        const childFreeform = freeform || isFreeformSubtreeKey(record, key);
        if (hasMatch(entry, childFreeform)) return true;
      }
      return false;
    }
    const proto = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return false;
    const record = input as Record<string, unknown>;
    for (const [key, entry] of Object.entries(record)) {
      if (!freeform && shouldPreserveProtocolField(record, key, entry)) continue;
      if (freeform && hasMatch(key, true)) return true;
      const childFreeform = freeform || isFreeformSubtreeKey(record, key);
      if (hasMatch(entry, childFreeform)) return true;
    }
    return false;
  };

  if (!hasMatch(value, initialFreeform)) return value;

  const clonedProtocol = new WeakMap<object, unknown>();
  const clonedFreeform = new WeakMap<object, unknown>();
  const clone = (input: unknown, freeform: boolean): unknown => {
    if (typeof input === 'string') {
      return replaceExactSecrets(input, compiled);
    }
    if (input === null || typeof input !== 'object') return input;
    if (
      ArrayBuffer.isView(input) ||
      input instanceof ArrayBuffer ||
      input instanceof Date ||
      input instanceof RegExp
    ) {
      return input;
    }
    const cloned = freeform ? clonedFreeform : clonedProtocol;
    if (cloned.has(input)) return cloned.get(input);
    if (Array.isArray(input)) {
      const out: unknown[] = [];
      cloned.set(input, out);
      for (const item of input) {
        out.push(clone(item, freeform));
      }
      return out;
    }
    if (input instanceof Error) {
      const cleanMessage = replaceExactSecrets(input.message, compiled);
      const out =
        input instanceof RuntimeModuleError
          ? new RuntimeModuleError(
              input.code,
              cleanMessage,
              input.reasonCode,
              input.nativeSessionRef
            )
          : new Error(cleanMessage);
      if (!(input instanceof RuntimeModuleError)) {
        out.name = input.name;
      }
      cloned.set(input, out);
      if (typeof input.stack === 'string') {
        out.stack = replaceExactSecrets(input.stack, compiled);
      }
      if ('cause' in input && (input as { cause?: unknown }).cause !== undefined) {
        (out as { cause?: unknown }).cause = clone((input as { cause?: unknown }).cause, freeform);
      }
      const record = input as unknown as Record<string, unknown>;
      for (const key of Object.keys(input)) {
        if (key === 'name' || key === 'message' || key === 'stack' || key === 'cause') continue;
        const entry = record[key];
        if (!freeform && shouldPreserveProtocolField(record, key, entry)) {
          (out as unknown as Record<string, unknown>)[key] = entry;
          continue;
        }
        const cleanKey = freeform ? replaceExactSecrets(key, compiled) : key;
        const childFreeform = freeform || isFreeformSubtreeKey(record, key);
        (out as unknown as Record<string, unknown>)[cleanKey] = clone(entry, childFreeform);
      }
      return out;
    }
    const proto = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return input;
    const out: Record<string, unknown> = proto === null ? Object.create(null) : {};
    cloned.set(input, out);
    const record = input as Record<string, unknown>;
    for (const [key, entry] of Object.entries(record)) {
      if (!freeform && shouldPreserveProtocolField(record, key, entry)) {
        out[key] = entry;
        continue;
      }
      const cleanKey = freeform ? replaceExactSecrets(key, compiled) : key;
      const childFreeform = freeform || isFreeformSubtreeKey(record, key);
      out[cleanKey] = clone(entry, childFreeform);
    }
    return out;
  };

  return clone(value, initialFreeform) as T;
}

/**
 * R3-01 / RUX-4A-02: Recursively redacts exact non-empty secret values (longest first -> `'[redacted]'`)
 * and proxy URL userinfo patterns across strings, arrays, plain objects, and `Error` instances while
 * preserving original references when no secret is present and skipping cyclic back-edges and immutable
 * binary/built-in objects (such as `Uint8Array`, `ArrayBuffer`, `Date`, `RegExp`).
 */
export function redactValueWithSecrets<T>(value: T, secrets: readonly string[]): T {
  return redactStructuredValue(value, compileSecretSet(secrets), true);
}

/**
 * RUX-4A-04: Protocol-aware redaction for OAR events, records, control outcomes,
 * and status snapshots. Preserves protocol discriminators, control codes, statuses,
 * and correlation IDs verbatim while redacting diagnostic text, public text, URLs,
 * and free-form payload subtrees (`raw`, `native`, `args`, `structuredOutput`, tool `input`).
 */
export function redactProtocolValueWithSecrets<T>(value: T, secrets: readonly string[]): T {
  return redactStructuredValue(value, compileSecretSet(secrets), false);
}

export interface StreamingTextSecretRedactor {
  push(delta: string): string;
  flush(): string;
}

export interface CompiledProtocolSecretRedactor {
  readonly keepTail: number;
  createStreamingTextRedactor(): StreamingTextSecretRedactor;
  redactProtocolValue<T>(value: T): T;
  redactError(error: unknown): unknown;
}

interface RawSecretMatch {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

function findNextRawSecretMatch(
  haystack: string,
  fromIndex: number,
  compiled: CompiledSecretSet,
  final: boolean
): RawSecretMatch | undefined {
  let best: RawSecretMatch | undefined;
  const secretPattern = final ? compiled.replacePattern : compiled.streamingReplacePattern;
  if (secretPattern !== undefined) {
    secretPattern.lastIndex = fromIndex;
    const match = secretPattern.exec(haystack);
    if (match !== null) {
      best = {
        start: match.index,
        end: match.index + match[0].length,
        replacement: REDACTED_MARKER
      };
    }
  }
  PROXY_URL_USERINFO_REPLACE.lastIndex = fromIndex;
  const urlMatch = PROXY_URL_USERINFO_REPLACE.exec(haystack);
  if (urlMatch !== null) {
    const candidate: RawSecretMatch = {
      start: urlMatch.index,
      end: urlMatch.index + urlMatch[0].length,
      replacement: `${urlMatch[1]}://${REDACTED_MARKER}@`
    };
    if (
      best === undefined ||
      candidate.start < best.start ||
      (candidate.start === best.start && candidate.end > best.end)
    ) {
      best = candidate;
    }
  }
  return best;
}

function createStreamingTextSecretRedactor(
  compiled: CompiledSecretSet,
  keepTail: number
): StreamingTextSecretRedactor {
  let pendingRaw = '';
  let prevRawChar = '';

  const consume = (final: boolean): string => {
    if (pendingRaw === '') return '';
    let safeLimit = final ? pendingRaw.length : pendingRaw.length - keepTail;
    if (!final) {
      const partialUrl = PARTIAL_PROXY_URL_TAIL.exec(pendingRaw);
      if (partialUrl !== null && partialUrl.index < safeLimit) {
        safeLimit = partialUrl.index;
      }
      if (safeLimit <= 0) return '';
    }

    const offset = prevRawChar.length;
    const haystack = offset === 0 ? pendingRaw : `${prevRawChar}${pendingRaw}`;
    let rawPos = 0;
    let out = '';

    while (rawPos < safeLimit) {
      const match = findNextRawSecretMatch(haystack, offset + rawPos, compiled, final);
      if (match === undefined) break;
      const matchStart = match.start - offset;
      const matchEnd = match.end - offset;
      if (!final && matchStart >= safeLimit) break;
      if (matchStart > rawPos) {
        out += pendingRaw.slice(rawPos, matchStart);
      }
      out += match.replacement;
      rawPos = matchEnd;
      prevRawChar = match.replacement[match.replacement.length - 1] ?? '';
    }

    if (final) {
      if (rawPos < pendingRaw.length) {
        out += pendingRaw.slice(rawPos);
        prevRawChar = pendingRaw[pendingRaw.length - 1] ?? prevRawChar;
      }
      pendingRaw = '';
      return out;
    }

    if (rawPos < safeLimit) {
      let emitEnd = safeLimit;
      if (emitEnd > rawPos && emitEnd < pendingRaw.length) {
        const prevCode = pendingRaw.charCodeAt(emitEnd - 1);
        if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
          emitEnd -= 1;
        }
      }
      if (emitEnd > rawPos) {
        out += pendingRaw.slice(rawPos, emitEnd);
        prevRawChar = pendingRaw[emitEnd - 1] ?? prevRawChar;
        rawPos = emitEnd;
      }
    }
    pendingRaw = pendingRaw.slice(rawPos);
    return out;
  };

  return {
    push(delta: string): string {
      if (delta === '') return '';
      pendingRaw += delta;
      return consume(false);
    },
    flush(): string {
      return consume(true);
    }
  };
}

export function createProtocolSecretRedactor(
  secrets: readonly string[]
): CompiledProtocolSecretRedactor {
  const compiled = compileSecretSet(secrets);
  let maxSecretLen = 0;
  let maxShortAlphaLen = 0;
  for (const matcher of compiled.matchers) {
    if (matcher.raw.length > maxSecretLen) maxSecretLen = matcher.raw.length;
    if (matcher.isShortAlpha && matcher.raw.length > maxShortAlphaLen) {
      maxShortAlphaLen = matcher.raw.length;
    }
  }
  const keepTail =
    maxSecretLen === 0
      ? 0
      : Math.max(maxSecretLen - 1, maxShortAlphaLen > 0 ? maxShortAlphaLen + 1 : 0);

  return {
    keepTail,
    createStreamingTextRedactor: () => createStreamingTextSecretRedactor(compiled, keepTail),
    redactProtocolValue: <T>(value: T): T => redactStructuredValue(value, compiled, false),
    redactError: (error: unknown): unknown => redactErrorWithCompiledSet(error, compiled)
  };
}

export function redactSensitiveStrings(text: string, secrets: readonly string[]): string {
  const compiled = compileSecretSet(secrets);
  return redactText(replaceExactSecrets(text, compiled));
}

function redactErrorWithCompiledSet(
  error: unknown,
  compiled: CompiledSecretSet
): unknown {
  const exactRedacted = redactStructuredValue(error, compiled, false);
  if (!(exactRedacted instanceof Error)) return exactRedacted;
  const cleanMessage = redactText(replaceExactSecrets(exactRedacted.message, compiled));
  const cleanStack =
    typeof exactRedacted.stack === 'string'
      ? redactText(replaceExactSecrets(exactRedacted.stack, compiled))
      : undefined;
  if (cleanMessage === exactRedacted.message && cleanStack === exactRedacted.stack) {
    return exactRedacted;
  }
  const replacement =
    exactRedacted instanceof RuntimeModuleError
      ? new RuntimeModuleError(
          exactRedacted.code,
          cleanMessage,
          exactRedacted.reasonCode,
          exactRedacted.nativeSessionRef
        )
      : new Error(cleanMessage);
  if (!(exactRedacted instanceof RuntimeModuleError)) {
    replacement.name = exactRedacted.name;
  }
  if (cleanStack !== undefined) {
    replacement.stack = cleanStack;
  }
  if ('cause' in exactRedacted && (exactRedacted as { cause?: unknown }).cause !== undefined) {
    (replacement as { cause?: unknown }).cause = redactErrorWithCompiledSet(
      (exactRedacted as { cause?: unknown }).cause,
      compiled
    );
  }
  for (const key of Object.keys(exactRedacted)) {
    if (key === 'name' || key === 'message' || key === 'stack' || key === 'cause') continue;
    (replacement as unknown as Record<string, unknown>)[key] = (
      exactRedacted as unknown as Record<string, unknown>
    )[key];
  }
  return replacement;
}

export function redactErrorWithSecrets(error: unknown, secrets: readonly string[]): unknown {
  return redactErrorWithCompiledSet(error, compileSecretSet(secrets));
}

function buildClaudeOrQoderMcpDocument(servers: readonly McpServer[]): string {
  const seen = new Set<string>();
  const entries: Record<string, unknown> = {};
  for (const server of servers) {
    const name = server.name.trim();
    if (name === '' || FORBIDDEN_MCP_NAMES.has(name) || seen.has(name)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Invalid or duplicate MCP server name.',
        'mcp_config_invalid'
      );
    }
    seen.add(name);
    if (isHttpMcpServer(server)) {
      entries[name] = {
        type: 'http',
        url: server.url,
        ...(server.headers === undefined ? {} : { headers: server.headers })
      };
    } else {
      entries[name] = {
        type: 'stdio',
        command: server.command,
        args: [...(server.args ?? [])],
        ...(server.env === undefined ? {} : { env: server.env })
      };
    }
  }
  return JSON.stringify({ mcpServers: entries });
}

async function openWhenRead(
  filePath: string,
  stopped: () => boolean
): Promise<fs.FileHandle | undefined> {
  let wait = 5;
  while (!stopped()) {
    try {
      return await fs.open(filePath, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK);
    } catch (error) {
      if (errorCode(error) !== 'ENXIO') {
        throw error;
      }
    }
    await delay(wait, undefined, { ref: false });
    wait = Math.min(wait * 2, 100);
  }
  return undefined;
}

async function writeAllToFifo(
  handle: fs.FileHandle,
  content: Buffer,
  stopped: () => boolean
): Promise<void> {
  let rest = content;
  while (rest.length > 0 && !stopped()) {
    try {
      const { bytesWritten } = await handle.write(rest);
      rest = rest.subarray(bytesWritten);
    } catch (error) {
      if (errorCode(error) !== 'EAGAIN') {
        throw error;
      }
      await delay(5, undefined, { ref: false });
    }
  }
}

/**
 * Zero-regular-file-fallback FIFO handoff for Claude/Qoder `--mcp-config` (`R2-02`).
 * Never calls `fs.writeFile`; if POSIX FIFO creation fails or `lstat().isFIFO()`
 * is false, removes the empty temp directory and throws `mcp_credentials_unsupported`.
 */
export async function createStrictFifoMcpHandoff(
  kind: 'claude' | 'qoder',
  servers: readonly McpServer[],
  options: { readonly makeFifo?: MakeFifoFn } = {}
): Promise<StrictFifoMcpHandoff> {
  const payload = buildClaudeOrQoderMcpDocument(servers);
  const makeFifo = options.makeFifo ?? defaultMakeFifo;

  if (process.platform === 'win32') {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `Strict FIFO handoff is required for MCP credentials on ${kind}; regular file fallback is prohibited.`,
      'mcp_credentials_unsupported'
    );
  }

  const prefix = kind === 'claude' ? 'sidera-claude-mcp-' : 'sidera-qoder-mcp-';
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const fifoPath = path.join(dir, 'mcp.json');
  try {
    await fs.chmod(dir, 0o700);
    const created = await makeFifo(fifoPath);
    if (!created) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Failed to create POSIX FIFO for ${kind} MCP config; regular file fallback is prohibited.`,
        'mcp_credentials_unsupported'
      );
    }
    const stats = await fs.lstat(fifoPath);
    if (!stats.isFIFO()) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Refusing non-FIFO MCP config path for ${kind}; regular file fallback is prohibited.`,
        'mcp_credentials_unsupported'
      );
    }
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    if (error instanceof RuntimeModuleError) throw error;
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `Failed to verify POSIX FIFO for ${kind} MCP config; regular file fallback is prohibited.`,
      'mcp_credentials_unsupported'
    );
  }

  let ended = false;
  let started = false;
  const stopped = (): boolean => ended;
  const end = (): void => {
    if (ended) return;
    ended = true;
    rmSync(dir, { recursive: true, force: true });
  };

  return {
    kind: 'fifo',
    path: fifoPath,
    start(): void {
      if (started || ended) return;
      started = true;
      void (async () => {
        try {
          const handle = await openWhenRead(fifoPath, stopped);
          if (handle === undefined) return;
          try {
            await writeAllToFifo(handle, Buffer.from(payload, 'utf8'), stopped);
          } finally {
            await handle.close().catch(() => undefined);
          }
        } catch {
          // Child closed early or exited; directory cleanup still runs in finally.
        } finally {
          end();
        }
      })();
    },
    end
  };
}

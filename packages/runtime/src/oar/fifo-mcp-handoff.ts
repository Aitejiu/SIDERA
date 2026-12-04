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
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-fifo-probe-'));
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

  return [...values].sort((left, right) => right.length - left.length);
}

interface CompiledSecretMatcher {
  readonly raw: string;
  readonly boundaryPattern?: RegExp;
}

function compileSecretMatchers(secrets: readonly string[]): readonly CompiledSecretMatcher[] {
  return orderSecretsDescending(secrets).map((secret) => {
    if (secret.length <= SHORT_ALPHA_SECRET_MAX_LENGTH && /^[A-Za-z]+$/.test(secret)) {
      return {
        raw: secret,
        boundaryPattern: new RegExp(
          `(?<![A-Za-z0-9])${escapeRegexLiteral(secret)}(?![A-Za-z0-9])`,
          'g'
        )
      };
    }
    return { raw: secret };
  });
}

function textMatchesSecret(text: string, matchers: readonly CompiledSecretMatcher[]): boolean {
  if (PROXY_URL_USERINFO_TEST.test(text)) return true;
  for (const matcher of matchers) {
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

function replaceExactSecrets(text: string, matchers: readonly CompiledSecretMatcher[]): string {
  let result = text;
  for (const matcher of matchers) {
    if (matcher.boundaryPattern !== undefined) {
      matcher.boundaryPattern.lastIndex = 0;
      result = result.replace(matcher.boundaryPattern, '[redacted]');
    } else if (result.includes(matcher.raw)) {
      result = result.split(matcher.raw).join('[redacted]');
    }
  }
  return redactProxyUrlUserinfo(result);
}

/**
 * R3-01 / RUX-4A-02: Recursively redacts exact non-empty secret values (longest first -> `'[redacted]'`)
 * and proxy URL userinfo patterns across strings, arrays, plain objects, and `Error` instances while
 * preserving original references when no secret is present and skipping cyclic back-edges and immutable
 * binary/built-in objects (such as `Uint8Array`, `ArrayBuffer`, `Date`, `RegExp`).
 */
export function redactValueWithSecrets<T>(value: T, secrets: readonly string[]): T {
  const matchers = compileSecretMatchers(secrets);

  const hasMatch = (input: unknown, visited: Set<object>): boolean => {
    if (typeof input === 'string') {
      return textMatchesSecret(input, matchers);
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
    if (visited.has(input)) return false;
    visited.add(input);
    if (Array.isArray(input)) {
      return input.some((item) => hasMatch(item, visited));
    }
    if (input instanceof Error) {
      if (hasMatch(input.message, visited)) return true;
      if (typeof input.stack === 'string' && hasMatch(input.stack, visited)) return true;
      if ('cause' in input && hasMatch((input as { cause?: unknown }).cause, visited)) return true;
      for (const key of Object.keys(input)) {
        if (hasMatch(key, visited) || hasMatch((input as unknown as Record<string, unknown>)[key], visited)) {
          return true;
        }
      }
      return false;
    }
    const proto = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return false;
    for (const [key, entry] of Object.entries(input)) {
      if (hasMatch(key, visited) || hasMatch(entry, visited)) return true;
    }
    return false;
  };

  if (!hasMatch(value, new Set())) return value;

  const cloned = new WeakMap<object, unknown>();
  const clone = (input: unknown): unknown => {
    if (typeof input === 'string') {
      return replaceExactSecrets(input, matchers);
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
    if (cloned.has(input)) return cloned.get(input);
    if (Array.isArray(input)) {
      const out: unknown[] = [];
      cloned.set(input, out);
      for (const item of input) {
        out.push(clone(item));
      }
      return out;
    }
    if (input instanceof Error) {
      const cleanMessage = replaceExactSecrets(input.message, matchers);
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
        out.stack = replaceExactSecrets(input.stack, matchers);
      }
      if ('cause' in input && (input as { cause?: unknown }).cause !== undefined) {
        (out as { cause?: unknown }).cause = clone((input as { cause?: unknown }).cause);
      }
      for (const key of Object.keys(input)) {
        if (key === 'name' || key === 'message' || key === 'stack' || key === 'cause') continue;
        const cleanKey = replaceExactSecrets(key, matchers);
        (out as unknown as Record<string, unknown>)[cleanKey] = clone(
          (input as unknown as Record<string, unknown>)[key]
        );
      }
      return out;
    }
    const proto = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return input;
    const out: Record<string, unknown> = proto === null ? Object.create(null) : {};
    cloned.set(input, out);
    for (const [key, entry] of Object.entries(input)) {
      out[replaceExactSecrets(key, matchers)] = clone(entry);
    }
    return out;
  };

  return clone(value) as T;
}

export function redactSensitiveStrings(text: string, secrets: readonly string[]): string {
  const matchers = compileSecretMatchers(secrets);
  return redactText(replaceExactSecrets(text, matchers));
}

export function redactErrorWithSecrets(error: unknown, secrets: readonly string[]): unknown {
  const exactRedacted = redactValueWithSecrets(error, secrets);
  if (!(exactRedacted instanceof Error)) return exactRedacted;
  const cleanMessage = redactSensitiveStrings(exactRedacted.message, secrets);
  const cleanStack =
    typeof exactRedacted.stack === 'string'
      ? redactSensitiveStrings(exactRedacted.stack, secrets)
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
    (replacement as { cause?: unknown }).cause = redactErrorWithSecrets(
      (exactRedacted as { cause?: unknown }).cause,
      secrets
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

  const prefix = kind === 'claude' ? 'workbench-claude-mcp-' : 'workbench-qoder-mcp-';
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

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

function orderSecretsDescending(secrets: readonly string[]): readonly string[] {
  const unique = new Set<string>();
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      unique.add(secret);
    }
  }
  return [...unique].sort((left, right) => right.length - left.length);
}

function replaceExactSecrets(text: string, orderedSecrets: readonly string[]): string {
  let result = text;
  for (const secret of orderedSecrets) {
    if (result.includes(secret)) {
      result = result.split(secret).join('[redacted]');
    }
  }
  return result;
}

/**
 * R3-01: Recursively redacts exact non-empty secret values (longest first -> `'[redacted]'`)
 * across strings, arrays, plain objects, and `Error` instances while preserving original
 * references when no secret is present and skipping cyclic back-edges and immutable
 * binary/built-in objects (such as `Uint8Array`, `ArrayBuffer`, `Date`, `RegExp`).
 */
export function redactValueWithSecrets<T>(value: T, secrets: readonly string[]): T {
  const ordered = orderSecretsDescending(secrets);
  if (ordered.length === 0) return value;

  const hasMatch = (input: unknown, visited: Set<object>): boolean => {
    if (typeof input === 'string') {
      return ordered.some((secret) => input.includes(secret));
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
      return replaceExactSecrets(input, ordered);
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
      const cleanMessage = replaceExactSecrets(input.message, ordered);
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
        out.stack = replaceExactSecrets(input.stack, ordered);
      }
      if ('cause' in input && (input as { cause?: unknown }).cause !== undefined) {
        (out as { cause?: unknown }).cause = clone((input as { cause?: unknown }).cause);
      }
      for (const key of Object.keys(input)) {
        if (key === 'name' || key === 'message' || key === 'stack' || key === 'cause') continue;
        const cleanKey = replaceExactSecrets(key, ordered);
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
      out[replaceExactSecrets(key, ordered)] = clone(entry);
    }
    return out;
  };

  return clone(value) as T;
}

export function redactSensitiveStrings(text: string, secrets: readonly string[]): string {
  const ordered = orderSecretsDescending(secrets);
  return redactText(replaceExactSecrets(text, ordered));
}

export function redactErrorWithSecrets(error: unknown, secrets: readonly string[]): unknown {
  if (secrets.length === 0) return error;
  const exactRedacted = redactValueWithSecrets(error, secrets);
  if (!(exactRedacted instanceof Error)) return exactRedacted;
  const cleanMessage = redactSensitiveStrings(exactRedacted.message, secrets);
  if (cleanMessage === exactRedacted.message) return exactRedacted;
  if (exactRedacted instanceof RuntimeModuleError) {
    return new RuntimeModuleError(
      exactRedacted.code,
      cleanMessage,
      exactRedacted.reasonCode,
      exactRedacted.nativeSessionRef
    );
  }
  const replacement = new Error(cleanMessage);
  replacement.name = exactRedacted.name;
  if (typeof exactRedacted.stack === 'string') {
    replacement.stack = redactSensitiveStrings(exactRedacted.stack, secrets);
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

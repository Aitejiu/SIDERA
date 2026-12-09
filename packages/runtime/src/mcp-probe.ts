import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

import { trustedNodeProbeEnvironment } from './host-node-path.js';
import type { McpDefinition, McpValue } from './resource-content.js';

export interface McpProbedTool {
  readonly name: string;
  readonly description?: string;
}

export interface McpProbeResult {
  readonly ok: boolean;
  readonly transport: 'stdio' | 'http';
  readonly latencyMs: number;
  readonly protocolVersion?: string;
  readonly serverInfo?: { readonly name: string; readonly version?: string };
  readonly tools: readonly McpProbedTool[];
  readonly error?: { readonly code: string; readonly message: string };
}

export interface ProbeMcpServerOptions {
  readonly definition: McpDefinition;
  readonly secrets?: ReadonlyMap<string, string>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 30_000;
const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
const MAX_STDERR_BYTES = 4 * 1024;
const MAX_TOOLS = 500;
const MAX_TOOL_PAGES = 5;
const PROTOCOL_VERSION = '2025-03-26';

function clampTimeout(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_TIMEOUT_MS;
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.floor(value)));
}

function redactSecrets(text: string, secrets: ReadonlyMap<string, string>): string {
  const values = [...secrets.values()]
    .filter((value) => value.length > 0)
    .sort((left, right) => right.length - left.length);
  let redacted = text;
  for (const value of values) {
    redacted = redacted.split(value).join('[REDACTED]');
  }
  return redacted;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class ProbeResponseTooLarge extends Error {
  constructor() {
    super('response_too_large');
    this.name = 'ProbeResponseTooLarge';
  }
}

function errorResult(
  transport: 'stdio' | 'http',
  latencyMs: number,
  code: string,
  message: string,
  secrets: ReadonlyMap<string, string>
): McpProbeResult {
  return {
    ok: false,
    transport,
    latencyMs,
    tools: [],
    error: { code, message: redactSecrets(message, secrets) }
  };
}

function resolvedValue(value: McpValue, secrets: ReadonlyMap<string, string>): string | undefined {
  return value.kind === 'literal' ? value.value : secrets.get(value.credentialId);
}

function stdioEnvironment(
  definition: Extract<McpDefinition, { transport: 'stdio' }>,
  secrets: ReadonlyMap<string, string>
): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {
    ...trustedNodeProbeEnvironment(),
    ...(process.env.USER === undefined ? {} : { USER: process.env.USER }),
    ...(process.env.HTTPS_PROXY === undefined ? {} : { HTTPS_PROXY: process.env.HTTPS_PROXY }),
    ...(process.env.HTTP_PROXY === undefined ? {} : { HTTP_PROXY: process.env.HTTP_PROXY }),
    ...(process.env.ALL_PROXY === undefined ? {} : { ALL_PROXY: process.env.ALL_PROXY }),
    ...(process.env.NO_PROXY === undefined ? {} : { NO_PROXY: process.env.NO_PROXY }),
    ...(process.env.NPM_CONFIG_CACHE === undefined
      ? {}
      : { NPM_CONFIG_CACHE: process.env.NPM_CONFIG_CACHE })
  };
  for (const [key, value] of Object.entries(definition.environment ?? {})) {
    const resolved = resolvedValue(value, secrets);
    if (resolved !== undefined) base[key] = resolved;
  }
  return base;
}

interface JsonRpcResponse {
  readonly id?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly message?: unknown; readonly code?: unknown };
}

function framePayloads(buffer: Buffer): { readonly rest: Buffer; readonly payloads: string[] } {
  const payloads: string[] = [];
  let rest = buffer;
  for (;;) {
    if (rest.length === 0) break;
    const prefix = rest.subarray(0, Math.min(rest.length, 15)).toString('utf8').toLowerCase();
    if (prefix.startsWith('content-length:')) {
      const crlfEnd = rest.indexOf('\r\n\r\n');
      const lfEnd = rest.indexOf('\n\n');
      const useCrlf = crlfEnd >= 0 && (lfEnd < 0 || crlfEnd <= lfEnd);
      const headerEnd = useCrlf ? crlfEnd : lfEnd;
      const separatorLength = useCrlf ? 4 : 2;
      if (headerEnd < 0) break;
      const header = rest.subarray(0, headerEnd).toString('utf8');
      const match = /^content-length:\s*(\d+)$/im.exec(header);
      if (match === null) {
        rest = rest.subarray(headerEnd + separatorLength);
        continue;
      }
      const length = Number(match[1]);
      const bodyStart = headerEnd + separatorLength;
      if (rest.length < bodyStart + length) break;
      payloads.push(rest.subarray(bodyStart, bodyStart + length).toString('utf8'));
      rest = rest.subarray(bodyStart + length);
      continue;
    }
    const newline = rest.indexOf('\n');
    if (newline < 0) break;
    const line = rest.subarray(0, newline).toString('utf8').trim();
    rest = rest.subarray(newline + 1);
    if (line !== '') payloads.push(line);
  }
  return { rest, payloads };
}

function decodeResponse(payload: string): JsonRpcResponse | undefined {
  if (!payload.trim().startsWith('{')) return undefined;
  try {
    const value = JSON.parse(payload) as unknown;
    return typeof value === 'object' && value !== null ? (value as JsonRpcResponse) : undefined;
  } catch {
    return undefined;
  }
}

interface StdioSession {
  readonly child: ChildProcessWithoutNullStreams;
  readonly request: (id: number, method: string, params?: unknown) => Promise<unknown>;
  readonly notify: (method: string, params?: unknown) => void;
  readonly failure: Promise<never>;
  readonly stderrTail: () => string;
  readonly close: () => Promise<void>;
}

function startStdioSession(
  definition: Extract<McpDefinition, { transport: 'stdio' }>,
  secrets: ReadonlyMap<string, string>,
  signal: AbortSignal
): StdioSession {
  const child = spawn(definition.command[0]!, definition.command.slice(1), {
    cwd: definition.cwd,
    env: stdioEnvironment(definition, secrets),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32'
  });
  let buffer: Buffer = Buffer.alloc(0);
  let stderr = '';
  let failureReject!: (error: Error) => void;
  const failure = new Promise<never>((_, reject) => {
    failureReject = reject;
  });
  failure.catch(() => undefined);
  const pending = new Map<
    number,
    { readonly resolve: (value: unknown) => void; readonly reject: (error: Error) => void }
  >();
  let closed = false;
  let closeResolve!: () => void;
  const closePromise = new Promise<void>((resolve) => {
    closeResolve = resolve;
  });

  const fail = (error: Error): void => {
    if (closed) return;
    failureReject(error);
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  };
  const onAbort = () => fail(new Error('aborted'));
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  const onStreamError = (error: Error) => {
    if (!closed) fail(error);
  };
  child.stdin.on('error', onStreamError);
  child.stdout.on('error', onStreamError);
  child.stderr.on('error', onStreamError);
  child.once('error', (error) => fail(error));
  child.once('close', () => {
    closed = true;
    closeResolve();
    if (pending.size > 0) {
      for (const entry of pending.values()) entry.reject(new Error('process_exit'));
      pending.clear();
    }
  });
  child.stdout.on('data', (chunk: Buffer) => {
    if (buffer.length + chunk.length > MAX_STDOUT_BYTES) {
      fail(new Error('stdout limit exceeded'));
      return;
    }
    buffer = Buffer.concat([buffer, chunk]);
    const framed = framePayloads(buffer);
    buffer = framed.rest;
    for (const payload of framed.payloads) {
      const response = decodeResponse(payload);
      if (response === undefined || typeof response.id !== 'number') continue;
      const entry = pending.get(response.id);
      if (entry === undefined) continue;
      pending.delete(response.id);
      if (response.error !== undefined) {
        const message =
          typeof response.error.message === 'string'
            ? response.error.message
            : 'JSON-RPC error';
        entry.reject(new Error(message));
      } else {
        entry.resolve(response.result);
      }
    }
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-MAX_STDERR_BYTES);
  });

  const send = (payload: string): void => {
    if (closed || !child.stdin.writable || child.stdin.destroyed) {
      fail(new Error('process_exit'));
      return;
    }
    try {
      child.stdin.write(payload, (error) => {
        if (error !== null && error !== undefined) fail(error);
      });
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  };
  const request = (id: number, method: string, params?: unknown): Promise<unknown> => {
    if (closed) return Promise.reject(new Error('process_exit'));
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      ...(params === undefined ? {} : { params })
    });
    const promise = new Promise<unknown>((resolve, reject) => {
      pending.set(id, { resolve, reject });
    });
    send(`${payload}\n`);
    return Promise.race([promise, failure]);
  };
  const notify = (method: string, params?: unknown): void => {
    if (closed) return;
    send(
      `${JSON.stringify({
        jsonrpc: '2.0',
        method,
        ...(params === undefined ? {} : { params })
      })}\n`
    );
  };
  const close = async (): Promise<void> => {
    signal.removeEventListener('abort', onAbort);
    try {
      child.stdin.end();
    } catch {
      // Ignore already-closed streams.
    }
    try {
      child.stdout.destroy();
      child.stderr.destroy();
    } catch {
      // Ignore already-destroyed streams.
    }
    if (
      child.pid === undefined ||
      child.exitCode !== null ||
      child.signalCode !== null
    ) {
      return;
    }
    if (process.platform !== 'win32') {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The process group may already be gone.
      }
    }
    try {
      child.kill('SIGKILL');
    } catch {
      // The child may already be gone.
    }
    await Promise.race([
      closePromise,
      new Promise<void>((resolve) => setTimeout(resolve, 500).unref())
    ]);
  };

  return {
    child,
    request,
    notify,
    failure,
    stderrTail: () => stderr,
    close
  };
}

function projectTools(value: unknown, secrets: ReadonlyMap<string, string>): McpProbedTool[] {
  if (typeof value !== 'object' || value === null) return [];
  const tools = (value as { tools?: unknown }).tools;
  if (!Array.isArray(tools)) return [];
  const result: McpProbedTool[] = [];
  for (const item of tools.slice(0, MAX_TOOLS)) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.name !== 'string' || record.name.trim() === '') continue;
    result.push({
      name: redactSecrets(record.name, secrets),
      ...(typeof record.description === 'string'
        ? { description: redactSecrets(record.description, secrets) }
        : {})
    });
  }
  return result;
}

async function probeStdio(
  definition: Extract<McpDefinition, { transport: 'stdio' }>,
  secrets: ReadonlyMap<string, string>,
  signal: AbortSignal
): Promise<Omit<McpProbeResult, 'latencyMs'>> {
  const session = startStdioSession(definition, secrets, signal);
  try {
    const initialized = (await session.request(1, 'initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'sidera-mcp-probe', version: '1.0.0' }
    })) as Record<string, unknown> | undefined;
    session.notify('notifications/initialized');
    const tools: McpProbedTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES && tools.length < MAX_TOOLS; page += 1) {
      const result = await session.request(
        2 + page,
        'tools/list',
        cursor === undefined ? {} : { cursor }
      );
      tools.push(...projectTools(result, secrets));
      const next = (result as { nextCursor?: unknown } | undefined)?.nextCursor;
      if (typeof next !== 'string' || next === '') break;
      cursor = next;
    }
    const protocolVersion =
      typeof initialized?.protocolVersion === 'string'
        ? redactSecrets(initialized.protocolVersion, secrets)
        : undefined;
    const serverInfo = (() => {
      const info = initialized?.serverInfo;
      if (typeof info !== 'object' || info === null) return undefined;
      const record = info as Record<string, unknown>;
      if (typeof record.name !== 'string') return undefined;
      return {
        name: redactSecrets(record.name, secrets),
        ...(typeof record.version === 'string'
          ? { version: redactSecrets(record.version, secrets) }
          : {})
      };
    })();
    return {
      ok: true,
      transport: 'stdio',
      ...(protocolVersion === undefined ? {} : { protocolVersion }),
      ...(serverInfo === undefined ? {} : { serverInfo }),
      tools: tools.slice(0, MAX_TOOLS)
    };
  } catch (error) {
    const tail = session.stderrTail().trim();
    const raw = error instanceof Error ? error.message : String(error);
    const message = /ENOENT/.test(raw)
      ? `找不到可执行命令「${definition.command[0] ?? ''}」，请检查命令是否已安装或在 PATH 中。${
          tail === '' ? '' : `\nstderr: ${tail}`
        }`
      : `${raw}${tail === '' ? '' : `\nstderr: ${tail}`}`;
    return {
      ...errorResult(
        'stdio',
        0,
        signal.aborted ? 'aborted' : 'probe_failed',
        message,
        secrets
      ),
      latencyMs: 0
    } as Omit<McpProbeResult, 'latencyMs'>;
  } finally {
    await session.close();
  }
}

async function readBoundedBody(response: Response, limit = MAX_STDOUT_BYTES): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) return '';
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      totalBytes += value.byteLength;
      if (totalBytes > limit) {
        await reader.cancel().catch(() => undefined);
        throw new ProbeResponseTooLarge();
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

function responsePayloads(text: string): string[] {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return [trimmed];
  return trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trim())
    .filter((line) => line.length > 0);
}

function jsonRpcResponse(payloads: readonly string[], id: number): JsonRpcResponse | undefined {
  for (const payload of payloads) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload) as unknown;
    } catch {
      continue;
    }
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item === 'object' && item !== null && (item as JsonRpcResponse).id === id) {
          return item as JsonRpcResponse;
        }
      }
      continue;
    }
    const decoded = decodeResponse(payload);
    if (decoded !== undefined && decoded.id === id) return decoded;
  }
  return undefined;
}

function headersFor(
  definition: Extract<McpDefinition, { transport: 'http' }>,
  secrets: ReadonlyMap<string, string>,
  sessionId?: string
): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream'
  };
  for (const [key, value] of Object.entries(definition.headers ?? {})) {
    const resolved = resolvedValue(value, secrets);
    if (resolved !== undefined) headers[key] = resolved;
  }
  if (sessionId !== undefined) headers['mcp-session-id'] = sessionId;
  return headers;
}

async function probeHttp(
  definition: Extract<McpDefinition, { transport: 'http' }>,
  secrets: ReadonlyMap<string, string>,
  signal: AbortSignal
): Promise<Omit<McpProbeResult, 'latencyMs'>> {
  let sessionId: string | undefined;
  try {
    const initializeResponse = await fetch(definition.url, {
      method: 'POST',
      headers: headersFor(definition, secrets),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'sidera-mcp-probe', version: '1.0.0' }
        }
      }),
      signal,
      redirect: 'error'
    });
    sessionId = initializeResponse.headers.get('mcp-session-id') ?? undefined;
    if (!initializeResponse.ok) {
      return {
        ...errorResult(
          'http',
          0,
          'http_error',
          `MCP initialize returned HTTP ${initializeResponse.status}.`,
          secrets
        ),
        latencyMs: 0
      } as Omit<McpProbeResult, 'latencyMs'>;
    }
    const initializePayloads = responsePayloads(await readBoundedBody(initializeResponse));
    const initialized = jsonRpcResponse(initializePayloads, 1);
    if (initialized?.error !== undefined) {
      return {
        ...errorResult(
          'http',
          0,
          'rpc_error',
          typeof initialized.error.message === 'string'
            ? initialized.error.message
            : 'MCP initialize failed.',
          secrets
        ),
        latencyMs: 0
      } as Omit<McpProbeResult, 'latencyMs'>;
    }
    if (!isRecord(initialized?.result)) {
      return {
        ...errorResult(
          'http',
          0,
          'invalid_response',
          'Target endpoint did not return a valid MCP initialize JSON-RPC response.',
          secrets
        ),
        latencyMs: 0
      } as Omit<McpProbeResult, 'latencyMs'>;
    }
    const notifyResponse = await fetch(definition.url, {
      method: 'POST',
      headers: headersFor(definition, secrets, sessionId),
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      signal,
      redirect: 'error'
    });
    if (![200, 202, 204].includes(notifyResponse.status)) {
      return {
        ...errorResult(
          'http',
          0,
          'http_error',
          `MCP initialized notification returned HTTP ${notifyResponse.status}.`,
          secrets
        ),
        latencyMs: 0
      } as Omit<McpProbeResult, 'latencyMs'>;
    }
    const tools: McpProbedTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES && tools.length < MAX_TOOLS; page += 1) {
      const toolsResponse = await fetch(definition.url, {
        method: 'POST',
        headers: headersFor(definition, secrets, sessionId),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2 + page,
          method: 'tools/list',
          params: cursor === undefined ? {} : { cursor }
        }),
        signal,
        redirect: 'error'
      });
      if (!toolsResponse.ok) {
        return {
          ...errorResult(
            'http',
            0,
            'http_error',
            `MCP tools/list returned HTTP ${toolsResponse.status}.`,
            secrets
          ),
          latencyMs: 0
        } as Omit<McpProbeResult, 'latencyMs'>;
      }
      const response = jsonRpcResponse(
        responsePayloads(await readBoundedBody(toolsResponse)),
        2 + page
      );
      if (response?.error !== undefined) {
        return {
          ...errorResult(
            'http',
            0,
            'rpc_error',
            typeof response.error.message === 'string'
              ? response.error.message
              : 'MCP tools/list failed.',
            secrets
          ),
          latencyMs: 0
        } as Omit<McpProbeResult, 'latencyMs'>;
      }
      if (!isRecord(response?.result) || !Array.isArray(response.result.tools)) {
        return {
          ...errorResult(
            'http',
            0,
            'invalid_response',
            'Target endpoint did not return a valid MCP tools/list JSON-RPC response.',
            secrets
          ),
          latencyMs: 0
        } as Omit<McpProbeResult, 'latencyMs'>;
      }
      tools.push(...projectTools(response.result, secrets));
      const next = (response.result as { nextCursor?: unknown }).nextCursor;
      if (typeof next !== 'string' || next === '') break;
      cursor = next;
    }
    const result = initialized?.result as
      | { protocolVersion?: unknown; serverInfo?: unknown }
      | undefined;
    const protocolVersion =
      typeof result?.protocolVersion === 'string'
        ? redactSecrets(result.protocolVersion, secrets)
        : undefined;
    const serverInfoRecord =
      typeof result?.serverInfo === 'object' && result.serverInfo !== null
        ? (result.serverInfo as Record<string, unknown>)
        : undefined;
    return {
      ok: true,
      transport: 'http',
      ...(protocolVersion === undefined ? {} : { protocolVersion }),
      ...(serverInfoRecord === undefined || typeof serverInfoRecord.name !== 'string'
        ? {}
        : {
            serverInfo: {
              name: redactSecrets(serverInfoRecord.name, secrets),
              ...(typeof serverInfoRecord.version === 'string'
                ? { version: redactSecrets(serverInfoRecord.version, secrets) }
                : {})
            }
          }),
      tools: tools.slice(0, MAX_TOOLS)
    };
  } catch (error) {
    const tooLarge = error instanceof ProbeResponseTooLarge;
    return {
      ...errorResult(
        'http',
        0,
        tooLarge ? 'response_too_large' : signal.aborted ? 'aborted' : 'probe_failed',
        tooLarge
          ? 'MCP response exceeded the 2 MiB probe limit.'
          : error instanceof Error
            ? error.message
            : String(error),
        secrets
      ),
      latencyMs: 0
    } as Omit<McpProbeResult, 'latencyMs'>;
  } finally {
    if (sessionId !== undefined) {
      try {
        await fetch(definition.url, {
          method: 'DELETE',
          headers: headersFor(definition, secrets, sessionId),
          signal: AbortSignal.timeout(1_000),
          redirect: 'error'
        });
      } catch {
        // Session cleanup is best-effort.
      }
    }
  }
}

export async function probeMcpServer(
  options: ProbeMcpServerOptions
): Promise<McpProbeResult> {
  const started = performance.now();
  const timeoutMs = clampTimeout(options.timeoutMs);
  const secrets = options.secrets ?? new Map<string, string>();
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort();
  if (options.signal?.aborted === true) controller.abort();
  else options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();
  try {
    const result =
      options.definition.transport === 'stdio'
        ? await probeStdio(options.definition, secrets, controller.signal)
        : await probeHttp(options.definition, secrets, controller.signal);
    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    if (!result.ok) {
      return {
        ...result,
        latencyMs,
        ...(timedOut && result.error !== undefined
          ? {
              error: {
                code: 'timeout',
                message: `MCP 服务连接超时（${timeoutMs}ms）：进程未在时限内完成握手，请检查启动命令、脚本路径或依赖下载是否卡住。${
                  (() => {
                    const detail = result.error.message
                      .trim()
                      .replace(/^aborted\s*/i, '')
                      .trim();
                    return detail === '' ? '' : `\n${detail}`;
                  })()
                }`
              }
            }
          : {})
      };
    }
    return { ...result, latencyMs };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}

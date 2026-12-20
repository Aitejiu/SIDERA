import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import type {
  McpProbeResult,
  McpProbeTool,
  McpTransportKind
} from '../contracts/index.js';
import { redactSecrets } from '../adapters/secret-store.js';

export interface ProbeMcpServerOptions {
  readonly name?: string;
  readonly transport: McpTransportKind;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly secrets?: readonly string[];
}

const MAX_STDIO_STDOUT_BYTES = 2 * 1024 * 1024;
const MAX_STDIO_STDERR_BYTES = 4 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TOOL_PAGES = 100;
const SENSITIVE_KEY_REGEX =
  /token|api[_-]?key|secret|authorization|password|passwd|credential|cookie|bearer|private[_-]?key/i;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function addSecretValue(secrets: Set<string>, value: string): void {
  if (value.length === 0) return;
  secrets.add(value);
  const bearerMatch = /^bearer\s+(.+)$/i.exec(value);
  if (bearerMatch?.[1]) {
    const token = bearerMatch[1].trim();
    if (token.length > 0) secrets.add(token);
  }
}

function collectSecrets(options: ProbeMcpServerOptions): string[] {
  const secrets = new Set<string>();
  for (const value of options.secrets ?? []) {
    if (typeof value === 'string') addSecretValue(secrets, value);
  }
  for (const source of [options.env, options.headers]) {
    if (!source) continue;
    for (const [key, value] of Object.entries(source)) {
      if (typeof value !== 'string' || !SENSITIVE_KEY_REGEX.test(key)) continue;
      addSecretValue(secrets, value);
    }
  }
  return [...secrets];
}

function redactUnknown<T>(value: T, secrets: readonly string[]): T {
  if (typeof value === 'string') return redactSecrets(value, secrets) as T;
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item, secrets)) as T;
  }
  if (typeof value === 'object' && value !== null) {
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      copy[key] = redactUnknown(item, secrets);
    }
    return copy as T;
  }
  return value;
}

function mapTools(raw: unknown, secrets: readonly string[]): McpProbeTool[] {
  if (!Array.isArray(raw)) return [];
  const tools: McpProbeTool[] = [];
  for (const entry of raw) {
    const record = asRecord(entry);
    if (!record || typeof record.name !== 'string') continue;
    tools.push(
      redactUnknown(
        {
          name: record.name,
          ...(typeof record.description === 'string' ? { description: record.description } : {}),
          ...(record.inputSchema !== undefined ? { inputSchema: record.inputSchema } : {})
        },
        secrets
      )
    );
  }
  return tools;
}

function terminateChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, 750);
    child.once('exit', finish);
    try {
      child.stdin?.end();
    } catch {
      // Ignore stdin close errors.
    }
    if (process.platform !== 'win32' && child.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          finish();
        }
      }
    } else {
      try {
        child.kill('SIGKILL');
      } catch {
        finish();
      }
    }
  });
}

interface ProbeData {
  readonly protocolVersion?: string;
  readonly serverInfo?: { readonly name?: string; readonly version?: string };
  readonly tools: readonly McpProbeTool[];
}

async function probeStdio(
  options: ProbeMcpServerOptions,
  secrets: readonly string[]
): Promise<ProbeData> {
  if (!options.command || options.command.trim().length === 0) {
    throw new Error('MCP stdio probe requires a non-empty command');
  }
  const nodeBinDir = path.dirname(process.execPath);
  const basePath = options.env?.PATH ?? process.env.PATH ?? '';
  const pathValue = [
    ...new Set([nodeBinDir, ...basePath.split(path.delimiter).filter(Boolean)])
  ].join(path.delimiter);
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...options.env,
    PATH: pathValue
  };
  const child = spawn(options.command, [...(options.args ?? [])], {
    cwd: options.cwd ?? process.cwd(),
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32'
  });

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let settled = false;
  let stdoutBuffer = Buffer.alloc(0);
  let stdoutBytes = 0;
  let stderrText = '';
  let nextRequestId = 1;
  const pending = new Map<
    number,
    {
      resolve: (message: Record<string, unknown>) => void;
      reject: (error: Error) => void;
    }
  >();
  let timer: ReturnType<typeof setTimeout> | null = null;

  let resolveMain: (data: ProbeData) => void = () => {};
  let rejectMain: (error: Error) => void = () => {};

  const fail = (error: Error): void => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
    void terminateChild(child).finally(() => rejectMain(error));
  };

  const onAbort = (): void => {
    fail(new Error('MCP stdio probe aborted'));
  };

  const stderrTail = (): string => {
    const trimmed = stderrText.trim();
    return trimmed.length > 0 ? `: ${trimmed.slice(0, 500)}` : '';
  };

  const writeMessage = (message: Record<string, unknown>): void => {
    if (settled) return;
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch (err) {
      fail(err instanceof Error ? err : new Error(String(err)));
    }
  };

  const request = (
    method: string,
    params: Record<string, unknown>
  ): Promise<Record<string, unknown>> => {
    const id = nextRequestId;
    nextRequestId += 1;
    return new Promise((resolve, reject) => {
      if (settled) {
        reject(new Error('MCP stdio probe is closed'));
        return;
      }
      pending.set(id, { resolve, reject });
      writeMessage({ jsonrpc: '2.0', id, method, params });
    });
  };

  const handleMessage = (parsed: unknown): void => {
    const message = asRecord(parsed);
    if (!message) return;
    const id = message.id;
    if (typeof id === 'number' && pending.has(id)) {
      const entry = pending.get(id)!;
      pending.delete(id);
      entry.resolve(message);
    }
  };

  const parseFrames = (): void => {
    for (;;) {
      if (stdoutBuffer.length === 0) return;
      const prefix = stdoutBuffer.subarray(0, Math.min(stdoutBuffer.length, 1024)).toString('utf8');
      if (/^content-length\s*:/i.test(prefix)) {
        const crlfIdx = stdoutBuffer.indexOf('\r\n\r\n');
        const lfIdx = stdoutBuffer.indexOf('\n\n');
        let headerEnd = -1;
        let separatorLength = 0;
        if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx <= lfIdx)) {
          headerEnd = crlfIdx;
          separatorLength = 4;
        } else if (lfIdx !== -1) {
          headerEnd = lfIdx;
          separatorLength = 2;
        }
        if (headerEnd === -1) return;
        const header = stdoutBuffer.subarray(0, headerEnd).toString('utf8');
        const match = /^content-length\s*:\s*(\d+)\s*$/im.exec(header);
        if (!match?.[1]) {
          throw new Error('Malformed Content-Length header from MCP stdio server');
        }
        const length = Number.parseInt(match[1], 10);
        const bodyStart = headerEnd + separatorLength;
        if (stdoutBuffer.length < bodyStart + length) return;
        const body = stdoutBuffer.subarray(bodyStart, bodyStart + length).toString('utf8');
        stdoutBuffer = stdoutBuffer.subarray(bodyStart + length);
        handleMessage(JSON.parse(body));
        continue;
      }
      const newlineIndex = stdoutBuffer.indexOf(0x0a);
      if (newlineIndex === -1) return;
      const line = stdoutBuffer.subarray(0, newlineIndex).toString('utf8').trim();
      stdoutBuffer = stdoutBuffer.subarray(newlineIndex + 1);
      if (line.length === 0) continue;
      handleMessage(JSON.parse(line));
    }
  };

  child.on('error', (err) => {
    fail(new Error(`Failed to spawn MCP stdio server: ${err.message}`));
  });
  child.on('exit', (code, signal) => {
    if (!settled) {
      fail(
        new Error(
          `MCP stdio server exited before probe completed (code=${code ?? 'null'}, signal=${signal ?? 'null'})${stderrTail()}`
        )
      );
    }
  });
  child.stdin.on('error', () => {});
  child.stderr.on('data', (chunk: Buffer) => {
    if (stderrText.length < MAX_STDIO_STDERR_BYTES) {
      const remaining = MAX_STDIO_STDERR_BYTES - stderrText.length;
      stderrText += chunk.toString('utf8').slice(0, remaining);
    }
  });
  child.stderr.on('error', () => {});
  child.stdout.on('data', (chunk: Buffer) => {
    if (settled) return;
    stdoutBytes += chunk.length;
    if (stdoutBytes > MAX_STDIO_STDOUT_BYTES) {
      fail(new Error('MCP stdio stdout exceeded 2 MiB limit'));
      return;
    }
    stdoutBuffer = Buffer.concat([stdoutBuffer, chunk]);
    try {
      parseFrames();
    } catch (err) {
      fail(err instanceof Error ? err : new Error(String(err)));
    }
  });

  if (options.signal) {
    if (options.signal.aborted) {
      fail(new Error('MCP stdio probe aborted'));
      return Promise.reject(new Error('MCP stdio probe aborted'));
    }
    options.signal.addEventListener('abort', onAbort, { once: true });
  }

  timer = setTimeout(() => {
    fail(new Error(`MCP stdio probe timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  return new Promise<ProbeData>((resolve, reject) => {
    resolveMain = resolve;
    rejectMain = reject;
    void (async () => {
      try {
        const initResponse = await request('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'sidera-agent-mcp-probe', version: '0.2.0' }
        });
        const initError = asRecord(initResponse.error);
        if (initError) {
          throw new Error(
            `MCP initialize error ${String(initError.code ?? '')}: ${String(initError.message ?? '')}`
          );
        }
        const initResult = asRecord(initResponse.result) ?? {};
        const serverInfoRaw = asRecord(initResult.serverInfo);
        const serverInfo = serverInfoRaw
          ? {
              ...(typeof serverInfoRaw.name === 'string' ? { name: serverInfoRaw.name } : {}),
              ...(typeof serverInfoRaw.version === 'string'
                ? { version: serverInfoRaw.version }
                : {})
            }
          : undefined;
        writeMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });

        const rawTools: unknown[] = [];
        let cursor: string | undefined;
        let page = 0;
        do {
          page += 1;
          if (page > MAX_TOOL_PAGES) {
            throw new Error('MCP tools/list exceeded maximum page count');
          }
          const response = await request('tools/list', cursor ? { cursor } : {});
          const error = asRecord(response.error);
          if (error) {
            throw new Error(
              `MCP tools/list error ${String(error.code ?? '')}: ${String(error.message ?? '')}`
            );
          }
          const result = asRecord(response.result) ?? {};
          if (Array.isArray(result.tools)) rawTools.push(...result.tools);
          cursor =
            typeof result.nextCursor === 'string' && result.nextCursor.length > 0
              ? result.nextCursor
              : undefined;
        } while (cursor !== undefined);

        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        await terminateChild(child);
        resolveMain({
          ...(typeof initResult.protocolVersion === 'string'
            ? { protocolVersion: initResult.protocolVersion }
            : {}),
          ...(serverInfo ? { serverInfo } : {}),
          tools: mapTools(rawTools, secrets)
        });
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  });
}

function parseSseEvents(buffer: string): { messages: unknown[]; remainder: string } {
  const messages: unknown[] = [];
  const normalized = buffer.replace(/\r\n/g, '\n');
  const blocks = normalized.split('\n\n');
  const remainder = blocks.pop() ?? '';
  for (const block of blocks) {
    const dataLines = block
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart());
    if (dataLines.length === 0) continue;
    const data = dataLines.join('\n').trim();
    if (!data) continue;
    try {
      const parsed: unknown = JSON.parse(data);
      if (Array.isArray(parsed)) messages.push(...parsed);
      else messages.push(parsed);
    } catch {
      // Ignore non-JSON SSE payloads.
    }
  }
  return { messages, remainder };
}

async function readJsonRpcResponse(
  response: Response,
  expectedId: number
): Promise<Record<string, unknown>> {
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (contentType.includes('text/event-stream')) {
    if (!response.body) {
      throw new Error('MCP HTTP SSE response had no body');
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (value) buffer += decoder.decode(value, { stream: true });
        const parsed = parseSseEvents(buffer);
        buffer = parsed.remainder;
        for (const message of parsed.messages) {
          const record = asRecord(message);
          if (record?.id === expectedId) {
            await reader.cancel().catch(() => {});
            return record;
          }
        }
        if (done) break;
      }
      const parsed = parseSseEvents(`${buffer}\n\n`);
      for (const message of parsed.messages) {
        const record = asRecord(message);
        if (record?.id === expectedId) return record;
      }
      throw new Error('MCP HTTP SSE response did not include the expected JSON-RPC id');
    } finally {
      try {
        await reader.cancel();
      } catch {
        // Already closed.
      }
    }
  }
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`MCP HTTP response was not valid JSON: ${(err as Error).message}`);
  }
  const candidates = Array.isArray(parsed) ? parsed : [parsed];
  for (const candidate of candidates) {
    const record = asRecord(candidate);
    if (record?.id === expectedId) return record;
  }
  throw new Error('MCP HTTP response did not include the expected JSON-RPC id');
}

async function probeHttp(
  options: ProbeMcpServerOptions,
  secrets: readonly string[]
): Promise<ProbeData> {
  if (!options.url) {
    throw new Error('MCP http probe requires a url');
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(options.url);
  } catch (err) {
    throw new Error(`Invalid MCP http url: ${options.url}`, { cause: err });
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = (): void => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  let sessionId: string | null = null;
  let nextRequestId = 1;

  const buildHeaders = (includeContentType: boolean): Headers => {
    const headers = new Headers(options.headers ?? {});
    if (includeContentType) headers.set('content-type', 'application/json');
    headers.set('accept', 'application/json, text/event-stream');
    if (sessionId) headers.set('mcp-session-id', sessionId);
    return headers;
  };

  const mapFetchError = (err: unknown): Error => {
    if (controller.signal.aborted) {
      return new Error(
        timedOut
          ? `MCP http probe timed out after ${timeoutMs}ms`
          : 'MCP http probe aborted'
      );
    }
    return err instanceof Error ? err : new Error(String(err));
  };

  const postRequest = async (
    method: string,
    params: Record<string, unknown>
  ): Promise<Record<string, unknown>> => {
    const id = nextRequestId;
    nextRequestId += 1;
    let response: Response;
    try {
      response = await fetch(parsedUrl, {
        method: 'POST',
        headers: buildHeaders(true),
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        redirect: 'error',
        signal: controller.signal
      });
    } catch (err) {
      throw mapFetchError(err);
    }
    const headerSession = response.headers.get('mcp-session-id');
    if (headerSession) sessionId = headerSession;
    if (!response.ok) {
      let bodyText = '';
      try {
        bodyText = (await response.text()).slice(0, 500);
      } catch {
        // Ignore body read errors.
      }
      throw new Error(
        `MCP HTTP ${method} failed with status ${response.status}${bodyText ? `: ${bodyText}` : ''}`
      );
    }
    try {
      return await readJsonRpcResponse(response, id);
    } catch (err) {
      throw mapFetchError(err);
    }
  };

  const postNotification = async (method: string): Promise<void> => {
    let response: Response;
    try {
      response = await fetch(parsedUrl, {
        method: 'POST',
        headers: buildHeaders(true),
        body: JSON.stringify({ jsonrpc: '2.0', method }),
        redirect: 'error',
        signal: controller.signal
      });
    } catch (err) {
      throw mapFetchError(err);
    }
    const headerSession = response.headers.get('mcp-session-id');
    if (headerSession) sessionId = headerSession;
    if (!response.ok) {
      throw new Error(`MCP HTTP ${method} failed with status ${response.status}`);
    }
    try {
      await response.body?.cancel();
    } catch {
      // Ignore body cancel errors.
    }
  };

  try {
    const initResponse = await postRequest('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'sidera-agent-mcp-probe', version: '0.2.0' }
    });
    const initError = asRecord(initResponse.error);
    if (initError) {
      throw new Error(
        `MCP initialize error ${String(initError.code ?? '')}: ${String(initError.message ?? '')}`
      );
    }
    const initResult = asRecord(initResponse.result) ?? {};
    const serverInfoRaw = asRecord(initResult.serverInfo);
    const serverInfo = serverInfoRaw
      ? {
          ...(typeof serverInfoRaw.name === 'string' ? { name: serverInfoRaw.name } : {}),
          ...(typeof serverInfoRaw.version === 'string' ? { version: serverInfoRaw.version } : {})
        }
      : undefined;
    await postNotification('notifications/initialized');

    const rawTools: unknown[] = [];
    let cursor: string | undefined;
    let page = 0;
    do {
      page += 1;
      if (page > MAX_TOOL_PAGES) {
        throw new Error('MCP tools/list exceeded maximum page count');
      }
      const response = await postRequest('tools/list', cursor ? { cursor } : {});
      const error = asRecord(response.error);
      if (error) {
        throw new Error(
          `MCP tools/list error ${String(error.code ?? '')}: ${String(error.message ?? '')}`
        );
      }
      const result = asRecord(response.result) ?? {};
      if (Array.isArray(result.tools)) rawTools.push(...result.tools);
      cursor =
        typeof result.nextCursor === 'string' && result.nextCursor.length > 0
          ? result.nextCursor
          : undefined;
    } while (cursor !== undefined);

    if (sessionId) {
      const deleteController = new AbortController();
      const deleteTimer = setTimeout(() => deleteController.abort(), 1000);
      try {
        const deleteResponse = await fetch(parsedUrl, {
          method: 'DELETE',
          headers: buildHeaders(false),
          redirect: 'error',
          signal: deleteController.signal
        });
        await deleteResponse.body?.cancel().catch(() => {});
      } catch {
        // Best-effort session cleanup.
      } finally {
        clearTimeout(deleteTimer);
      }
    }

    return {
      ...(typeof initResult.protocolVersion === 'string'
        ? { protocolVersion: initResult.protocolVersion }
        : {}),
      ...(serverInfo ? { serverInfo } : {}),
      tools: mapTools(rawTools, secrets)
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export async function probeMcpServer(options: ProbeMcpServerOptions): Promise<McpProbeResult> {
  const startedAt = Date.now();
  const transport = options.transport;
  const secrets = collectSecrets(options);
  try {
    const data = transport === 'stdio' ? await probeStdio(options, secrets) : await probeHttp(options, secrets);
    return {
      ok: true,
      transport,
      ...(data.protocolVersion !== undefined ? { protocolVersion: data.protocolVersion } : {}),
      ...(data.serverInfo !== undefined
        ? {
            serverInfo: redactUnknown(data.serverInfo, secrets)
          }
        : {}),
      tools: data.tools,
      durationMs: Date.now() - startedAt
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      transport,
      tools: [],
      durationMs: Date.now() - startedAt,
      error: redactSecrets(message, secrets)
    };
  }
}

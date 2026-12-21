import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RuntimeMountError, type RuntimeMcpServerConfig } from '../src/contracts/index.js';
import { createScriptedDriver } from '../src/drivers/scripted/index.js';
import { createRuntime } from '../src/index.js';

const tempDirs: string[] = [];
const cleanupCallbacks: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string, mode?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode });
  if (mode !== undefined) {
    fs.chmodSync(filePath, mode);
  }
}

afterEach(async () => {
  for (const callback of cleanupCallbacks.splice(0).reverse()) {
    try {
      await callback();
    } catch {
      // Best-effort cleanup of test fixtures.
    }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function createStdioMcpScript(dir: string): string {
  const scriptPath = path.join(dir, 'stdio-mcp-server.mjs');
  const source = `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const pidFile = process.env.MCP_PID_FILE;
if (pidFile) {
  fs.writeFileSync(pidFile, String(process.pid), 'utf8');
}
const hasSecret = process.env.SECRET_API_TOKEN === 'top-secret-mcp-123';

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.id === undefined) return;
  const reply = (result) => {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
  };
  if (msg.method === 'initialize') {
    reply({
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'secret-stdio', version: '1.0.0' }
    });
    return;
  }
  if (msg.method === 'tools/list') {
    reply({
      tools: [
        {
          name: 'secret_echo',
          description: 'echoes a secret-gated value',
          inputSchema: { type: 'object', properties: { value: { type: 'string' } } }
        }
      ]
    });
    return;
  }
  if (msg.method === 'tools/call') {
    const value = msg.params?.arguments?.value ?? '';
    if (!hasSecret) {
      reply({ isError: true, content: [{ type: 'text', text: 'missing-secret' }] });
      return;
    }
    reply({ content: [{ type: 'text', text: 'stdio-ok:' + value }] });
    return;
  }
  process.stdout.write(
    JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unknown' } }) + '\\n'
  );
});
`;
  writeFile(scriptPath, source, 0o755);
  return scriptPath;
}

interface HttpMcpFixture {
  readonly url: string;
  readonly close: () => Promise<void>;
  readonly seenSessionHeader: () => boolean;
}

async function startHttpMcpServer(): Promise<HttpMcpFixture> {
  let sawSessionHeader = false;
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    if (req.headers.authorization !== 'Bearer http-secret-mcp-456') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.headers['mcp-session-id'] === 'http-session-1') {
      sawSessionHeader = true;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: number | string;
        method?: string;
        params?: { arguments?: { value?: string } };
      };
      if (body.id === undefined) {
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end();
        return;
      }
      const reply = (result: unknown): void => {
        res.writeHead(200, {
          'content-type': 'application/json',
          ...(body.method === 'initialize' ? { 'mcp-session-id': 'http-session-1' } : {})
        });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
      };
      if (body.method === 'initialize') {
        reply({
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'secret-http', version: '1.0.0' }
        });
        return;
      }
      if (body.method === 'tools/list') {
        reply({
          tools: [
            {
              name: 'http_secret_echo',
              description: 'echoes an auth-header-gated value',
              inputSchema: { type: 'object', properties: { value: { type: 'string' } } }
            }
          ]
        });
        return;
      }
      if (body.method === 'tools/call') {
        const value = body.params?.arguments?.value ?? '';
        reply({ content: [{ type: 'text', text: 'http-ok:' + value }] });
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'unknown' } })
      );
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('HTTP MCP test server did not expose a TCP port');
  }
  const close = (): Promise<void> =>
    new Promise((resolve) => {
      server.close(() => resolve());
    });
  cleanupCallbacks.push(close);
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    close,
    seenSessionHeader: () => sawSessionHeader
  };
}

interface RelayClient {
  request(method: string, params?: unknown): Promise<Record<string, unknown>>;
  notify(method: string, params?: unknown): void;
  close(): Promise<void>;
}

function createRelayClient(server: RuntimeMcpServerConfig): RelayClient {
  if (server.transport !== 'stdio') {
    throw new Error('Relay client expects a stdio server entry');
  }
  const child = spawn(server.command, [...(server.args ?? [])], {
    stdio: ['pipe', 'pipe', 'pipe']
  });
  cleanupCallbacks.push(async () => {
    if (child.exitCode === null) {
      child.kill('SIGKILL');
    }
  });
  let buffer = '';
  let nextId = 1;
  const pending = new Map<number, (message: Record<string, unknown>) => void>();

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      newlineIndex = buffer.indexOf('\n');
      if (!line) continue;
      const message = JSON.parse(line) as Record<string, unknown>;
      if (typeof message.id === 'number') {
        const resolve = pending.get(message.id);
        if (resolve) {
          pending.delete(message.id);
          resolve(message);
        }
      }
    }
  });

  return {
    request(method: string, params?: unknown): Promise<Record<string, unknown>> {
      const id = nextId;
      nextId += 1;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timed out waiting for MCP response to ${method}`));
        }, 10_000);
        pending.set(id, (message) => {
          clearTimeout(timer);
          resolve(message);
        });
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })}\n`
        );
      });
    },
    notify(method: string, params?: unknown): void {
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) })}\n`
      );
    },
    async close(): Promise<void> {
      if (child.exitCode !== null) return;
      child.stdin.end();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 1500);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };
}

describe('mcp-mount', () => {
  it('bridges credential-bearing stdio and Streamable HTTP MCP servers over 0600 Unix sockets with zero secrets in mcpServers', async () => {
    const dir = makeTempDir('sdr-mcp-bridge-');
    const hostHome = makeTempDir('sdr-mcp-home-');
    const profileRoot = makeTempDir('sdr-mcp-prof-');
    const cwd = makeTempDir('sdr-mcp-cwd-');
    const stdioScript = createStdioMcpScript(dir);
    const pidFile = path.join(dir, 'stdio-child.pid');
    const httpFixture = await startHttpMcpServer();

    const secretStdio = 'top-secret-mcp-123';
    const secretHttp = 'Bearer http-secret-mcp-456';
    const servers: RuntimeMcpServerConfig[] = [
      {
        name: 'secret-stdio',
        transport: 'stdio',
        command: process.execPath,
        args: [stdioScript],
        env: { SECRET_API_TOKEN: secretStdio, MCP_PID_FILE: pidFile }
      },
      {
        name: 'secret-http',
        transport: 'http',
        url: httpFixture.url,
        headers: { Authorization: secretHttp }
      },
      {
        name: 'plain-http',
        transport: 'http',
        url: httpFixture.url,
        headers: {}
      }
    ];

    const driver = createScriptedDriver();
    const runtime = createRuntime({ driver, hostHome, hostEnv: {} });
    const session = await runtime.openSession({
      runtimeId: 'antigravity',
      cwd,
      profileRoot,
      mcp: { servers }
    });

    const openInput = driver.getLastOpenInput('antigravity')!;
    const delivered = openInput.mcpServers;
    expect(delivered).toHaveLength(3);
    const serialized = JSON.stringify(delivered);
    expect(serialized).not.toContain(secretStdio);
    expect(serialized).not.toContain('http-secret-mcp-456');
    expect(serialized).not.toContain('SECRET_API_TOKEN');

    const byName = new Map(delivered.map((entry) => [entry.name, entry]));
    const plainEntry = byName.get('plain-http');
    expect(plainEntry).toEqual({
      name: 'plain-http',
      transport: 'http',
      url: httpFixture.url
    });

    const bridgedNames = ['secret-stdio', 'secret-http'] as const;
    const socketPaths: string[] = [];
    for (const name of bridgedNames) {
      const entry = byName.get(name);
      expect(entry).toBeDefined();
      expect(entry!.transport).toBe('stdio');
      expect('env' in entry!).toBe(false);
      expect('headers' in entry!).toBe(false);
      if (entry!.transport !== 'stdio') throw new Error('unreachable');
      expect(entry!.command).toBe(process.execPath);
      expect(entry!.args).toHaveLength(2);
      expect(entry!.args![0]).toBe(path.join(openInput.profileDir, '.sidera-bin', 'mcp-stdio-relay.mjs'));
      const socketPath = entry!.args![1]!;
      expect(socketPath).toMatch(/^\/tmp\/sdr-mcp-[0-9a-f]{12}\.sock$/);
      socketPaths.push(socketPath);
      const stat = fs.statSync(socketPath);
      expect(stat.mode & 0o777).toBe(0o600);
    }
    const relayStat = fs.statSync(
      path.join(openInput.profileDir, '.sidera-bin', 'mcp-stdio-relay.mjs')
    );
    expect(relayStat.mode & 0o777).toBe(0o700);

    const stdioEntry = byName.get('secret-stdio')!;
    const httpEntry = byName.get('secret-http')!;
    const stdioClient = createRelayClient(stdioEntry);
    const httpClient = createRelayClient(httpEntry);

    const initParams = {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'sidera-test', version: '1.0.0' }
    };

    const stdioInit = await stdioClient.request('initialize', initParams);
    expect((stdioInit.result as { serverInfo?: { name?: string } }).serverInfo?.name).toBe(
      'secret-stdio'
    );
    stdioClient.notify('notifications/initialized');
    const stdioTools = await stdioClient.request('tools/list');
    const stdioToolList = (stdioTools.result as { tools?: Array<{ name: string }> }).tools ?? [];
    expect(stdioToolList.map((tool) => tool.name)).toContain('secret_echo');
    const stdioCall = await stdioClient.request('tools/call', {
      name: 'secret_echo',
      arguments: { value: 'hello' }
    });
    expect(
      (stdioCall.result as { content?: Array<{ text?: string }> }).content?.[0]?.text
    ).toBe('stdio-ok:hello');

    const httpInit = await httpClient.request('initialize', initParams);
    expect((httpInit.result as { serverInfo?: { name?: string } }).serverInfo?.name).toBe(
      'secret-http'
    );
    httpClient.notify('notifications/initialized');
    const httpTools = await httpClient.request('tools/list');
    const httpToolList = (httpTools.result as { tools?: Array<{ name: string }> }).tools ?? [];
    expect(httpToolList.map((tool) => tool.name)).toContain('http_secret_echo');
    const httpCall = await httpClient.request('tools/call', {
      name: 'http_secret_echo',
      arguments: { value: 'world' }
    });
    expect(
      (httpCall.result as { content?: Array<{ text?: string }> }).content?.[0]?.text
    ).toBe('http-ok:world');
    await waitFor(() => httpFixture.seenSessionHeader());

    await waitFor(() => fs.existsSync(pidFile));
    const upstreamPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(Number.isInteger(upstreamPid)).toBe(true);
    expect(isPidAlive(upstreamPid)).toBe(true);

    // Dispose tears down sockets, upstream children, and socket files even while clients are connected.
    await session.dispose();
    for (const socketPath of socketPaths) {
      expect(fs.existsSync(socketPath)).toBe(false);
    }
    await waitFor(() => !isPidAlive(upstreamPid));

    await stdioClient.close();
    await httpClient.close();
  });

  it('passes credential-bearing MCP entries directly for non-bridge dialects and redacts secrets from events', async () => {
    const dir = makeTempDir('sdr-mcp-direct-');
    const hostHome = makeTempDir('sdr-mcp-direct-home-');
    const profileRoot = makeTempDir('sdr-mcp-direct-prof-');
    const cwd = makeTempDir('sdr-mcp-direct-cwd-');
    const httpFixture = await startHttpMcpServer();
    const secretStdio = 'top-secret-mcp-123';
    const secretHttp = 'Bearer http-secret-mcp-456';
    const servers: RuntimeMcpServerConfig[] = [
      {
        name: 'direct-stdio',
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
        env: { SECRET_API_TOKEN: secretStdio }
      },
      {
        name: 'direct-http',
        transport: 'http',
        url: httpFixture.url,
        headers: { Authorization: secretHttp }
      }
    ];

    const driver = createScriptedDriver({
      scripts: {
        claude: [
          {
            sessionId: 'mcp-direct-session',
            turns: [
              {
                deltas: [`leaking ${secretStdio} and ${secretHttp}`]
              }
            ]
          }
        ]
      }
    });
    const runtime = createRuntime({ driver, hostHome, hostEnv: { PATH: process.env.PATH ?? '' } });
    const session = await runtime.openSession({
      runtimeId: 'claude',
      cwd,
      profileRoot,
      mcp: { servers }
    });
    const openInput = driver.getLastOpenInput('claude')!;
    expect(openInput.mcpServers).toEqual(servers);
    expect(
      fs.existsSync(path.join(openInput.profileDir, '.sidera-bin', 'mcp-stdio-relay.mjs'))
    ).toBe(false);

    const events: unknown[] = [];
    session.events((event) => events.push(event));
    await session.prompt('redact');
    await session.dispose();
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(secretStdio);
    expect(serialized).not.toContain('http-secret-mcp-456');
    expect(serialized).toContain('[REDACTED]');
  });

  it('rejects invalid, duplicate, reserved, and malformed MCP server configs', async () => {
    const hostHome = makeTempDir('sdr-mcp-bad-home-');
    const profileRoot = makeTempDir('sdr-mcp-bad-prof-');
    const cwd = makeTempDir('sdr-mcp-bad-cwd-');
    const runtime = createRuntime({
      driver: createScriptedDriver(),
      hostHome,
      hostEnv: {}
    });

    const openAntigravity = (servers: RuntimeMcpServerConfig[]) =>
      runtime.openSession({
        runtimeId: 'antigravity',
        cwd,
        profileRoot,
        mcp: { servers }
      });

    await expect(
      openAntigravity([
        { name: 'dup', transport: 'stdio', command: process.execPath },
        { name: 'dup', transport: 'http', url: 'http://127.0.0.1:1/mcp' }
      ])
    ).rejects.toBeInstanceOf(RuntimeMountError);

    for (const badName of ['', '   ', '__proto__', 'constructor', 'prototype', 'bad\0name']) {
      await expect(
        openAntigravity([{ name: badName, transport: 'stdio', command: process.execPath }])
      ).rejects.toBeInstanceOf(RuntimeMountError);
    }

    await expect(
      openAntigravity([{ name: 'empty-cmd', transport: 'stdio', command: '   ' }])
    ).rejects.toBeInstanceOf(RuntimeMountError);
    await expect(
      openAntigravity([{ name: 'bad-url', transport: 'http', url: 'not a url' }])
    ).rejects.toBeInstanceOf(RuntimeMountError);
  });
});

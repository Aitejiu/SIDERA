import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentValidationError,
  builtinPresets,
  createEnvAndFileSecretStore,
  createMcpRegistry,
  createProfileRegistry,
  createSkillRegistry,
  defaultHostSkillDirectories,
  discoverHostMcpServers,
  discoverHostSkills,
  probeMcpServer,
  redactSecrets,
  validateProfileForRuntime,
  type RuntimeStaticCapabilities
} from '../src/index.js';

const tempDirs: string[] = [];
const cleanupFns: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string, mode?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode });
  if (mode !== undefined) fs.chmodSync(filePath, mode);
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition');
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

afterEach(async () => {
  for (const cleanup of cleanupFns.splice(0).reverse()) {
    try {
      await cleanup();
    } catch {
      // Best-effort cleanup.
    }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeMcpFixture(
  dir: string,
  options: {
    readonly mode: 'ndjson' | 'content-length' | 'hang' | 'error';
    readonly paginated?: boolean;
  }
): { readonly scriptPath: string; readonly pidFile: string } {
  const scriptPath = path.join(dir, `mcp-${options.mode}.mjs`);
  const pidFile = path.join(dir, `mcp-${options.mode}.pid`);
  const script = `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const mode = ${JSON.stringify(options.mode)};
const paginated = ${JSON.stringify(Boolean(options.paginated))};
const pidFile = ${JSON.stringify(pidFile)};
fs.writeFileSync(pidFile, String(process.pid), 'utf8');
const secret = process.env.API_TOKEN ?? '';

const send = (message) => {
  const body = JSON.stringify(message);
  if (mode === 'content-length') {
    process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body);
  } else {
    process.stdout.write(body + '\\n');
  }
};

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  if (mode === 'hang') return;
  const msg = JSON.parse(trimmed);
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'fixture-server', version: '1.0.0' }
      }
    });
    return;
  }
  if (msg.method === 'tools/list') {
    if (mode === 'error') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: 'fixture failure with ' + secret }
      });
      return;
    }
    const cursor = msg.params?.cursor;
    if (paginated) {
      if (!cursor) {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {
                name: 'secret_tool',
                description: 'uses ' + secret,
                inputSchema: { type: 'object' }
              }
            ],
            nextCursor: 'page-2'
          }
        });
      } else {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { tools: [{ name: 'second_tool', description: 'second page' }] }
        });
      }
      return;
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [{ name: 'secret_tool', description: 'uses ' + secret, inputSchema: { type: 'object' } }]
      }
    });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unknown method' } });
});
`;
  writeFile(scriptPath, script, 0o755);
  return { scriptPath, pidFile };
}

async function startHttpMcpFixture(): Promise<{
  readonly url: string;
  readonly authHeaderSeen: () => boolean;
  readonly deleteCalled: () => boolean;
}> {
  let sawAuth = false;
  let sawDelete = false;
  const server = http.createServer((req, res) => {
    if (req.method === 'DELETE') {
      sawDelete = true;
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end();
      return;
    }
    if (req.headers.authorization !== 'Bearer http-secret-token') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    sawAuth = true;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: number;
        method?: string;
        params?: { cursor?: string };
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
          serverInfo: { name: 'http-fixture', version: '2.0.0' }
        });
        return;
      }
      if (body.method === 'tools/list') {
        if (!body.params?.cursor) {
          reply({
            tools: [{ name: 'http_tool', description: 'remote tool' }],
            nextCursor: 'p2'
          });
        } else {
          reply({ tools: [{ name: 'http_tool_2', description: 'remote page 2' }] });
        }
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }));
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
  if (!address || typeof address === 'string') throw new Error('No HTTP port');
  cleanupFns.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      })
  );
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    authHeaderSeen: () => sawAuth,
    deleteCalled: () => sawDelete
  };
}

describe('L2-A secret store, skill registry, MCP registry/probe, profile registry', () => {
  it('encrypts managed secrets with AES-256-GCM at rest, reloads across instances, and redacts longest-first', () => {
    const dataDir = makeTempDir('sdr-l2-secrets-');
    const store = createEnvAndFileSecretStore({
      dataDir,
      env: {
        ENV_ONLY_SECRET: 'env-secret-value',
        SHLVL: '1',
        LC_ALL: 'C',
        DEBUG: '1'
      }
    });
    store.setSecret('managed-api-key', 'super-secret-managed-value-123');
    expect(store.getSecret('managed-api-key')).toBe('super-secret-managed-value-123');
    expect(store.getSecret('ENV_ONLY_SECRET')).toBe('env-secret-value');
    expect(store.getSecret('missing-secret')).toBeNull();
    expect(store.listSecretKeys()).toEqual(['managed-api-key']);
    expect(
      store.redactSecrets('version=1.0.0 locale=C env=env-secret-value managed=super-secret-managed-value-123')
    ).toBe('version=1.0.0 locale=C env=[REDACTED] managed=[REDACTED]');

    const encPath = path.join(dataDir, 'secrets.enc.json');
    const raw = fs.readFileSync(encPath, 'utf8');
    expect(raw).not.toContain('super-secret-managed-value-123');
    expect(fs.statSync(encPath).mode & 0o777).toBe(0o600);
    const keyPath = path.join(dataDir, '.master.key');
    expect(fs.statSync(keyPath).mode & 0o777).toBe(0o600);

    const reloaded = createEnvAndFileSecretStore({ dataDir, env: {} });
    expect(reloaded.getSecret('managed-api-key')).toBe('super-secret-managed-value-123');

    const envWins = createEnvAndFileSecretStore({
      dataDir,
      env: { 'managed-api-key': 'env-wins-value' }
    });
    expect(envWins.getSecret('managed-api-key')).toBe('env-wins-value');

    reloaded.deleteSecret('managed-api-key');
    expect(reloaded.getSecret('managed-api-key')).toBeNull();
    expect(reloaded.listSecretKeys()).toEqual([]);
    expect(
      redactSecrets('value=super-secret-managed-value-123 token=short', [
        'short',
        'super-secret-managed-value-123'
      ])
    ).toBe('value=[REDACTED] token=[REDACTED]');
  });

  it('validates SKILL.md frontmatter, normalizes slugs, imports single physical copies, and scans hosts only on demand', () => {
    const dataDir = makeTempDir('sdr-l2-skills-');
    const fakeHome = makeTempDir('sdr-l2-skill-home-');
    const registry = createSkillRegistry(dataDir);

    const record = registry.upsertSkill({
      files: {
        'SKILL.md':
          '---\nname: stitch::react-components\ndescription: Build React components safely\n---\n\n# React\n',
        'references/guide.md': 'guide body'
      }
    });
    expect(record.slug).toBe('stitch--react-components');
    expect(record.name).toBe('stitch::react-components');
    expect(record.sourceDir).toBe(path.join(dataDir, 'skills', 'stitch--react-components'));
    expect(fs.readFileSync(path.join(record.sourceDir, 'SKILL.md'), 'utf8')).toContain(
      'Build React components safely'
    );
    expect(registry.listSkills()).toHaveLength(1);
    expect(registry.getSkill('stitch--react-components')?.sourceDir).toBe(record.sourceDir);
    expect(registry.resolveMountEntries(['stitch--react-components'])).toEqual([
      { slug: 'stitch--react-components', sourceDir: record.sourceDir }
    ]);

    expect(() =>
      registry.upsertSkill({
        files: { 'SKILL.md': '---\ndescription: missing name\n---\n' }
      })
    ).toThrow(AgentValidationError);
    expect(() =>
      registry.upsertSkill({
        files: { 'SKILL.md': '---\nname: &a alias-name\ndescription: *a\n---\n' }
      })
    ).toThrow(AgentValidationError);
    expect(() =>
      registry.upsertSkill({
        files: { 'SKILL.md': `---\nname: huge\ndescription: ${'x'.repeat(17000)}\n---\n` }
      })
    ).toThrow(AgentValidationError);
    expect(() =>
      registry.upsertSkill({
        files: {
          'SKILL.md': '---\nname: ok\ndescription: ok\n---\n',
          '../escape.txt': 'bad'
        }
      })
    ).toThrow(AgentValidationError);

    const externalDir = path.join(makeTempDir('sdr-l2-ext-skill-'), 'ext-skill');
    writeFile(
      path.join(externalDir, 'SKILL.md'),
      '---\nname: ext-skill\ndescription: External skill\n---\n'
    );
    const external = registry.registerSkillDirectory(externalDir);
    expect(external.slug).toBe('ext-skill');
    expect(external.sourceDir).toBe(path.resolve(externalDir));
    expect(registry.removeSkill('ext-skill')).toBe(true);
    expect(fs.existsSync(path.join(externalDir, 'SKILL.md'))).toBe(true);

    const hostA = path.join(fakeHome, '.agents', 'skills', 'host-a');
    const hostB = path.join(fakeHome, '.claude', 'skills', 'host-b');
    writeFile(path.join(hostA, 'SKILL.md'), '---\nname: host-a\ndescription: Host A\n---\n');
    writeFile(path.join(hostB, 'SKILL.md'), '---\nname: host-b\ndescription: Host B\n---\n');
    expect(defaultHostSkillDirectories(fakeHome)).toHaveLength(6);
    expect(registry.listSkills()).toHaveLength(1);

    const discovered = discoverHostSkills({ homeDir: fakeHome });
    expect(discovered.map((entry) => entry.slug).sort()).toEqual(['host-a', 'host-b']);
    expect(discovered.find((entry) => entry.slug === 'host-a')?.sourceDir).toBe(hostA);

    const imported = registry.importHostSkill(hostA);
    expect(imported.slug).toBe('host-a');
    expect(imported.sourceDir).toBe(path.join(dataDir, 'skills', 'host-a'));
    expect(fs.readFileSync(path.join(imported.sourceDir, 'SKILL.md'), 'utf8')).toContain('Host A');
    expect(registry.removeSkill('stitch--react-components')).toBe(true);
    expect(registry.removeSkill('host-a')).toBe(true);
  });

  it('validates MCP records, probes real stdio (NDJSON + Content-Length + timeout + redaction) and Streamable HTTP fixtures', async () => {
    const dir = makeTempDir('sdr-l2-mcp-');
    const dataDir = makeTempDir('sdr-l2-mcp-data-');
    const registry = createMcpRegistry(dataDir);
    const secrets = createEnvAndFileSecretStore({ dataDir, env: {} });
    const secretToken = 'super-secret-mcp-token-789';
    secrets.setSecret('mcp-token', secretToken);
    secrets.setSecret('http-auth', 'Bearer http-secret-token');

    expect(() =>
      registry.upsertServer({ name: 'bad', transport: 'stdio', command: '   ' })
    ).toThrow(AgentValidationError);
    expect(() =>
      registry.upsertServer({
        name: 'bad-env',
        transport: 'stdio',
        command: process.execPath,
        env: { 'BAD-NAME': { kind: 'literal', value: 'x' } }
      })
    ).toThrow(AgentValidationError);
    expect(() =>
      registry.upsertServer({ name: 'bad-url', transport: 'http', url: 'ftp://example.test/mcp' })
    ).toThrow(AgentValidationError);
    expect(() =>
      registry.upsertServer({
        name: 'bad-header',
        transport: 'http',
        url: 'https://example.test/mcp',
        headers: { 'Bad Header': { kind: 'literal', value: 'x' } }
      })
    ).toThrow(AgentValidationError);

    const ndjsonFixture = writeMcpFixture(dir, { mode: 'ndjson', paginated: true });
    const clFixture = writeMcpFixture(dir, { mode: 'content-length' });
    const hangFixture = writeMcpFixture(dir, { mode: 'hang' });
    const errorFixture = writeMcpFixture(dir, { mode: 'error' });

    registry.upsertServer({
      name: 'local-ndjson',
      transport: 'stdio',
      command: process.execPath,
      args: [ndjsonFixture.scriptPath],
      env: {
        API_TOKEN: { kind: 'secret', secretKey: 'mcp-token' },
        MODE: { kind: 'literal', value: 'ndjson' }
      }
    });
    registry.upsertServer({
      name: 'local-cl',
      transport: 'stdio',
      command: process.execPath,
      args: [clFixture.scriptPath],
      env: { API_TOKEN: { kind: 'secret', secretKey: 'mcp-token' } }
    });
    registry.upsertServer({
      name: 'local-hang',
      transport: 'stdio',
      command: process.execPath,
      args: [hangFixture.scriptPath]
    });
    registry.upsertServer({
      name: 'local-error',
      transport: 'stdio',
      command: process.execPath,
      args: [errorFixture.scriptPath],
      env: { API_TOKEN: { kind: 'secret', secretKey: 'mcp-token' } }
    });

    const mcpsPath = path.join(dataDir, 'mcps.json');
    const rawMcps = fs.readFileSync(mcpsPath, 'utf8');
    expect(rawMcps).not.toContain(secretToken);
    expect(rawMcps).toContain('"secretKey": "mcp-token"');
    expect(fs.statSync(mcpsPath).mode & 0o777).toBe(0o600);
    expect(registry.getServer('local-ndjson')?.name).toBe('local-ndjson');
    expect(registry.listServers().length).toBeGreaterThanOrEqual(4);

    const resolved = await registry.resolveForMount(['local-ndjson'], secrets);
    expect(resolved).toEqual([
      {
        name: 'local-ndjson',
        transport: 'stdio',
        command: process.execPath,
        args: [ndjsonFixture.scriptPath],
        env: { API_TOKEN: secretToken, MODE: 'ndjson' }
      }
    ]);

    const ndjsonProbe = await registry.probeServer('local-ndjson', { secretStore: secrets });
    expect(ndjsonProbe.ok).toBe(true);
    expect(ndjsonProbe.protocolVersion).toBe('2024-11-05');
    expect(ndjsonProbe.serverInfo).toEqual({ name: 'fixture-server', version: '1.0.0' });
    expect(ndjsonProbe.tools.map((tool) => tool.name)).toEqual(['secret_tool', 'second_tool']);
    expect(ndjsonProbe.tools[0]?.description).toContain('[REDACTED]');
    expect(JSON.stringify(ndjsonProbe)).not.toContain(secretToken);

    const nonSecretEnvProbe = await probeMcpServer({
      transport: 'stdio',
      command: process.execPath,
      args: [clFixture.scriptPath],
      env: {
        API_TOKEN: secretToken,
        DEBUG: '1',
        MODE: 'ndjson'
      }
    });
    expect(nonSecretEnvProbe.ok).toBe(true);
    expect(nonSecretEnvProbe.protocolVersion).toBe('2024-11-05');
    expect(nonSecretEnvProbe.serverInfo).toEqual({ name: 'fixture-server', version: '1.0.0' });
    expect(nonSecretEnvProbe.tools[0]?.description).toContain('[REDACTED]');
    expect(JSON.stringify(nonSecretEnvProbe)).not.toContain(secretToken);

    const clProbe = await registry.probeServer('local-cl', { secretStore: secrets });
    expect(clProbe.ok).toBe(true);
    expect(clProbe.tools.map((tool) => tool.name)).toEqual(['secret_tool']);

    const errorProbe = await registry.probeServer('local-error', { secretStore: secrets });
    expect(errorProbe.ok).toBe(false);
    expect(errorProbe.error).toContain('[REDACTED]');
    expect(errorProbe.error).not.toContain(secretToken);

    const timeoutProbe = await probeMcpServer({
      transport: 'stdio',
      command: process.execPath,
      args: [hangFixture.scriptPath],
      timeoutMs: 250
    });
    expect(timeoutProbe.ok).toBe(false);
    expect(timeoutProbe.error).toContain('timed out');
    await waitFor(() => fs.existsSync(hangFixture.pidFile));
    const hungPid = Number(fs.readFileSync(hangFixture.pidFile, 'utf8').trim());
    await waitFor(() => !isPidAlive(hungPid));

    const httpFixture = await startHttpMcpFixture();
    registry.upsertServer({
      name: 'remote-http',
      transport: 'http',
      url: httpFixture.url,
      headers: { Authorization: { kind: 'secret', secretKey: 'http-auth' } }
    });
    const httpProbe = await registry.probeServer('remote-http', { secretStore: secrets });
    expect(httpProbe.ok).toBe(true);
    expect(httpProbe.serverInfo?.name).toBe('http-fixture');
    expect(httpProbe.tools.map((tool) => tool.name)).toEqual(['http_tool', 'http_tool_2']);
    expect(httpFixture.authHeaderSeen()).toBe(true);
    expect(httpFixture.deleteCalled()).toBe(true);

    const badHttpProbe = await probeMcpServer({
      transport: 'http',
      url: httpFixture.url,
      headers: { Authorization: 'Bearer wrong-secret-value' }
    });
    expect(badHttpProbe.ok).toBe(false);
    expect(badHttpProbe.error).toContain('401');
    expect(registry.removeServer('local-cl')).toBe(true);
  });

  it('discovers host MCP configs on demand while flagging sensitive keys without leaking secret values', () => {
    const fakeHome = makeTempDir('sdr-l2-host-mcp-');
    writeFile(
      path.join(fakeHome, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
      JSON.stringify({
        mcpServers: {
          'desktop-server': { command: 'node', args: ['desktop.js'] }
        }
      })
    );
    writeFile(
      path.join(fakeHome, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          'claude-local': {
            command: 'node',
            args: ['claude.js'],
            env: { API_TOKEN: 'raw-secret-value' }
          },
          'claude-remote': {
            url: 'https://claude.example.test/mcp',
            headers: { Authorization: 'raw-header-secret' }
          }
        }
      })
    );
    writeFile(
      path.join(fakeHome, '.cursor', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          'cursor-local': { command: 'npx', args: ['-y', 'cursor-mcp'], env: { MY_SECRET: 'x' } }
        }
      })
    );
    writeFile(
      path.join(fakeHome, '.codex', 'config.toml'),
      `[mcp_servers.codex-local]
command = "node"
args = ["codex.js"]
env = { API_KEY = "codex-secret-value" }
`
    );
    writeFile(
      path.join(fakeHome, '.gemini', 'settings.json'),
      JSON.stringify({
        mcpServers: {
          'gemini-http': {
            url: 'https://gemini.example.test/mcp',
            headers: { 'X-Api-Key': 'gemini-secret-value' }
          }
        }
      })
    );
    writeFile(
      path.join(fakeHome, '.config', 'opencode', 'opencode.jsonc'),
      `{
        // host opencode config
        "mcp": {
          "oc-local": {
            "type": "local",
            "command": ["npx", "-y", "oc-mcp"],
            "environment": { "TOKEN": "oc-secret-value" },
          },
          "oc-remote": {
            "type": "remote",
            "url": "https://oc.example.test/mcp",
            "headers": { "Authorization": "Bearer oc-secret-value" }
          }
        }
      }`
    );

    const discovered = discoverHostMcpServers({ homeDir: fakeHome, platform: 'darwin' });
    const names = discovered.map((entry) => entry.name).sort();
    expect(names).toEqual(
      [
        'desktop-server',
        'claude-local',
        'claude-remote',
        'cursor-local',
        'codex-local',
        'gemini-http',
        'oc-local',
        'oc-remote'
      ].sort()
    );
    const claudeLocal = discovered.find((entry) => entry.name === 'claude-local')!;
    expect(claudeLocal.transport).toBe('stdio');
    expect(claudeLocal.envKeys).toEqual(['API_TOKEN']);
    expect(claudeLocal.sensitiveKeys).toContain('API_TOKEN');
    const claudeRemote = discovered.find((entry) => entry.name === 'claude-remote')!;
    expect(claudeRemote.transport).toBe('http');
    expect(claudeRemote.sensitiveKeys).toContain('Authorization');
    const codexLocal = discovered.find((entry) => entry.name === 'codex-local')!;
    expect(codexLocal.transport).toBe('stdio');
    expect(codexLocal.args).toEqual(['codex.js']);
    expect(codexLocal.sensitiveKeys).toContain('API_KEY');
    const ocLocal = discovered.find((entry) => entry.name === 'oc-local')!;
    expect(ocLocal.command).toBe('npx');
    expect(ocLocal.args).toEqual(['-y', 'oc-mcp']);
    expect(ocLocal.sensitiveKeys).toContain('TOKEN');
    const ocRemote = discovered.find((entry) => entry.name === 'oc-remote')!;
    expect(ocRemote.transport).toBe('http');
    expect(ocRemote.sensitiveKeys).toContain('Authorization');

    const serialized = JSON.stringify(discovered);
    for (const secret of [
      'raw-secret-value',
      'raw-header-secret',
      'codex-secret-value',
      'gemini-secret-value',
      'oc-secret-value'
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('provides 5 clean built-in presets, custom profile CRUD, and capability compatibility validation', () => {
    const dataDir = makeTempDir('sdr-l2-profiles-');
    const profiles = createProfileRegistry(dataDir);
    const presets = profiles.listPresets();
    expect(presets.map((preset) => preset.id)).toEqual([
      'assistant',
      'architect',
      'coder',
      'reviewer',
      'qa'
    ]);
    expect(builtinPresets).toHaveLength(5);
    expect(presets.find((preset) => preset.id === 'reviewer')?.permissions?.mode).toBe('read-only');
    expect(presets.every((preset) => preset.avatar?.startsWith('pixel:'))).toBe(true);
    expect(JSON.stringify(presets)).not.toContain('$SIDERA_CLI');

    const custom = profiles.upsertProfile({
      id: 'custom-1',
      name: 'Custom',
      description: 'Custom profile',
      appendSystemPrompt: 'custom append',
      skillSlugs: [],
      mcpServerNames: ['some-mcp']
    });
    expect(custom.id).toBe('custom-1');
    expect(profiles.getProfile('custom-1')?.name).toBe('Custom');
    expect(profiles.listProfiles().some((profile) => profile.id === 'custom-1')).toBe(true);
    expect(fs.statSync(path.join(dataDir, 'profiles.json')).mode & 0o777).toBe(0o600);
    expect(profiles.removeProfile('custom-1')).toBe(true);
    expect(profiles.getProfile('custom-1')).toBeNull();
    expect(profiles.removeProfile('assistant')).toBe(false);

    const baseCaps: RuntimeStaticCapabilities = {
      historyInjection: true,
      mcpTransports: ['stdio', 'http'],
      supportsMcpCredentials: true,
      supportsSystemPromptReplace: true,
      supportsAppendSystemPrompt: true,
      supportsNativeReadOnly: true,
      supportsSandboxReadOnlyFallback: true
    };
    const demanding = {
      id: 'demanding',
      name: 'Demanding',
      description: 'Needs every capability',
      systemPrompt: 'replace',
      appendSystemPrompt: 'append',
      skillSlugs: [],
      mcpServerNames: ['mcp-a'],
      permissions: { mode: 'read-only' as const }
    };
    expect(validateProfileForRuntime(demanding, baseCaps).valid).toBe(true);
    const weak: RuntimeStaticCapabilities = {
      historyInjection: false,
      mcpTransports: [],
      supportsMcpCredentials: false,
      supportsSystemPromptReplace: false,
      supportsAppendSystemPrompt: false,
      supportsNativeReadOnly: false,
      supportsSandboxReadOnlyFallback: false
    };
    const validation = profiles.validateForRuntime(demanding, weak);
    expect(validation.valid).toBe(false);
    expect(validation.issues.map((issue) => issue.code).sort()).toEqual([
      'unsupported_append_system_prompt',
      'unsupported_mcp_transport',
      'unsupported_read_only',
      'unsupported_system_prompt'
    ]);
  });
});

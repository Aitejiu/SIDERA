import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  MAX_INLINE_SKILL_PROMPT_CHARS,
  buildInlineRoleSkillSystemPrompt,
  canInlineRoleSkills,
  formatMcpServersJson,
  listRuntimeBrandIcons,
  parseMcpServersJson,
  probeMcpServer,
  validateSkillPackage,
  type McpDefinition,
  type PreparedRoleSkill,
  type RuntimeBrandInfo
} from '../src/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function tempDir(prefix = 'workbench-agt-m2-runtime-'): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

function preparedSkill(skillBody: string, extra: Record<string, string> = {}): PreparedRoleSkill {
  const validated = validateSkillPackage({
    format: 'workbench-skill-v1',
    files: [
      { path: 'SKILL.md', encoding: 'utf8', content: skillBody },
      ...Object.entries(extra).map(([filePath, content]) => ({
        path: filePath,
        encoding: 'utf8' as const,
        content
      }))
    ]
  });
  return {
    resourceId: '11111111-1111-4111-8111-111111111111',
    revision: 1,
    name: 'test-skill',
    description: 'test description',
    sourceDigest: validated.manifest.packageHash,
    files: new Map(validated.files.map((file) => [file.path, file]))
  };
}

async function waitFor<T>(read: () => T | Promise<T>, predicate: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const value = await read();
    if (predicate(value)) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function dead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

describe('AGT-M2 MCP JSON compatibility', () => {
  it('parses mcpServers, OpenCode mcp, direct and top-level forms and round-trips secrets', () => {
    const credentialId = '22222222-2222-4222-8222-222222222222';
    const standard = parseMcpServersJson(
      JSON.stringify({
        mcpServers: {
          fs: {
            command: 'npx',
            args: ['-y', 'pkg'],
            env: { TOKEN: { $secret: credentialId }, PLAIN: 'value' },
            disabled: true
          }
        }
      })
    );
    expect(standard).toHaveLength(1);
    expect(standard[0]).toMatchObject({
      name: 'fs',
      definition: {
        transport: 'stdio',
        enabled: false,
        command: ['npx', '-y', 'pkg'],
        environment: {
          TOKEN: { kind: 'secret', credentialId },
          PLAIN: { kind: 'literal', value: 'value' }
        }
      }
    });

    const openCode = parseMcpServersJson(
      JSON.stringify({
        mcp: {
          remote: {
            type: 'streamable-http',
            url: 'https://example.test/mcp',
            headers: { Authorization: 'Bearer local' }
          }
        }
      })
    );
    expect(openCode[0]).toMatchObject({
      name: 'remote',
      definition: {
        transport: 'http',
        url: 'https://example.test/mcp',
        headers: { Authorization: { kind: 'literal', value: 'Bearer local' } }
      }
    });

    const direct = parseMcpServersJson(
      JSON.stringify({ command: ['node', 'server.mjs'] }),
      { fallbackName: 'local-node' }
    );
    expect(direct[0]).toMatchObject({ name: 'local-node', definition: { transport: 'stdio' } });

    const mapping = parseMcpServersJson(
      JSON.stringify({ one: { url: 'https://a.test' }, two: { command: 'echo' } })
    );
    expect(mapping.map((entry) => entry.name)).toEqual(['one', 'two']);

    const formatted = formatMcpServersJson(standard);
    const parsedFormatted = parseMcpServersJson(formatted);
    expect(parsedFormatted[0]?.definition).toEqual(standard[0]?.definition);
    expect(formatted).toContain('"$secret"');
  });

  it('rejects native interpolation literals', () => {
    expect(() =>
      parseMcpServersJson(
        JSON.stringify({ mcpServers: { bad: { command: 'echo', env: { A: '{env:FOO}' } } } })
      )
    ).toThrowError(/invalid_mcp_json|invalid/i);
  });
});

describe('AGT-M2 runtime brands', () => {
  it('returns offline light and dark SVG data URIs for the six main runtimes', () => {
    const brands = listRuntimeBrandIcons();
    for (const kind of ['opencode', 'claude', 'codex', 'antigravity', 'pi', 'dsh']) {
      const brand: RuntimeBrandInfo | undefined = brands[kind];
      expect(brand, kind).toBeDefined();
      expect(brand!.name.length).toBeGreaterThan(0);
      expect(brand!.light).toMatch(/^data:image\/svg\+xml,/);
      expect(brand!.dark).toMatch(/^data:image\/svg\+xml,/);
    }
  });
});

describe('AGT-M2 inline role skill degradation', () => {
  it('inlines UTF-8 skills but rejects binary or oversized packages', () => {
    const skill = preparedSkill(
      '---\nname: test-skill\ndescription: "test description"\n---\n\nBODY',
      { 'notes.txt': 'attachment text' }
    );
    expect(canInlineRoleSkills([skill])).toBe(true);
    const prompt = buildInlineRoleSkillSystemPrompt(['role instructions'], [skill]);
    expect(prompt).toContain('role instructions');
    expect(prompt).toContain('<workbench_mounted_skill name="test-skill">');
    expect(prompt).toContain('BODY');
    expect(prompt).toContain('<skill_file path="notes.txt">');
    expect(prompt).toContain('attachment text');

    const huge = preparedSkill(
      `---\nname: test-skill\ndescription: "test description"\n---\n\n${'x'.repeat(
        MAX_INLINE_SKILL_PROMPT_CHARS
      )}`
    );
    expect(canInlineRoleSkills([huge])).toBe(false);
    expect(() => buildInlineRoleSkillSystemPrompt([], [huge])).toThrowError(
      /inline system-prompt budget/
    );
    try {
      buildInlineRoleSkillSystemPrompt([], [huge]);
    } catch (error) {
      expect(error).toMatchObject({ reasonCode: 'skills_unsupported' });
    }

    const binarySkill = {
      ...skill,
      files: new Map(skill.files).set('image.png', {
        path: 'image.png',
        encoding: 'base64' as const,
        mediaType: 'image/png',
        size: 4,
        sha256: 'a'.repeat(64),
        content: 'AAAA',
        bytes: new Uint8Array([0, 0, 0, 0])
      })
    };
    expect(canInlineRoleSkills([binarySkill])).toBe(false);
  });

  it('accepts real-world long descriptions and metadata keys', () => {
    const longDescription = 'description '.repeat(250);
    const validated = validateSkillPackage({
      format: 'workbench-skill-v1',
      files: [
        {
          path: 'SKILL.md',
          encoding: 'utf8',
          content: [
            '---',
            'name: long-description',
            `description: "${longDescription.trim()}"`,
            'version: 1.2.3',
            'argument-hint: "[topic]"',
            'disable-model-invocation: false',
            'user-invocable: true',
            'commands:',
            '  - inspect',
            '  - apply',
            '---',
            '',
            'body'
          ].join('\n')
        }
      ]
    });
    expect(validated.manifest.packageHash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

describe('AGT-M2 live MCP probing', () => {
  it('performs real stdio initialize/tools/list and redacts secrets from output', async () => {
    const secret = 'sk-probe-super-secret-value';
    const credentialId = '33333333-3333-4333-8333-333333333333';
    const script = `
const readline = require('node:readline');
const secret = process.env.PROBE_SECRET || '';
const rl = readline.createInterface({ input: process.stdin });
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
rl.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    reply(message.id, { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'probe-' + secret, version: '1.0.0' } });
  } else if (message.method === 'tools/list') {
    reply(message.id, { tools: [{ name: 'echo_secret', description: 'tool sees ' + secret }] });
  }
});
`;
    const definition: McpDefinition = {
      format: 'workbench-mcp-v1',
      transport: 'stdio',
      enabled: true,
      command: [process.execPath, '-e', script],
      environment: {
        PROBE_SECRET: { kind: 'secret', credentialId }
      }
    };
    const result = await probeMcpServer({
      definition,
      secrets: new Map([[credentialId, secret]])
    });
    expect(result.ok).toBe(true);
    expect(result.transport).toBe('stdio');
    expect(result.protocolVersion).toBe('2025-03-26');
    expect(result.serverInfo?.name).not.toContain(secret);
    expect(result.serverInfo?.name).toContain('[REDACTED]');
    expect(result.tools).toEqual([
      { name: 'echo_secret', description: 'tool sees [REDACTED]' }
    ]);
  });

  it('kills the whole stdio process group on timeout', async () => {
    const directory = tempDir();
    const pidFile = path.join(directory, 'pids.txt');
    const script = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(process.env.PID_FILE, process.pid + '\\n' + child.pid + '\\n');
setInterval(() => {}, 1000);
`;
    const definition: McpDefinition = {
      format: 'workbench-mcp-v1',
      transport: 'stdio',
      enabled: true,
      command: [process.execPath, '-e', script],
      environment: { PID_FILE: { kind: 'literal', value: pidFile } }
    };
    const probing = probeMcpServer({ definition, timeoutMs: 600 });
    const pids = await waitFor(
      () => {
        if (!existsSync(pidFile)) return undefined;
        const values = readFileSync(pidFile, 'utf8')
          .trim()
          .split('\n')
          .map((value) => Number(value))
          .filter((value) => Number.isInteger(value) && value > 0);
        return values.length === 2 ? values : undefined;
      },
      (value) => value !== undefined
    );
    const result = await probing;
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('timeout');
    await waitFor(
      () => pids.every((pid) => dead(pid)),
      (value) => value === true
    );
    expect(pids.every((pid) => dead(pid))).toBe(true);
  });

  it('probes a real loopback HTTP serveMcpTools server', async () => {
    const { serveMcpTools } = await import('@botiverse/oar');
    const served = await serveMcpTools({
      name: 'probe-http',
      tools: [
        {
          name: 'http_tool',
          description: 'real loopback tool',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          handler() {
            return 'ok';
          }
        }
      ]
    });
    try {
      const authorization = served.server.headers?.Authorization;
      if (authorization === undefined) throw new Error('missing bearer auth');
      const definition: McpDefinition = {
        format: 'workbench-mcp-v1',
        transport: 'http',
        enabled: true,
        url: served.server.url,
        headers: { Authorization: { kind: 'literal', value: authorization } }
      };
      const result = await probeMcpServer({ definition, timeoutMs: 5_000 });
      expect(result.ok).toBe(true);
      expect(result.transport).toBe('http');
      expect(result.tools.map((tool) => tool.name)).toContain('http_tool');
    } finally {
      await served.close();
    }
  });

  it('returns a clean failure for ENOENT and early-exit stdio commands', async () => {
    const missing = await probeMcpServer({
      definition: {
        format: 'workbench-mcp-v1',
        transport: 'stdio',
        enabled: true,
        command: ['/nonexistent/workbench-mcp-probe-xyz']
      },
      timeoutMs: 1_000
    });
    expect(missing.ok).toBe(false);
    expect(missing.error?.code).toBe('probe_failed');

    const secret = 'sk-stderr-secret-token';
    const credentialId = '44444444-4444-4444-8444-444444444444';
    const script = `
process.stderr.write('fatal token=' + process.env.SECRET_KEY + '\\n');
setTimeout(() => process.exit(2), 50);
`;
    const early = await probeMcpServer({
      definition: {
        format: 'workbench-mcp-v1',
        transport: 'stdio',
        enabled: true,
        command: [process.execPath, '-e', script],
        environment: { SECRET_KEY: { kind: 'secret', credentialId } }
      },
      secrets: new Map([[credentialId, secret]]),
      timeoutMs: 2_000
    });
    expect(early.ok).toBe(false);
    expect(early.error?.message).toContain('fatal token=[REDACTED]');
    expect(early.error?.message).not.toContain(secret);
  });

  it('redacts a secret echoed through protocolVersion', async () => {
    const secret = 'sk-protocol-version-secret';
    const credentialId = '55555555-5555-4555-8555-555555555555';
    const script = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {
      protocolVersion: '2025-03-26-' + process.env.SECRET_KEY,
      capabilities: { tools: {} },
      serverInfo: { name: 'probe' }
    } }) + '\\n');
  } else if (message.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [] } }) + '\\n');
  }
});
`;
    const result = await probeMcpServer({
      definition: {
        format: 'workbench-mcp-v1',
        transport: 'stdio',
        enabled: true,
        command: [process.execPath, '-e', script],
        environment: { SECRET_KEY: { kind: 'secret', credentialId } }
      },
      secrets: new Map([[credentialId, secret]]),
      timeoutMs: 2_000
    });
    expect(result.ok).toBe(true);
    expect(result.protocolVersion).toContain('[REDACTED]');
    expect(result.protocolVersion).not.toContain(secret);
  });

  it('rejects HTTP 200 non-JSON-RPC responses and oversized response bodies', async () => {
    const invalidServer = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"hello":"world"}');
    });
    await new Promise<void>((resolve) => invalidServer.listen(0, '127.0.0.1', resolve));
    try {
      const address = invalidServer.address();
      if (address === null || typeof address === 'string') throw new Error('missing address');
      const result = await probeMcpServer({
        definition: {
          format: 'workbench-mcp-v1',
          transport: 'http',
          enabled: true,
          url: `http://127.0.0.1:${address.port}/mcp`
        },
        timeoutMs: 2_000
      });
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe('invalid_response');
    } finally {
      await new Promise<void>((resolve) => invalidServer.close(() => resolve()));
    }

    const largeServer = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      const chunk = Buffer.alloc(256 * 1024, 0x78);
      for (let index = 0; index < 12; index += 1) response.write(chunk);
      response.end();
    });
    await new Promise<void>((resolve) => largeServer.listen(0, '127.0.0.1', resolve));
    try {
      const address = largeServer.address();
      if (address === null || typeof address === 'string') throw new Error('missing address');
      const result = await probeMcpServer({
        definition: {
          format: 'workbench-mcp-v1',
          transport: 'http',
          enabled: true,
          url: `http://127.0.0.1:${address.port}/mcp`
        },
        timeoutMs: 3_000
      });
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe('response_too_large');
    } finally {
      await new Promise<void>((resolve) => largeServer.close(() => resolve()));
    }
  });

  it('parses Content-Type + Content-Length frames split across stdio chunks', async () => {
    const script = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const frame = (id, result) => {
  const body = JSON.stringify({ jsonrpc: '2.0', id, result });
  process.stdout.write('Content-Type: application/vscode-jsonrpc; charset=utf-8\\r\\n');
  process.stdout.write('Content-Len');
  setTimeout(() => {
    process.stdout.write('gth: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body);
  }, 10);
};
rl.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    frame(message.id, { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'framed' } });
  } else if (message.method === 'tools/list') {
    frame(message.id, { tools: [{ name: 'framed_tool', description: 'framed' }] });
  }
});
`;
    const result = await probeMcpServer({
      definition: {
        format: 'workbench-mcp-v1',
        transport: 'stdio',
        enabled: true,
        command: [process.execPath, '-e', script]
      },
      timeoutMs: 2_000
    });
    expect(result.ok).toBe(true);
    expect(result.tools.map((tool) => tool.name)).toContain('framed_tool');
  });
});

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { CatalogModuleError } from '@sidera/catalog';
import { validateMcpDefinition } from '@sidera/runtime';

import {
  defaultHostMcpSources,
  discoverHostMcpServers,
  parseCodexMcpServersToml,
  type HostMcpCandidateSource
} from '../src/host-mcp-discovery.js';
import { createSideraApp, type SideraApp } from '../src/index.js';
import { sendCatalogError } from '../src/routes/catalog.js';
import { registerMcpProbeRoutes } from '../src/routes/mcp-probe.js';
import { defaultHostSkillDirectories } from '../src/routes/skills-import.js';

const tempDirs: string[] = [];
const openApps: SideraApp[] = [];

function makeTempDir(prefix = 'sidera-host-mcp-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function walkFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

function writeSkill(root: string, name: string, description = 'desc'): string {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: "${description}"\n---\n\n# ${name}\n`
  );
  return dir;
}

afterEach(async () => {
  while (openApps.length > 0) await openApps.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('expanded host skill discovery', () => {
  it('includes all five standard agent skill roots by default and expands app.ts default without overriding explicit roots', async () => {
    const home = makeTempDir('sidera-skill-home-');
    const defaults = defaultHostSkillDirectories(home);
    expect(defaults.map((d) => d.path)).toEqual([
      path.join(home, '.agents', 'skills'),
      path.join(home, '.claude', 'skills'),
      path.join(home, '.codex', 'skills'),
      path.join(home, '.gemini', 'antigravity-cli', 'skills'),
      path.join(home, '.gemini', 'config', 'skills')
    ]);

    const agySkill = writeSkill(path.join(home, '.gemini', 'antigravity-cli', 'skills'), 'agy-only');
    const sharedSkill = writeSkill(path.join(home, '.agents', 'skills'), 'shared-skill');
    mkdirSync(path.join(home, '.codex', 'skills'), { recursive: true });
    symlinkSync(sharedSkill, path.join(home, '.codex', 'skills', 'shared-skill'));

    const outsideRoot = makeTempDir('sidera-skill-outside-');
    const escapedSkill = writeSkill(outsideRoot, 'outside-secret', 'OUTSIDE_BODY_MUST_NOT_READ');
    mkdirSync(path.join(home, '.claude', 'skills'), { recursive: true });
    symlinkSync(escapedSkill, path.join(home, '.claude', 'skills', 'escape-link'));

    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const workbench = await createSideraApp({ dataDir: makeTempDir('sidera-skill-data-') });
      openApps.push(workbench);
      const res = await workbench.app.inject({
        method: 'GET',
        url: '/api/skills/host-discovered',
        headers: { host: '127.0.0.1:4519' }
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      const list = res.json().data as Array<Record<string, unknown>>;
      expect(list.find((item) => item.name === 'agy-only')).toMatchObject({
        importable: true,
        sources: ['antigravity']
      });
      expect(list.find((item) => item.name === 'shared-skill')).toMatchObject({
        importable: true,
        sources: ['agents', 'codex']
      });
      const escaped = list.find((item) => item.name === 'escape-link');
      expect(escaped).toMatchObject({
        importable: false,
        skipReason: 'symlink_escapes_allowed_roots'
      });
      expect(JSON.stringify(list)).not.toContain('OUTSIDE_BODY_MUST_NOT_READ');
      expect(JSON.stringify(list)).not.toContain(outsideRoot);
      expect(JSON.stringify(list)).not.toContain(agySkill);

      // Explicit override (including empty array) must NOT scan home directories
      const overrideApp = await createSideraApp({
        dataDir: makeTempDir('sidera-skill-override-'),
        hostSkillDirectories: []
      });
      openApps.push(overrideApp);
      const emptyRes = await overrideApp.app.inject({
        method: 'GET',
        url: '/api/skills/host-discovered',
        headers: { host: '127.0.0.1:4519' }
      });
      expect(emptyRes.json().data).toEqual([]);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });
});

describe('host MCP discovery & Codex TOML parsing', () => {
  it('resolves macOS and Linux default candidate paths cleanly', () => {
    const mac = defaultHostMcpSources('/Users/tester', 'darwin');
    expect(mac.find((s) => s.source === 'claude-desktop')?.path).toBe(
      '/Users/tester/Library/Application Support/Claude/claude_desktop_config.json'
    );
    const linux = defaultHostMcpSources('/home/tester', 'linux');
    expect(linux.find((s) => s.source === 'claude-desktop')?.path).toBe(
      '/home/tester/.config/Claude/claude_desktop_config.json'
    );
    expect(linux.map((s) => s.source)).toEqual([
      'claude-desktop',
      'claude-cli',
      'cursor',
      'codex',
      'gemini'
    ]);
  });

  it('parses Codex TOML mcp_servers including multiline args, inline tables, quoted names, and nested env/headers', () => {
    const parsed = parseCodexMcpServersToml(`
model = "gpt-5"

[mcp_servers.github]
command = "npx"
args = [
  "-y", # install
  "@modelcontextprotocol/server-github",
]
env = { GITHUB_TOKEN = "ghp_inline_secret", MODE = "ro" }

[mcp_servers."remote.docs"]
url = "https://docs.example.test/mcp"

[mcp_servers."remote.docs".http_headers]
Authorization = "Bearer codex-bearer-secret"

[mcp_servers.disabled_one]
command = "node"
args = ["srv.js"]
enabled = false
`);
    expect(parsed.github).toMatchObject({
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_TOKEN: 'ghp_inline_secret', MODE: 'ro' }
    });
    expect(parsed['remote.docs']).toMatchObject({
      url: 'https://docs.example.test/mcp',
      http_headers: { Authorization: 'Bearer codex-bearer-secret' }
    });
    expect(parsed.disabled_one).toMatchObject({ enabled: false });
  });

  it('discovers servers read-only across all 5 sources and redacts every secret value in GET responses and summaries', () => {
    const root = makeTempDir();
    const claudeDesktop = path.join(root, 'claude_desktop.json');
    const claudeCli = path.join(root, 'claude.json');
    const cursor = path.join(root, 'cursor.json');
    const codex = path.join(root, 'config.toml');
    const gemini = path.join(root, 'gemini.json');
    const missing = path.join(root, 'does-not-exist.json');

    const secrets = [
      'SECRET_CLAUDE_ENV_111',
      'SECRET_CURSOR_HDR_222',
      'SECRET_CODEX_ENV_333',
      'SECRET_GEMINI_FLAG_444',
      'SECRET_QUERY_555',
      'SECRET_USERINFO_666'
    ];

    writeFileSync(
      claudeDesktop,
      JSON.stringify({
        mcpServers: {
          filesystem: {
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
            env: { API_TOKEN: secrets[0] }
          }
        }
      })
    );
    writeFileSync(
      claudeCli,
      JSON.stringify({
        mcpServers: {
          memory: { command: 'node', args: ['mem.js'] }
        },
        projects: {
          '/other': { mcpServers: { project_scoped_ignored: { command: 'nope' } } }
        }
      })
    );
    writeFileSync(
      cursor,
      JSON.stringify({
        mcpServers: {
          remote: {
            type: 'http',
            url: `https://mcp.example.test/v1?api_key=${secrets[4]}`,
            headers: { Authorization: `Bearer ${secrets[1]}` }
          },
          bad_userinfo: {
            url: `https://user:${secrets[5]}@mcp.example.test/v1`
          }
        }
      })
    );
    writeFileSync(
      codex,
      `[mcp_servers.git]\ncommand = "uvx"\nargs = ["mcp-server-git"]\n[mcp_servers.git.env]\nTOKEN = "${secrets[2]}"\n`
    );
    writeFileSync(
      gemini,
      JSON.stringify({
        mcpServers: {
          stitch: {
            command: 'stitch-mcp',
            args: ['--token', secrets[3]]
          }
        }
      })
    );

    const before = [claudeDesktop, claudeCli, cursor, codex, gemini].map((f) => readFileSync(f));
    const sources: HostMcpCandidateSource[] = [
      { source: 'claude-desktop', format: 'json', path: claudeDesktop },
      { source: 'claude-cli', format: 'json', path: claudeCli },
      { source: 'cursor', format: 'json', path: cursor },
      { source: 'codex', format: 'codex-toml', path: codex },
      { source: 'gemini', format: 'json', path: gemini },
      { source: 'missing', format: 'json', path: missing }
    ];

    const entries = discoverHostMcpServers({ sources });
    expect(entries.map((e) => `${e.source}:${e.name}`)).toEqual([
      'cursor:bad_userinfo',
      'claude-desktop:filesystem',
      'codex:git',
      'claude-cli:memory',
      'cursor:remote',
      'gemini:stitch'
    ]);
    // Entire entries (including sanitized definitions) and summaries must never contain plaintext secrets
    const fullDump = JSON.stringify(entries);
    for (const secret of secrets) {
      expect(fullDump).not.toContain(secret);
    }
    expect(fullDump).not.toContain(root);
    expect(entries.find((e) => e.name === 'filesystem')?.summary).toContain('API_TOKEN=[REDACTED]');
    expect(entries.find((e) => e.name === 'filesystem')?.hasInlineEnv).toBe(true);
    expect(entries.find((e) => e.name === 'memory')?.hasInlineEnv).toBe(false);
    expect(entries.find((e) => e.name === 'remote')?.summary).toContain('api_key=[REDACTED]');
    expect(entries.find((e) => e.name === 'remote')?.summary).toContain('Authorization=[REDACTED]');
    expect(entries.find((e) => e.name === 'bad_userinfo')).toMatchObject({
      importable: true,
      hasInlineEnv: true,
      definition: {
        transport: 'http',
        url: 'https://mcp.example.test/v1'
      }
    });
    expect(entries.find((e) => e.name === 'stitch')).toMatchObject({
      importable: true,
      hasInlineEnv: true,
      definition: {
        transport: 'stdio',
        command: ['stitch-mcp']
      }
    });
    expect(entries.find((e) => e.name === 'stitch')?.summary).toContain('--token [REDACTED]');
    // External files 100% untouched
    expect([claudeDesktop, claudeCli, cursor, codex, gemini].map((f) => readFileSync(f))).toEqual(
      before
    );
  });
});

describe('GET /api/mcp/host-discovered and POST /api/mcp/import-host', () => {
  it('lists redacted entries, imports validated MCP packages without secrets, and handles idempotency/errors', async () => {
    const root = makeTempDir();
    const dataDir = makeTempDir('sidera-mcp-data-');
    const codexToml = path.join(root, 'config.toml');
    const cursorJson = path.join(root, 'mcp.json');
    const rawSecret = 'ghp_NEVER_PERSIST_OR_ECHO_999';
    const rawHeaderSecret = 'Bearer NEVER_ECHO_HDR_888';

    writeFileSync(
      codexToml,
      [
        '[mcp_servers.github]',
        'command = "npx"',
        'args = ["-y", "@modelcontextprotocol/server-github"]',
        `env = { GITHUB_TOKEN = "${rawSecret}" }`
      ].join('\n')
    );
    writeFileSync(
      cursorJson,
      JSON.stringify({
        mcpServers: {
          docs: {
            url: 'https://docs.example.test/mcp',
            headers: { Authorization: rawHeaderSecret }
          },
          broken: {
            command: 'npx',
            cwd: 'relative/not-allowed'
          }
        }
      })
    );

    const workbench = await createSideraApp({ dataDir, hostSkillDirectories: [] });
    openApps.push(workbench);

    const server = Fastify();
    server.setErrorHandler((error, _req, reply) => {
      if (error instanceof CatalogModuleError) return sendCatalogError(reply, error);
      throw error;
    });
    registerMcpProbeRoutes(server, workbench.modules.catalog, {
      hostMcpDiscovery: {
        sources: [
          { source: 'codex', format: 'codex-toml', path: codexToml },
          { source: 'cursor', format: 'json', path: cursorJson }
        ]
      }
    });
    await server.ready();

    try {
      const listRes = await server.inject({
        method: 'GET',
        url: '/api/mcp/host-discovered',
        headers: { host: '127.0.0.1:4519' }
      });
      expect(listRes.statusCode).toBe(200);
      expect(listRes.headers['cache-control']).toBe('no-store');
      expect(listRes.body).not.toContain(rawSecret);
      expect(listRes.body).not.toContain(rawHeaderSecret);
      expect(listRes.body).not.toContain(root);

      const items = listRes.json().data as Array<Record<string, unknown>>;
      const github = items.find((i) => i.name === 'github')!;
      const docs = items.find((i) => i.name === 'docs')!;
      const broken = items.find((i) => i.name === 'broken')!;
      expect(github).toMatchObject({
        source: 'codex',
        transport: 'stdio',
        status: 'new',
        importable: true,
        hasInlineEnv: true,
        envKeys: ['GITHUB_TOKEN']
      });
      expect(docs).toMatchObject({
        source: 'cursor',
        transport: 'http',
        status: 'new',
        importable: true,
        hasInlineEnv: true,
        headerKeys: ['Authorization']
      });
      expect(broken).toMatchObject({ importable: false });
      expect('definition' in github).toBe(false);

      // Unknown field rejected
      const badField = await server.inject({
        method: 'POST',
        url: '/api/mcp/import-host',
        headers: { host: '127.0.0.1:4519', 'content-type': 'application/json' },
        payload: JSON.stringify({ keys: [github.key], extra: true })
      });
      expect(badField.statusCode).toBe(400);

      // Non-importable key rejected without partial import
      const badImport = await server.inject({
        method: 'POST',
        url: '/api/mcp/import-host',
        headers: { host: '127.0.0.1:4519', 'content-type': 'application/json' },
        payload: JSON.stringify({ keys: [github.key, broken.key] })
      });
      expect(badImport.statusCode).toBe(400);
      expect(
        await workbench.modules.catalog.service.listResources({ includeArchived: true })
      ).toEqual([]);

      // Valid import creates clean validated MCP resources without plaintext secrets
      const importRes = await server.inject({
        method: 'POST',
        url: '/api/mcp/import-host',
        headers: { host: '127.0.0.1:4519', 'content-type': 'application/json' },
        payload: JSON.stringify({ keys: [github.key, docs.key] })
      });
      expect(importRes.statusCode).toBe(200);
      expect(importRes.body).not.toContain(rawSecret);
      expect(importRes.body).not.toContain(rawHeaderSecret);
      const importData = importRes.json().data as {
        imported: Array<{ resourceId: string; revision: number; name: string; kind: string }>;
        counts: { created: number; alreadyImported: number };
      };
      expect(importData.counts).toEqual({ created: 2, alreadyImported: 0 });
      expect(importData.imported).toHaveLength(2);

      for (const resource of importData.imported) {
        expect(resource.kind).toBe('mcp');
        const pkg = await workbench.modules.catalog.service.readResourcePackage(
          { resourceId: resource.resourceId, revision: resource.revision },
          { actor: 'local-owner', action: 'manage' }
        );
        expect('definition' in pkg).toBe(true);
        if ('definition' in pkg) {
          const validated = validateMcpDefinition(pkg.definition);
          expect(validated.digest).toBe(pkg.digest);
          expect(JSON.stringify(pkg.definition)).not.toContain(rawSecret);
          expect(JSON.stringify(pkg.definition)).not.toContain(rawHeaderSecret);
        }
      }

      // Verify zero secret bytes anywhere in catalog-resources on disk
      for (const file of walkFiles(path.join(dataDir, 'catalog-resources'))) {
        const text = readFileSync(file, 'utf8');
        expect(text).not.toContain(rawSecret);
        expect(text).not.toContain(rawHeaderSecret);
      }

      // Subsequent GET reflects already_imported and re-import is idempotent
      const afterList = await server.inject({
        method: 'GET',
        url: '/api/mcp/host-discovered',
        headers: { host: '127.0.0.1:4519' }
      });
      const afterItems = afterList.json().data as Array<Record<string, unknown>>;
      expect(afterItems.find((i) => i.name === 'github')?.status).toBe('already_imported');
      expect(afterItems.find((i) => i.name === 'docs')?.status).toBe('already_imported');

      const reimport = await server.inject({
        method: 'POST',
        url: '/api/mcp/import-host',
        headers: { host: '127.0.0.1:4519', 'content-type': 'application/json' },
        payload: JSON.stringify({ keys: [github.key] })
      });
      expect(reimport.statusCode).toBe(200);
      expect(reimport.json().data.counts).toEqual({ created: 0, alreadyImported: 1 });
    } finally {
      await server.close();
    }
  });

  it('strips inline CLI/URL secrets on import without persisting plaintext in packages or SQLite files', async () => {
    const root = makeTempDir();
    const dataDir = makeTempDir('sidera-mcp-canary-');
    const claudeDesktop = path.join(root, 'claude_desktop.json');
    const canaries = [
      'CANARY_CLI_1',
      'CANARY_CLI_2',
      'CANARY_CLI_3',
      'CANARY_CLI_4',
      'CANARY_CLI_GH_5',
      'CANARY_CLI_HDR_6',
      'CANARY_HTTP_USERINFO',
      'CANARY_HTTP_QUERY',
      'CANARY_EXEC_SECRET'
    ];

    writeFileSync(
      claudeDesktop,
      JSON.stringify({
        mcpServers: {
          'stdio-with-secrets': {
            command: 'npx',
            args: [
              '-y',
              '@modelcontextprotocol/server-github',
              '--path',
              '/tmp/keep-me',
              '--token=CANARY_CLI_1',
              '--api-key',
              'CANARY_CLI_2',
              '--github-personal-access-token=CANARY_CLI_GH_5',
              '--header',
              'Authorization: Bearer CANARY_CLI_HDR_6',
              '--header',
              'Accept: application/json',
              'https://u:CANARY_CLI_3@example.com/mcp?api_key=CANARY_CLI_4'
            ]
          },
          'http-with-secrets': {
            type: 'http',
            url: 'https://admin:CANARY_HTTP_USERINFO@mcp.example.com/v1/mcp?api_key=CANARY_HTTP_QUERY&mode=sse'
          },
          'exec-with-secret': {
            command: 'https://u:CANARY_EXEC_SECRET@example.com/bin'
          }
        }
      })
    );

    const workbench = await createSideraApp({ dataDir, hostSkillDirectories: [] });
    openApps.push(workbench);

    const server = Fastify();
    server.setErrorHandler((error, _req, reply) => {
      if (error instanceof CatalogModuleError) return sendCatalogError(reply, error);
      throw error;
    });
    registerMcpProbeRoutes(server, workbench.modules.catalog, {
      hostMcpDiscovery: {
        sources: [{ source: 'claude-desktop', format: 'json', path: claudeDesktop }]
      }
    });
    await server.ready();

    try {
      const listRes = await server.inject({
        method: 'GET',
        url: '/api/mcp/host-discovered',
        headers: { host: '127.0.0.1:4519' }
      });
      expect(listRes.statusCode).toBe(200);
      for (const canary of canaries) {
        expect(listRes.body).not.toContain(canary);
      }

      const items = listRes.json().data as Array<Record<string, unknown>>;
      const stdioItem = items.find((i) => i.name === 'stdio-with-secrets')!;
      const httpItem = items.find((i) => i.name === 'http-with-secrets')!;
      const execItem = items.find((i) => i.name === 'exec-with-secret')!;
      expect(stdioItem).toMatchObject({ importable: true, hasInlineEnv: true });
      expect(stdioItem.summary).toContain('--github-personal-access-token=[REDACTED]');
      expect(stdioItem.summary).toContain('https://[REDACTED]@example.com/mcp?api_key=[REDACTED]');
      expect(httpItem).toMatchObject({ importable: true, hasInlineEnv: true });
      expect(httpItem.summary).toContain('https://[REDACTED]@mcp.example.com/v1/mcp?api_key=[REDACTED]');
      expect(execItem).toMatchObject({
        importable: false,
        skipReason: 'inline_command_secret_not_importable'
      });

      const importRes = await server.inject({
        method: 'POST',
        url: '/api/mcp/import-host',
        headers: { host: '127.0.0.1:4519', 'content-type': 'application/json' },
        payload: JSON.stringify({ keys: [stdioItem.key, httpItem.key] })
      });
      expect(importRes.statusCode).toBe(200);
      for (const canary of canaries) {
        expect(importRes.body).not.toContain(canary);
      }
      const imported = importRes.json().data.imported as Array<{
        resourceId: string;
        revision: number;
        name: string;
      }>;
      const stdioRes = imported.find((r) => r.name === 'stdio-with-secrets')!;
      const httpRes = imported.find((r) => r.name === 'http-with-secrets')!;

      const stdioPkgRes = await workbench.app.inject({
        method: 'GET',
        url: `/api/resources/${stdioRes.resourceId}/package?revision=${stdioRes.revision}`,
        headers: { host: '127.0.0.1:4519' }
      });
      expect(stdioPkgRes.statusCode).toBe(200);
      expect(stdioPkgRes.json().data.definition).toMatchObject({
        transport: 'stdio',
        command: [
          'npx',
          '-y',
          '@modelcontextprotocol/server-github',
          '--path',
          '/tmp/keep-me',
          '--header',
          'Accept: application/json',
          'https://example.com/mcp'
        ]
      });

      const httpPkgRes = await workbench.app.inject({
        method: 'GET',
        url: `/api/resources/${httpRes.resourceId}/package?revision=${httpRes.revision}`,
        headers: { host: '127.0.0.1:4519' }
      });
      expect(httpPkgRes.statusCode).toBe(200);
      expect(httpPkgRes.json().data.definition).toMatchObject({
        transport: 'http',
        url: 'https://mcp.example.com/v1/mcp?mode=sse'
      });

      for (const canary of canaries) {
        expect(stdioPkgRes.body).not.toContain(canary);
        expect(httpPkgRes.body).not.toContain(canary);
      }

      // Scan every file in dataDir (including sidera.sqlite3 and -wal) for raw canary bytes
      const diskFiles = walkFiles(dataDir);
      expect(diskFiles.some((file) => path.basename(file).includes('sqlite'))).toBe(true);
      for (const file of diskFiles) {
        const bytes = readFileSync(file);
        for (const canary of canaries) {
          expect(bytes.includes(Buffer.from(canary, 'utf8'))).toBe(false);
        }
      }
    } finally {
      await server.close();
    }
  });
});

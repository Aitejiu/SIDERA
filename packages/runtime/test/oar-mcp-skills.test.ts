import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  WORKBENCH_SKILLS_MCP_SERVER_NAME,
  createRuntimeModule,
  runtimeMigrations,
  validateMcpDefinition,
  validateSkillPackage,
  type McpDefinition,
  type RuntimeDatabase,
  type RuntimeResourceReader,
  type RuntimeSecretReader
} from '../src/index.js';
import {
  CREDENTIAL_ID,
  SCOPE_ID,
  SECRET,
  createScriptedOarAdapter,
  temporaryDirectory,
  workspace
} from './oar-test-helpers.js';

const directories: string[] = [];

function trackedDir(prefix = 'workbench-oar-mcp-'): string {
  const dir = temporaryDirectory(prefix);
  directories.push(dir);
  return dir;
}

function createDb(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

function walkFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(full));
    else files.push(full);
  }
  return files;
}

async function mcpJsonRpc(
  url: string,
  headers: Readonly<Record<string, string>>,
  method: string,
  params?: Record<string, unknown>,
  id = 1
): Promise<{ status: number; body: Record<string, any> }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      ...(params === undefined ? {} : { params })
    })
  });
  const text = await response.text();
  if (response.status !== 200) {
    return { status: response.status, body: { raw: text } };
  }
  // Streamable HTTP MCP may respond with JSON directly or SSE `data: {...}`
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    return { status: response.status, body: JSON.parse(trimmed) as Record<string, any> };
  }
  const dataLine = trimmed
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.startsWith('data:'));
  if (!dataLine) {
    throw new Error(`Unexpected MCP HTTP response: ${text}`);
  }
  return {
    status: response.status,
    body: JSON.parse(dataLine.slice('data:'.length).trim()) as Record<string, any>
  };
}

afterEach(() => {
  for (const dir of directories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('OAR-2 authSource, in-memory secret isolation, and Pi+stdio MCP env boundary', () => {
  it('enforces native_current vs workbench_credential with in-memory-only secret injection and zero persistence', async () => {
    const root = trackedDir('workbench-oar-auth-');
    const ws = workspace(root, 'project');
    const dataRoot = path.join(root, 'runtime');
    const db = createDb();

    const secretReadSpy = vi.fn(async (_ctx, credentialId: string) => ({
      credentialId,
      version: 3,
      value: SECRET
    }));
    const harness = createScriptedOarAdapter();
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot,
      secretReader: { read: secretReadSpy } satisfies RuntimeSecretReader,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });

    const previousHostSecret = process.env.WB_UNRELATED_HOST_SECRET;
    process.env.WB_UNRELATED_HOST_SECRET = 'must-be-cleared';
    try {
      const codex = await runtime.installations.register({
        executablePath: '/opt/codex',
        kind: 'codex'
      });

      // native_current rejects non-empty credentialIds with auth_source_conflict before secret read
      await expect(
        runtime.nativeSessions.prepare({
          runtimeId: codex.runtimeId,
          scopeId: SCOPE_ID,
          workspaceDirectory: ws,
          settings: {
            roleRevision: 1,
            scopeId: SCOPE_ID,
            authSource: 'native_current',
            credentialIds: [CREDENTIAL_ID],
            model: { providerId: 'openai', modelId: 'gpt-5' },
            instructions: [],
            skills: [],
            mcp: []
          }
        })
      ).rejects.toMatchObject({ reasonCode: 'auth_source_conflict' });
      expect(secretReadSpy).not.toHaveBeenCalled();

      // workbench_credential with unsupported provider fails BEFORE secretReader.read
      await expect(
        runtime.nativeSessions.prepare({
          runtimeId: codex.runtimeId,
          scopeId: SCOPE_ID,
          workspaceDirectory: ws,
          settings: {
            roleRevision: 1,
            scopeId: SCOPE_ID,
            authSource: 'workbench_credential',
            credentialIds: [CREDENTIAL_ID],
            model: { providerId: 'unknown-provider', modelId: 'x' },
            instructions: [],
            skills: [],
            mcp: []
          }
        })
      ).rejects.toMatchObject({ reasonCode: 'credential_env_unsupported' });
      expect(secretReadSpy).not.toHaveBeenCalled();

      // workbench_credential for openai matches real OAR Codex credentials.env (OPENAI_API_KEY)
      const prep = await runtime.nativeSessions.prepare({
        runtimeId: codex.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws,
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'workbench_credential',
          credentialIds: [CREDENTIAL_ID],
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(secretReadSpy).toHaveBeenCalledTimes(1);
      expect(secretReadSpy).toHaveBeenCalledWith(
        expect.objectContaining({ purpose: 'model-provider', scopeId: SCOPE_ID }),
        CREDENTIAL_ID
      );

      const session = await runtime.nativeSessions.createSession({
        preparationId: prep.preparationId
      });
      const openOpts = harness.openedSessions[0]!.options;
      expect(openOpts.env?.OPENAI_API_KEY).toBe(SECRET);
      expect(openOpts.env?.WB_UNRELATED_HOST_SECRET).toBeNull();

      // Secret MUST NOT appear in returned DTOs, SQLite tables, or any file under dataRoot
      expect(JSON.stringify(prep)).not.toContain(SECRET);
      expect(JSON.stringify(session)).not.toContain(SECRET);
      const dbDump = [
        ...db.prepare('SELECT * FROM runtime_preparations').all(),
        ...db.prepare('SELECT * FROM runtime_sessions').all()
      ];
      expect(JSON.stringify(dbDump)).not.toContain(SECRET);
      for (const file of walkFiles(dataRoot)) {
        expect(readFileSync(file, 'utf8')).not.toContain(SECRET);
      }
    } finally {
      if (previousHostSecret === undefined) delete process.env.WB_UNRELATED_HOST_SECRET;
      else process.env.WB_UNRELATED_HOST_SECRET = previousHostSecret;
      await runtime.close();
      db.close();
    }
  });

  it('strips unrelated ambient host env via null even for Pi + stdio MCP (R1-02)', async () => {
    const root = trackedDir('workbench-oar-pi-mcp-');
    const ws = workspace(root, 'project');
    const db = createDb();

    const stdioDef: McpDefinition = {
      format: 'workbench-mcp-v1',
      transport: 'stdio',
      command: ['/usr/bin/env', 'echo'],
      environment: { FOO: { kind: 'literal', value: 'bar' } },
      enabled: true
    };
    const httpDef: McpDefinition = {
      format: 'workbench-mcp-v1',
      transport: 'http',
      url: 'http://127.0.0.1:9999/mcp',
      enabled: true
    };
    const validatedStdio = validateMcpDefinition(stdioDef);
    const validatedHttp = validateMcpDefinition(httpDef);
    const stdioResId = randomUUID();
    const httpResId = randomUUID();

    const resourceReader: RuntimeResourceReader = {
      async read(_ctx, selection) {
        return {
          skills: [],
          mcp: selection.mcp.map((pin) => ({
            pin,
            definition: pin.resourceId === stdioResId ? validatedStdio : validatedHttp
          }))
        };
      }
    };

    const harness = createScriptedOarAdapter();
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: { async read() { throw new Error('unused'); } },
      resourceReader,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });

    const previousKey = process.env.WB_PI_HOST_MARKER;
    process.env.WB_PI_HOST_MARKER = 'host-val';
    try {
      const pi = await runtime.installations.register({
        executablePath: '/opt/pi',
        kind: 'pi'
      });

      // Case 1: Pi + stdio MCP -> unrelated host sentinel IS stripped via null (R1-02)
      const prepStdio = await runtime.nativeSessions.prepare({
        runtimeId: pi.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws,
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: [
            {
              name: 'local-stdio',
              transport: 'stdio',
              resourceId: stdioResId,
              revision: 1,
              digest: validatedStdio.digest,
              enabled: true
            }
          ]
        }
      });
      await runtime.nativeSessions.createSession({ preparationId: prepStdio.preparationId });
      const stdioEnv = harness.openedSessions[0]!.options.env ?? {};
      expect(stdioEnv.WB_PI_HOST_MARKER).toBeNull();
      expect(harness.openedSessions[0]!.options.mcpServers).toEqual([
        { name: 'local-stdio', command: '/usr/bin/env', args: ['echo'], env: { FOO: 'bar' } }
      ]);

      // Case 2: Pi + HTTP-only MCP -> unrelated host keys ARE cleared via null
      const prepHttp = await runtime.nativeSessions.prepare({
        runtimeId: pi.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws,
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: [
            {
              name: 'remote-http',
              transport: 'http',
              resourceId: httpResId,
              revision: 1,
              digest: validatedHttp.digest,
              enabled: true
            }
          ]
        }
      });
      await runtime.nativeSessions.createSession({ preparationId: prepHttp.preparationId });
      expect(harness.openedSessions[1]!.options.env?.WB_PI_HOST_MARKER).toBeNull();
    } finally {
      if (previousKey === undefined) delete process.env.WB_PI_HOST_MARKER;
      else process.env.WB_PI_HOST_MARKER = previousKey;
      await runtime.close();
      db.close();
    }
  });
});

describe('OAR-2 MCP delivery and fail-closed transport/credential checks', () => {
  it('resolves stdio and http MCP secrets in memory, skips disabled MCPs, and fails closed on unsupported transport/credentials', async () => {
    const root = trackedDir('workbench-oar-mcp-delivery-');
    const ws = workspace(root, 'project');
    const db = createDb();

    const mcpCredId = randomUUID();
    const disabledCredId = randomUUID();
    const httpResId = randomUUID();
    const disabledResId = randomUUID();

    const httpDef: McpDefinition = {
      format: 'workbench-mcp-v1',
      transport: 'http',
      url: 'https://mcp.example.invalid/endpoint',
      headers: {
        Authorization: { kind: 'secret', credentialId: mcpCredId },
        'X-Mode': { kind: 'literal', value: 'strict' }
      },
      enabled: true
    };
    const disabledDef: McpDefinition = {
      format: 'workbench-mcp-v1',
      transport: 'stdio',
      command: ['/usr/bin/env', 'disabled-tool'],
      environment: { TOKEN: { kind: 'secret', credentialId: disabledCredId } },
      enabled: false
    };
    const valHttp = validateMcpDefinition(httpDef);
    const valDisabled = validateMcpDefinition(disabledDef);

    const secretReadSpy = vi.fn(async (_ctx, credentialId: string) => ({
      credentialId,
      version: 2,
      value: `Bearer mcp-secret-${credentialId}`
    }));
    const resourceReader: RuntimeResourceReader = {
      async read(_ctx, selection) {
        return {
          skills: [],
          mcp: selection.mcp.map((pin) => ({
            pin,
            definition: pin.resourceId === httpResId ? valHttp : valDisabled
          }))
        };
      }
    };

    const harness = createScriptedOarAdapter({
      refusedSessionOptions: (kind) =>
        kind === 'devin' ? { mcpServerCredentials: 'Devin refuses MCP credentials' } : {}
    });
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: { read: secretReadSpy },
      resourceReader,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });

    try {
      const dsh = await runtime.installations.register({ executablePath: '/opt/dsh', kind: 'dsh' });
      const devin = await runtime.installations.register({
        executablePath: '/opt/devin',
        kind: 'devin'
      });
      const codex = await runtime.installations.register({
        executablePath: '/opt/codex',
        kind: 'codex'
      });

      const mcpPins = [
        {
          name: 'docs-http',
          transport: 'http' as const,
          resourceId: httpResId,
          revision: 1,
          digest: valHttp.digest,
          enabled: true
        },
        {
          name: 'disabled-stdio',
          transport: 'stdio' as const,
          resourceId: disabledResId,
          revision: 1,
          digest: valDisabled.digest,
          enabled: false
        }
      ];

      // dsh has mcpTransports: [] -> fails closed BEFORE secret read
      await expect(
        runtime.nativeSessions.prepare({
          runtimeId: dsh.runtimeId,
          scopeId: SCOPE_ID,
          workspaceDirectory: ws,
          settings: {
            roleRevision: 1,
            scopeId: SCOPE_ID,
            authSource: 'native_current',
            model: { providerId: 'deepseek', modelId: 'deepseek-chat' },
            instructions: [],
            skills: [],
            mcp: mcpPins
          }
        })
      ).rejects.toMatchObject({ reasonCode: 'mcp_transport_unsupported' });
      expect(secretReadSpy).not.toHaveBeenCalled();

      // devin refuses mcpServerCredentials -> fails closed BEFORE secret read
      await expect(
        runtime.nativeSessions.prepare({
          runtimeId: devin.runtimeId,
          scopeId: SCOPE_ID,
          workspaceDirectory: ws,
          settings: {
            roleRevision: 1,
            scopeId: SCOPE_ID,
            authSource: 'native_current',
            model: { providerId: 'devin', modelId: 'devin-1' },
            instructions: [],
            skills: [],
            mcp: mcpPins
          }
        })
      ).rejects.toMatchObject({ reasonCode: 'mcp_credentials_unsupported' });
      expect(secretReadSpy).not.toHaveBeenCalled();

      // codex succeeds, reads ONLY enabled MCP credential, omits disabled MCP from OAR mcpServers
      const prep = await runtime.nativeSessions.prepare({
        runtimeId: codex.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws,
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: mcpPins
        }
      });
      expect(secretReadSpy).toHaveBeenCalledTimes(1);
      expect(secretReadSpy).toHaveBeenCalledWith(
        expect.objectContaining({ purpose: 'mcp' }),
        mcpCredId
      );

      await runtime.nativeSessions.createSession({ preparationId: prep.preparationId });
      expect(harness.openedSessions[0]!.options.mcpServers).toEqual([
        {
          name: 'docs-http',
          type: 'http',
          url: 'https://mcp.example.invalid/endpoint',
          headers: {
            Authorization: `Bearer mcp-secret-${mcpCredId}`,
            'X-Mode': 'strict'
          }
        }
      ]);
      // Secret never persisted in SQLite or returned DTO
      expect(JSON.stringify(prep)).not.toContain(`mcp-secret-${mcpCredId}`);
      const resources = await runtime.nativeSessions.getPreparationResources(prep.preparationId);
      expect(resources.status).toBe('unverified');
      expect(resources.observedAt).toBeUndefined();
      expect(resources.inspectedAt).toBeTruthy();
      expect(resources.resources.find((r) => r.name === 'disabled-stdio')).toMatchObject({
        status: 'not_reported',
        observed: false,
        verified: true
      });
      expect(resources.resources.find((r) => r.name === 'docs-http')).toMatchObject({
        status: 'not_reported',
        observed: false,
        verified: true
      });
    } finally {
      await runtime.close();
      db.close();
    }
  });
});

describe('OAR-2 on-demand Role Skills via real @botiverse/oar serveMcpTools', () => {
  it('mounts only catalog index in appendSystemPrompt, serves real HTTP MCP skill tools with Bearer auth, rejects traversal, and closes cleanly', async () => {
    const root = trackedDir('workbench-oar-skills-');
    const ws = workspace(root, 'project');
    const db = createDb();

    const skillResId = randomUUID();
    const skillBody = [
      '---',
      'name: release-checklist',
      'description: "Verify build and changelog before cutting a release."',
      '---',
      '',
      '# Release Checklist',
      'FULL_BODY_SECRET_SENTINEL_NEVER_IN_FIRST_SCREEN_PROMPT'
    ].join('\n');
    const helperBody = 'step-1: run tests\nstep-2: tag version\n';
    const validatedSkill = validateSkillPackage({
      format: 'workbench-skill-v1',
      files: [
        { path: 'SKILL.md', encoding: 'utf8', content: skillBody },
        { path: 'guides/steps.txt', encoding: 'utf8', content: helperBody }
      ]
    });
    const oversizedSkill = validateSkillPackage({
      format: 'workbench-skill-v1',
      files: [
        {
          path: 'SKILL.md',
          encoding: 'utf8',
          content: [
            '---',
            'name: oversized-skill',
            'description: "Oversized inline skill."',
            '---',
            '',
            'x'.repeat(25_000)
          ].join('\n')
        }
      ]
    });

    const resourceReader: RuntimeResourceReader = {
      async read(_ctx, selection) {
        return {
          skills: selection.skills.map((pin) => {
            const pkg = pin.name === 'oversized-skill' ? oversizedSkill : validatedSkill;
            return {
              pin,
              package: {
                format: 'workbench-skill-v1',
                files: pkg.files.map((f) => ({
                  path: f.path,
                  encoding: 'utf8' as const,
                  content: f.content
                }))
              }
            };
          }),
          mcp: []
        };
      }
    };

    const harness = createScriptedOarAdapter({
      refusedSessionOptions: (kind) =>
        kind === 'codebuddy'
          ? { appendSystemPrompt: 'CodeBuddy refuses appendSystemPrompt' }
          : {}
    });
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: { async read() { throw new Error('unused'); } },
      resourceReader,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });

    const skillPin = {
      name: 'release-checklist',
      resourceId: skillResId,
      revision: 1,
      digest: validatedSkill.manifest.packageHash
    };

    try {
      // Fail-closed: runtime refusing appendSystemPrompt rejects skills_unsupported
      const codebuddy = await runtime.installations.register({
        executablePath: '/opt/codebuddy',
        kind: 'codebuddy'
      });
      await expect(
        runtime.nativeSessions.prepare({
          runtimeId: codebuddy.runtimeId,
          scopeId: SCOPE_ID,
          workspaceDirectory: ws,
          settings: {
            roleRevision: 1,
            scopeId: SCOPE_ID,
            authSource: 'native_current',
            model: { providerId: 'codebuddy', modelId: 'cb-1' },
            instructions: [],
            skills: [skillPin],
            mcp: []
          }
        })
      ).rejects.toMatchObject({ reasonCode: 'skills_unsupported' });

      // No HTTP MCP transport (dsh): a small UTF-8 skill degrades to inline
      // appendSystemPrompt and opens without the local MCP server.
      const dsh = await runtime.installations.register({
        executablePath: '/opt/dsh',
        kind: 'dsh'
      });
      const dshPrep = await runtime.nativeSessions.prepare({
        runtimeId: dsh.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws,
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'deepseek', modelId: 'deepseek-chat' },
          instructions: ['Inline role policy.'],
          skills: [skillPin],
          mcp: []
        }
      });
      await runtime.nativeSessions.createSession({ preparationId: dshPrep.preparationId });
      const dshOpen = harness.openedSessions.at(-1)!;
      expect(dshOpen.kind).toBe('dsh');
      expect(dshOpen.options.appendSystemPrompt).toContain('Inline role policy.');
      expect(dshOpen.options.appendSystemPrompt).toContain(
        'FULL_BODY_SECRET_SENTINEL_NEVER_IN_FIRST_SCREEN_PROMPT'
      );
      expect(dshOpen.options.appendSystemPrompt).toContain('step-1: run tests');
      expect(
        dshOpen.options.mcpServers?.some(
          (server) => server.name === WORKBENCH_SKILLS_MCP_SERVER_NAME
        ) ?? false
      ).toBe(false);

      // An inline package above the 24,000-character budget still fails closed.
      await expect(
        runtime.nativeSessions.prepare({
          runtimeId: dsh.runtimeId,
          scopeId: SCOPE_ID,
          workspaceDirectory: ws,
          settings: {
            roleRevision: 1,
            scopeId: SCOPE_ID,
            authSource: 'native_current',
            model: { providerId: 'deepseek', modelId: 'deepseek-chat' },
            instructions: [],
            skills: [
              {
                name: 'oversized-skill',
                resourceId: randomUUID(),
                revision: 1,
                digest: oversizedSkill.manifest.packageHash
              }
            ],
            mcp: []
          }
        })
      ).rejects.toMatchObject({ reasonCode: 'skills_unsupported' });

      // Supported runtime (codex) opens real serveMcpTools HTTP MCP server on demand
      const codex = await runtime.installations.register({
        executablePath: '/opt/codex',
        kind: 'codex'
      });
      const prep = await runtime.nativeSessions.prepare({
        runtimeId: codex.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws,
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: ['Follow role policy.'],
          skills: [skillPin],
          mcp: []
        }
      });
      await runtime.nativeSessions.createSession({ preparationId: prep.preparationId });

      const codexOpen = harness.openedSessions.find((session) => session.kind === 'codex');
      expect(codexOpen).toBeDefined();
      const openOpts = codexOpen!.options;
      // First-screen prompt includes ONLY catalog metadata, NEVER full SKILL.md body!
      expect(openOpts.appendSystemPrompt).toContain('Follow role policy.');
      expect(openOpts.appendSystemPrompt).toContain('release-checklist');
      expect(openOpts.appendSystemPrompt).toContain(
        'Verify build and changelog before cutting a release.'
      );
      expect(openOpts.appendSystemPrompt).not.toContain(
        'FULL_BODY_SECRET_SENTINEL_NEVER_IN_FIRST_SCREEN_PROMPT'
      );

      // Mounted MCP server is real HTTP serveMcpTools with Bearer auth
      const skillsServer = openOpts.mcpServers?.find(
        (server) => server.name === WORKBENCH_SKILLS_MCP_SERVER_NAME
      );
      expect(skillsServer).toBeDefined();
      expect(skillsServer && 'type' in skillsServer && skillsServer.type).toBe('http');
      if (!skillsServer || !('type' in skillsServer) || skillsServer.type !== 'http') {
        throw new Error('Expected HTTP MCP server for role skills');
      }
      const headers = skillsServer.headers ?? {};
      expect(headers.Authorization).toMatch(/^Bearer /);

      // Missing/wrong Bearer token rejected with 401
      const unauth = await mcpJsonRpc(skillsServer.url, {}, 'tools/list', {}, 1);
      expect(unauth.status).toBe(401);
      const wrongAuth = await mcpJsonRpc(
        skillsServer.url,
        { Authorization: 'Bearer wrong-token' },
        'tools/list',
        {},
        2
      );
      expect(wrongAuth.status).toBe(401);

      // Authorized tools/list exposes both read-only skill tools
      const listed = await mcpJsonRpc(skillsServer.url, headers, 'tools/list', {}, 3);
      expect(listed.status).toBe(200);
      const toolNames = (listed.body.result?.tools as Array<{ name: string }>).map((t) => t.name);
      expect(toolNames).toEqual(expect.arrayContaining(['read_role_skill', 'read_role_skill_file']));

      // read_role_skill returns pinned SKILL.md and file manifest
      const readSkill = await mcpJsonRpc(
        skillsServer.url,
        headers,
        'tools/call',
        { name: 'read_role_skill', arguments: { skillName: 'release-checklist' } },
        4
      );
      expect(readSkill.status).toBe(200);
      const skillText = String(readSkill.body.result?.content?.[0]?.text ?? '');
      expect(skillText).toContain('FULL_BODY_SECRET_SENTINEL_NEVER_IN_FIRST_SCREEN_PROMPT');
      expect(skillText).toContain('guides/steps.txt');

      // read_role_skill rejects unmounted skill name
      const missingSkill = await mcpJsonRpc(
        skillsServer.url,
        headers,
        'tools/call',
        { name: 'read_role_skill', arguments: { skillName: 'not-mounted' } },
        5
      );
      expect(missingSkill.body.result?.isError).toBe(true);

      // read_role_skill_file returns bundled file
      const readFile = await mcpJsonRpc(
        skillsServer.url,
        headers,
        'tools/call',
        {
          name: 'read_role_skill_file',
          arguments: { skillName: 'release-checklist', relativePath: 'guides/steps.txt' }
        },
        6
      );
      expect(readFile.status).toBe(200);
      expect(String(readFile.body.result?.content?.[0]?.text ?? '')).toContain(
        'step-1: run tests'
      );

      // read_role_skill_file rejects path traversal and absolute paths
      for (const badPath of ['../etc/passwd', '/etc/passwd', 'guides/../../secret', 'missing.txt']) {
        const bad = await mcpJsonRpc(
          skillsServer.url,
          headers,
          'tools/call',
          {
            name: 'read_role_skill_file',
            arguments: { skillName: 'release-checklist', relativePath: badPath }
          },
          7
        );
        expect(bad.body.result?.isError).toBe(true);
      }

      // Closing runtime closes the real HTTP MCP server port
      await runtime.close();
      await expect(fetch(skillsServer.url, { method: 'POST', headers })).rejects.toThrow();
    } finally {
      await runtime.close().catch(() => undefined);
      db.close();
    }
  });
});

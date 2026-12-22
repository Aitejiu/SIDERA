import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startLocalHttpMcpServer, type LocalHttpMcpServer } from '@sidera/agent';
import { createSideraServer, type SideraServerInstance } from '../src/index.js';
import type { OarVersionCheckerPort, OarVersionStatus } from '../src/shared/oar-version-checker.js';
import {
  cleanupTempDirs,
  createStubRuntimeEngine,
  makeTempDir,
  writeFile,
  type StubRuntimeEngineConfig
} from './test-helpers.js';

const servers: SideraServerInstance[] = [];
const mcpServers: LocalHttpMcpServer[] = [];

afterEach(async () => {
  for (const mcp of mcpServers.splice(0).reverse()) {
    try {
      await mcp.close();
    } catch {
      // Best-effort cleanup.
    }
  }
  for (const server of servers.splice(0).reverse()) {
    try {
      await server.close();
    } catch {
      // Best-effort cleanup.
    }
  }
  cleanupTempDirs();
});

function makeOarChecker(status?: Partial<OarVersionStatus>): OarVersionCheckerPort {
  return {
    async check(): Promise<OarVersionStatus> {
      return {
        packageName: '@botiverse/oar',
        installedVersion: '0.143.0',
        latestVersion: '0.150.0',
        updateAvailable: true,
        ...status
      };
    }
  };
}

async function makeServer(options: {
  readonly dataDir?: string;
  readonly stubConfig?: StubRuntimeEngineConfig;
  readonly oarChecker?: OarVersionCheckerPort;
} = {}) {
  const dataDir = options.dataDir ?? makeTempDir('sdr-l4-studio-data-');
  const cwd = makeTempDir('sdr-l4-studio-cwd-');
  const runtimeEngine = createStubRuntimeEngine(options.stubConfig);
  const server = await createSideraServer({
    dataDir,
    defaultWorkspaceCwd: cwd,
    runtimeEngine,
    ...(options.oarChecker !== undefined ? { oarVersionChecker: options.oarChecker } : {})
  });
  servers.push(server);
  return { server, dataDir, cwd, runtimeEngine, app: server.app };
}

describe('L4-A runtimes module', () => {
  it('lists runtimes, validates binary paths with shims/env propagation, probes, reads models/usage, and checks updates on demand', async () => {
    const runtimeEngineConfig: StubRuntimeEngineConfig = {
      models: {
        claude: [{ id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5' }]
      },
      usages: {
        claude: {
          runtimeId: 'claude',
          planName: 'Pro',
          windows: [{ label: '5h', remainingPercent: 80 }]
        }
      },
      authStatuses: {
        codex: { authenticated: true, method: 'api-key', accountLabel: 'dev@example.com' }
      },
      updates: {
        claude: {
          runtimeId: 'claude',
          currentVersion: '1.0.0',
          latestVersion: '1.2.0',
          updateAvailable: true
        },
        codex: {
          runtimeId: 'codex',
          currentVersion: '2.0.0',
          latestVersion: '2.0.0',
          updateAvailable: false
        }
      }
    };
    const { server, app, dataDir, runtimeEngine } = await makeServer({
      stubConfig: runtimeEngineConfig,
      oarChecker: makeOarChecker()
    });

    const list = await app.inject({ method: 'GET', url: '/api/runtimes' });
    expect(list.statusCode).toBe(200);
    const runtimes = list.json().runtimes as Array<Record<string, any>>;
    expect(runtimes).toHaveLength(3);
    const codexEntry = runtimes.find((entry) => entry.id === 'codex');
    expect(codexEntry?.descriptor.binaryOverrideEnv).toBe('OAR_CODEX_BIN');
    expect(codexEntry?.probe).toMatchObject({
      runtimeId: 'codex',
      installed: true,
      version: '1.0.0'
    });
    expect(codexEntry?.binaryPath).toBeNull();
    expect(runtimeEngine.probeCalls).toEqual(
      expect.arrayContaining(['claude', 'codex', 'antigravity'])
    );

    const beforeProbeCodex = runtimeEngine.probeCalls.filter((id) => id === 'codex').length;
    const probeOne = await app.inject({
      method: 'POST',
      url: '/api/runtimes/probe',
      payload: { runtimeId: 'codex' }
    });
    expect(probeOne.statusCode).toBe(200);
    expect(probeOne.json().probes).toHaveLength(1);
    expect(probeOne.json().probes[0].runtimeId).toBe('codex');
    expect(runtimeEngine.probeCalls.filter((id) => id === 'codex').length).toBe(
      beforeProbeCodex + 1
    );

    const probeAll = await app.inject({
      method: 'POST',
      url: '/api/runtimes/probe',
      payload: {}
    });
    expect(probeAll.statusCode).toBe(200);
    expect(probeAll.json().probes).toHaveLength(3);

    const missingBinary = await app.inject({
      method: 'PUT',
      url: '/api/runtimes/codex/binary-path',
      payload: { binaryPath: path.join(dataDir, 'does-not-exist') }
    });
    expect(missingBinary.statusCode).toBe(400);
    expect(missingBinary.json().error).toBe('binary_not_found');

    const nonExecutable = path.join(dataDir, 'not-executable');
    writeFile(nonExecutable, '#!/bin/sh\nexit 0\n', 0o644);
    const nonExecutableRes = await app.inject({
      method: 'PUT',
      url: '/api/runtimes/codex/binary-path',
      payload: { binaryPath: nonExecutable }
    });
    expect(nonExecutableRes.statusCode).toBe(400);
    expect(nonExecutableRes.json().error).toBe('binary_not_executable');

    const executable = path.join(dataDir, 'custom-codex');
    writeFile(executable, '#!/bin/sh\necho fake codex\n', 0o755);
    const overrideCalls: Array<[string, string | null]> = [];
    (runtimeEngine as unknown as { setBinaryOverride: (id: string, target: string | null) => void }).setBinaryOverride = (
      id,
      target
    ) => {
      overrideCalls.push([id, target]);
    };
    const setBinary = await app.inject({
      method: 'PUT',
      url: '/api/runtimes/codex/binary-path',
      payload: { binaryPath: executable }
    });
    expect(setBinary.statusCode).toBe(200);
    expect(setBinary.json()).toMatchObject({ id: 'codex', binaryPath: executable });
    expect(setBinary.json().probe.runtimeId).toBe('codex');

    const settingsPath = path.join(dataDir, 'l4', 'runtime-settings.json');
    expect(fs.statSync(settingsPath).mode & 0o777).toBe(0o600);
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as {
      version: number;
      binaryPaths: Record<string, string>;
    };
    expect(settings.binaryPaths.codex).toBe(executable);

    expect(overrideCalls).toEqual([['codex', executable]]);
    const shimsDir = path.join(dataDir, 'l4', 'bin-shims');
    const shimPath = path.join(shimsDir, 'codex');
    expect(fs.existsSync(shimPath)).toBe(false);
    expect(server.composition.runtimeHostEnv.OAR_CODEX_BIN).toBeUndefined();
    expect(
      server.composition.runtimeHostEnv.PATH?.startsWith(`${shimsDir}${path.delimiter}`)
    ).not.toBe(true);

    // Persisted overrides are re-applied on a fresh server instance.
    await server.close();
    servers.splice(servers.indexOf(server), 1);
    const second = await makeServer({
      dataDir,
      stubConfig: runtimeEngineConfig,
      oarChecker: makeOarChecker()
    });
    expect(second.server.composition.runtimeHostEnv.OAR_CODEX_BIN).toBeUndefined();
    const listAfterRestart = await second.app.inject({ method: 'GET', url: '/api/runtimes' });
    expect(
      (listAfterRestart.json().runtimes as Array<Record<string, any>>).find(
        (entry) => entry.id === 'codex'
      )?.binaryPath
    ).toBe(executable);
    expect(fs.existsSync(shimPath)).toBe(false);
    const secondOverrideCalls: Array<[string, string | null]> = [];
    (
      second.runtimeEngine as unknown as {
        setBinaryOverride: (id: string, target: string | null) => void;
      }
    ).setBinaryOverride = (id, target) => {
      secondOverrideCalls.push([id, target]);
    };

    const cleared = await second.app.inject({
      method: 'PUT',
      url: '/api/runtimes/codex/binary-path',
      payload: { binaryPath: null }
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().binaryPath).toBeNull();
    expect(secondOverrideCalls).toEqual([['codex', null]]);
    expect(fs.existsSync(shimPath)).toBe(false);
    const settingsAfterClear = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as {
      binaryPaths: Record<string, string>;
    };
    expect(settingsAfterClear.binaryPaths.codex).toBeUndefined();
    expect(second.server.composition.runtimeHostEnv.OAR_CODEX_BIN).toBeUndefined();

    const auth = await second.app.inject({ method: 'GET', url: '/api/runtimes/codex/auth' });
    expect(auth.statusCode).toBe(200);
    expect(auth.json()).toMatchObject({
      runtimeId: 'codex',
      authenticated: true,
      method: 'api-key',
      accountLabel: 'dev@example.com'
    });

    const claudeModels = await second.app.inject({
      method: 'GET',
      url: '/api/runtimes/claude/models'
    });
    expect(claudeModels.statusCode).toBe(200);
    expect(claudeModels.json().models).toEqual([
      { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5' }
    ]);
    const antigravityModels = await second.app.inject({
      method: 'GET',
      url: '/api/runtimes/antigravity/models'
    });
    expect(antigravityModels.statusCode).toBe(200);
    expect(antigravityModels.json().models).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'gemini-4-neon' })])
    );

    const usage = await second.app.inject({
      method: 'GET',
      url: '/api/runtimes/claude/usage'
    });
    expect(usage.statusCode).toBe(200);
    expect(usage.json()).toMatchObject({ runtimeId: 'claude', planName: 'Pro' });

    const checkUpdates = await second.app.inject({
      method: 'POST',
      url: '/api/runtimes/check-updates'
    });
    expect(checkUpdates.statusCode).toBe(200);
    const checkBody = checkUpdates.json();
    expect(typeof checkBody.checkedAt).toBe('string');
    expect(checkBody.oarDriver).toMatchObject({
      packageName: '@botiverse/oar',
      installedVersion: '0.143.0',
      latestVersion: '0.150.0',
      updateAvailable: true
    });
    expect(Object.keys(checkBody.runtimes).sort()).toEqual(['claude', 'codex']);
    expect(checkBody.runtimes.claude).toMatchObject({ updateAvailable: true });
    expect(checkBody.runtimes.codex).toMatchObject({ updateAvailable: false });
    expect(second.runtimeEngine.checkUpdateCalls).toEqual(
      expect.arrayContaining(['claude', 'codex'])
    );
    expect(second.runtimeEngine.checkUpdateCalls).not.toContain('antigravity');
    expect(second.runtimeEngine.getOpenSessionCalls()).toBe(0);

    const unknown = await second.app.inject({
      method: 'GET',
      url: '/api/runtimes/nope/models'
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error).toBe('runtime_not_found');
  });
});

describe('L4-A roles module', () => {
  it('seeds cleanroom presets once, supports CRUD and compatibility validation without overwriting user edits', async () => {
    const first = await makeServer();

    const initial = await first.app.inject({ method: 'GET', url: '/api/roles' });
    expect(initial.statusCode).toBe(200);
    const initialBody = initial.json();
    expect(initialBody.avatars).toHaveLength(12);
    expect(initialBody.avatars).toEqual(
      expect.arrayContaining([
        'pixel:manager',
        'pixel:coder',
        'pixel:reviewer',
        'pixel:qa',
        'pixel:designer',
        'pixel:assistant'
      ])
    );
    const roles = initialBody.roles as Array<Record<string, any>>;
    const byId = new Map(roles.map((role) => [role.id, role]));
    expect(byId.get('manager')?.avatar).toBe('pixel:manager');
    expect(byId.get('coder')?.avatar).toBe('pixel:coder');
    expect(byId.get('reviewer')?.avatar).toBe('pixel:reviewer');
    expect(byId.get('reviewer')?.permissions?.mode).toBe('read-only');
    expect(byId.get('qa')?.avatar).toBe('pixel:qa');
    expect(byId.get('designer')?.avatar).toBe('pixel:designer');
    expect(byId.get('assistant')?.avatar).toBe('pixel:assistant');
    expect(fs.existsSync(path.join(first.dataDir, 'agent', 'profiles.json'))).toBe(true);

    const createRes = await first.app.inject({
      method: 'POST',
      url: '/api/roles',
      payload: {
        id: 'custom-role',
        name: 'Custom Tester',
        description: 'Focused test author',
        avatar: 'pixel:detective',
        systemPrompt: 'Be precise',
        appendSystemPrompt: 'Read tests first',
        skillSlugs: [],
        mcpServerNames: [],
        permissions: { mode: 'read-only' },
        preferredRuntimeId: 'claude'
      }
    });
    expect(createRes.statusCode).toBe(200);
    expect(createRes.json().role).toMatchObject({ id: 'custom-role', name: 'Custom Tester' });
    expect(createRes.json().compatibility).toMatchObject({ valid: true, issues: [] });

    const updateRes = await first.app.inject({
      method: 'PUT',
      url: '/api/roles/custom-role',
      payload: {
        id: 'custom-role',
        name: 'Updated Tester',
        description: 'Focused test author',
        avatar: 'pixel:detective',
        systemPrompt: 'Be precise',
        appendSystemPrompt: 'Read tests first',
        skillSlugs: [],
        mcpServerNames: [],
        permissions: { mode: 'read-only' },
        preferredRuntimeId: 'claude'
      }
    });
    expect(updateRes.statusCode).toBe(200);
    expect(updateRes.json().role.name).toBe('Updated Tester');
    expect(updateRes.json().compatibility.valid).toBe(true);

    const validateInvalid = await first.app.inject({
      method: 'POST',
      url: '/api/roles/validate',
      payload: {
        runtimeId: 'antigravity',
        profile: {
          id: 'draft',
          name: 'Draft',
          description: 'Draft role',
          systemPrompt: 'Replace system prompt',
          appendSystemPrompt: 'Append prompt',
          skillSlugs: [],
          mcpServerNames: [],
          permissions: { mode: 'read-only' }
        }
      }
    });
    expect(validateInvalid.statusCode).toBe(200);
    expect(validateInvalid.json().valid).toBe(false);
    const codes = (validateInvalid.json().issues as Array<{ code: string }>).map(
      (issue) => issue.code
    );
    expect(codes).toEqual(
      expect.arrayContaining(['unsupported_system_prompt', 'unsupported_append_system_prompt'])
    );

    const validateUnknown = await first.app.inject({
      method: 'POST',
      url: '/api/roles/validate',
      payload: {
        runtimeId: 'does-not-exist',
        profile: {
          id: 'draft',
          name: 'Draft',
          description: 'Draft role',
          skillSlugs: [],
          mcpServerNames: []
        }
      }
    });
    expect(validateUnknown.statusCode).toBe(400);

    const deleteCustom = await first.app.inject({
      method: 'DELETE',
      url: '/api/roles/custom-role'
    });
    expect(deleteCustom.statusCode).toBe(200);
    expect(deleteCustom.json().removed).toBe(true);

    const deleteBuiltin = await first.app.inject({ method: 'DELETE', url: '/api/roles/manager' });
    expect(deleteBuiltin.statusCode).toBe(403);
    expect(deleteBuiltin.json().error).toBe('builtin_role_locked');

    // User edits to a profile must survive restart without being re-seeded over.
    const coder = byId.get('coder')!;
    const renameCoder = await first.app.inject({
      method: 'PUT',
      url: '/api/roles/coder',
      payload: { ...coder, name: 'My Coder' }
    });
    expect(renameCoder.statusCode).toBe(200);
    await first.server.close();
    servers.splice(servers.indexOf(first.server), 1);

    const second = await makeServer({ dataDir: first.dataDir });
    const afterRestart = await second.app.inject({ method: 'GET', url: '/api/roles' });
    const coderAfter = (afterRestart.json().roles as Array<Record<string, any>>).find(
      (role) => role.id === 'coder'
    );
    expect(coderAfter?.name).toBe('My Coder');
  });
});

describe('L4-A skills module', () => {
  it('supports SKILL.md CRUD, extra files, host discovery, and host import', async () => {
    const { app } = await makeServer();

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/skills',
      payload: {
        slug: 'demo-skill',
        content: '---\nname: demo-skill\ndescription: Demo skill\n---\n# Demo Skill\nBody',
        extraFiles: { 'notes.md': 'hello notes' }
      }
    });
    expect(createRes.statusCode).toBe(200);
    expect(createRes.json().skill).toMatchObject({ slug: 'demo-skill', name: 'demo-skill' });

    const list = await app.inject({ method: 'GET', url: '/api/skills' });
    expect(list.statusCode).toBe(200);
    expect(list.json().skills).toEqual(
      expect.arrayContaining([expect.objectContaining({ slug: 'demo-skill' })])
    );

    const detail = await app.inject({ method: 'GET', url: '/api/skills/demo-skill' });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().content).toContain('# Demo Skill');

    const updateRes = await app.inject({
      method: 'PUT',
      url: '/api/skills/demo-skill',
      payload: {
        content: '---\nname: demo-skill\ndescription: Demo skill\n---\n# Updated Demo'
      }
    });
    expect(updateRes.statusCode).toBe(200);
    const detailUpdated = await app.inject({ method: 'GET', url: '/api/skills/demo-skill' });
    expect(detailUpdated.json().content).toContain('# Updated Demo');

    const hostRoot = makeTempDir('sdr-l4-host-skills-');
    const hostSkillDir = path.join(hostRoot, 'wild-skill');
    writeFile(
      path.join(hostSkillDir, 'SKILL.md'),
      '---\nname: wild-skill\ndescription: Wild host skill\n---\n# Wild Host Skill\n'
    );

    const discover = await app.inject({
      method: 'GET',
      url: `/api/skills-host/discover?directories=${encodeURIComponent(hostRoot)}`
    });
    expect(discover.statusCode).toBe(200);
    expect(discover.json().skills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          slug: 'wild-skill',
          sourceDir: hostSkillDir
        })
      ])
    );

    const importRes = await app.inject({
      method: 'POST',
      url: '/api/skills-host/import',
      payload: { sourceDirs: [hostSkillDir] }
    });
    expect(importRes.statusCode).toBe(200);
    expect(importRes.json().imported).toEqual([
      expect.objectContaining({ slug: 'wild-skill', source: 'managed' })
    ]);

    const listAfterImport = await app.inject({ method: 'GET', url: '/api/skills' });
    expect(listAfterImport.json().skills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ slug: 'wild-skill' }),
        expect.objectContaining({ slug: 'demo-skill' })
      ])
    );

    const removeRes = await app.inject({ method: 'DELETE', url: '/api/skills/demo-skill' });
    expect(removeRes.statusCode).toBe(200);
    expect(removeRes.json().removed).toBe(true);
    const missing = await app.inject({ method: 'GET', url: '/api/skills/demo-skill' });
    expect(missing.statusCode).toBe(404);
  });
});

describe('L4-A connections module', () => {
  it('supports MCP CRUD, live probe, host discovery, and write-only secrets with zero plaintext leaks', async () => {
    const { app } = await makeServer();
    const mcp = await startLocalHttpMcpServer({
      name: 'local-http-mcp',
      tools: [
        {
          name: 'echo_tool',
          description: 'Echo back input',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } } }
        }
      ],
      callTool: (_name, args) => ({ text: String(args.text ?? '') })
    });
    mcpServers.push(mcp);

    const secretValue = `Bearer ${mcp.token}`;
    const putSecret = await app.inject({
      method: 'PUT',
      url: '/api/connections/secrets/MCP_TOKEN',
      payload: { value: secretValue }
    });
    expect(putSecret.statusCode).toBe(200);
    expect(putSecret.body).not.toContain(secretValue);

    const putOpenAi = await app.inject({
      method: 'PUT',
      url: '/api/connections/secrets/OPENAI_API_KEY',
      payload: { value: 'sk-CANARY-12345' }
    });
    expect(putOpenAi.statusCode).toBe(200);

    const secrets = await app.inject({ method: 'GET', url: '/api/connections/secrets' });
    expect(secrets.statusCode).toBe(200);
    expect(secrets.json().keys).toEqual(expect.arrayContaining(['MCP_TOKEN', 'OPENAI_API_KEY']));
    expect(secrets.body).not.toContain('sk-CANARY-12345');
    expect(secrets.body).not.toContain(secretValue);

    const createMcp = await app.inject({
      method: 'POST',
      url: '/api/connections/mcps',
      payload: {
        name: 'local-http-mcp',
        transport: 'http',
        url: mcp.url,
        headers: {
          Authorization: { kind: 'secret', secretKey: 'MCP_TOKEN' }
        }
      }
    });
    expect(createMcp.statusCode).toBe(200);
    expect(createMcp.json().server).toMatchObject({
      name: 'local-http-mcp',
      transport: 'http',
      url: mcp.url
    });

    const listMcps = await app.inject({ method: 'GET', url: '/api/connections/mcps' });
    expect(listMcps.statusCode).toBe(200);
    expect(listMcps.json().mcps).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'local-http-mcp' })])
    );
    expect(listMcps.body).not.toContain(secretValue);
    expect(listMcps.body).toContain('"secretKey":"MCP_TOKEN"');

    const probeRes = await app.inject({
      method: 'POST',
      url: '/api/connections/mcps/probe',
      payload: { name: 'local-http-mcp', timeoutMs: 3000 }
    });
    expect(probeRes.statusCode).toBe(200);
    expect(probeRes.json()).toMatchObject({ ok: true, transport: 'http' });
    expect(probeRes.json().tools).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'echo_tool' })])
    );
    expect(probeRes.body).not.toContain(secretValue);

    const probeBad = await app.inject({
      method: 'POST',
      url: '/api/connections/mcps/probe',
      payload: {
        server: { name: 'bad', transport: 'http', url: 'http://127.0.0.1:1/mcp' },
        timeoutMs: 500
      }
    });
    expect(probeBad.statusCode).toBe(200);
    expect(probeBad.json().ok).toBe(false);

    const createStdio = await app.inject({
      method: 'POST',
      url: '/api/connections/mcps',
      payload: {
        name: 'demo-stdio',
        transport: 'stdio',
        command: 'node',
        args: ['-v']
      }
    });
    expect(createStdio.statusCode).toBe(200);
    const updateStdio = await app.inject({
      method: 'PUT',
      url: '/api/connections/mcps/demo-stdio',
      payload: {
        transport: 'stdio',
        command: 'node',
        description: 'updated'
      }
    });
    expect(updateStdio.statusCode).toBe(200);
    expect(updateStdio.json().server.description).toBe('updated');
    const deleteStdio = await app.inject({
      method: 'DELETE',
      url: '/api/connections/mcps/demo-stdio'
    });
    expect(deleteStdio.statusCode).toBe(200);
    expect(deleteStdio.json().removed).toBe(true);
    const deleteAgain = await app.inject({
      method: 'DELETE',
      url: '/api/connections/mcps/demo-stdio'
    });
    expect(deleteAgain.json().removed).toBe(false);

    const hostConfig = path.join(makeTempDir('sdr-l4-host-mcp-'), 'mcp-host.json');
    writeFile(
      hostConfig,
      JSON.stringify({
        mcpServers: {
          'wild-http': {
            url: 'http://127.0.0.1:9999/mcp',
            headers: { Authorization: 'Bearer HOST_SECRET' }
          }
        }
      })
    );
    const discover = await app.inject({
      method: 'GET',
      url: `/api/connections/mcps-host/discover?sources=${encodeURIComponent(hostConfig)}`
    });
    expect(discover.statusCode).toBe(200);
    expect(discover.json().mcps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'wild-http',
          transport: 'http',
          url: 'http://127.0.0.1:9999/mcp'
        })
      ])
    );
    expect(discover.body).not.toContain('HOST_SECRET');

    const deleteSecret = await app.inject({
      method: 'DELETE',
      url: '/api/connections/secrets/OPENAI_API_KEY'
    });
    expect(deleteSecret.statusCode).toBe(200);
    const secretsAfter = await app.inject({ method: 'GET', url: '/api/connections/secrets' });
    expect(secretsAfter.json().keys).not.toContain('OPENAI_API_KEY');
  });
});

import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chmodSync, lstatSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  createRuntimeModule,
  runtimeMigrations,
  validateMcpDefinition,
  validateSkillPackage,
  type RuntimeAuthorizer,
  type RuntimeDatabase,
  type RuntimePreparationRequest,
  type RuntimeResourceReader,
  type RuntimeSecretReader
} from '../src/index.js';
import { ownedName, writeResourceDelivery } from '../src/resource-delivery.js';
import {
  FakeSpawner,
  SCOPE_ID,
  createFakeNativeServer,
  findConfigEntries,
  temporaryDirectory
} from './native-fixtures.js';

const MODEL_CREDENTIAL_ID = '22222222-2222-4222-8222-222222222222';
const MCP_SKILL_ID = '33333333-3333-4333-8333-333333333333';
const MCP_ENABLED_ID = '44444444-4444-4444-8444-444444444444';
const MCP_DISABLED_ID = '55555555-5555-4555-8555-555555555555';
const MCP_SECRET_ID = '66666666-6666-4666-8666-666666666666';

const temporaryDirectories: string[] = [];
function makeFixtureTreeRemovable(directory: string): void {
  let info;
  try {
    info = lstatSync(directory);
  } catch {
    return;
  }
  if (!info.isDirectory() || info.isSymbolicLink()) return;
  chmodSync(directory, 0o700);
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      makeFixtureTreeRemovable(path.join(directory, entry.name));
    }
  }
}
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    makeFixtureTreeRemovable(directory);
    rmSync(directory, { recursive: true, force: true });
  }
});

function statSyncSafe(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function evidenceDigest(values: readonly string[]): string {
  const hash = createHash('sha256');
  for (const value of values) {
    const bytes = Buffer.from(value, 'utf8');
    hash.update(String(bytes.length)).update('\0').update(bytes);
  }
  return hash.digest('hex');
}

function envEvidenceDigest(keys: readonly string[], values: Record<string, string>): string {
  const hash = createHash('sha256');
  for (const key of keys) {
    const value = values[key] ?? '';
    const bytes = Buffer.from(value, 'utf8');
    hash.update(key).update('\0').update(String(bytes.length)).update('\0').update(bytes);
  }
  return hash.digest('hex');
}

function database(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

function skillPackage(name: string) {
  const value = validateSkillPackage({
    format: 'workbench-skill-v1',
    files: [
      {
        path: 'SKILL.md',
        encoding: 'utf8',
        content: `---\nname: ${name}\ndescription: Synthetic ${name}.\n---\nBody for ${name}.\n`
      },
      { path: 'references/guide.md', encoding: 'utf8', content: 'Guide bytes.\n' },
      { path: 'assets/raw.bin', encoding: 'base64', content: Buffer.from([0, 1, 2, 255]).toString('base64') }
    ]
  });
  return {
    value,
    read: {
      manifest: value.manifest,
      files: value.files.map((file) => ({
        path: file.path,
        encoding: file.encoding,
        content: file.content
      }))
    }
  };
}

function mcpDefinition(name: string, enabled: boolean) {
  const value = validateMcpDefinition({
    format: 'workbench-mcp-v1',
    transport: 'stdio',
    enabled,
    command: ['node', '-e', 'process.stdin.resume()'],
    cwd: '/tmp',
    environment: {
      MCP_LITERAL: { kind: 'literal', value: '{env:SHOULD_NOT_EXPAND}' },
      MCP_TOKEN: { kind: 'secret', credentialId: MCP_SECRET_ID }
    }
  });
  return { name, value };
}

function settings(input: {
  readonly skill: ReturnType<typeof skillPackage>;
  readonly mcpEnabled: ReturnType<typeof mcpDefinition>;
  readonly mcpDisabled: ReturnType<typeof mcpDefinition>;
}) {
  return {
    roleRevision: 3,
    scopeId: SCOPE_ID,
    model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
    instructions: ['Synthetic resource test.'],
    skills: [
      {
        name: 'selected-skill',
        resourceId: MCP_SKILL_ID,
        revision: 1,
        digest: input.skill.value.manifest.packageHash
      }
    ],
    mcp: [
      {
        name: 'selected-mcp',
        transport: 'stdio' as const,
        resourceId: MCP_ENABLED_ID,
        revision: 1,
        digest: input.mcpEnabled.value.digest,
        credentialIds: [MCP_SECRET_ID],
        enabled: true
      },
      {
        name: 'selected-disabled',
        transport: 'stdio' as const,
        resourceId: MCP_DISABLED_ID,
        revision: 1,
        digest: input.mcpDisabled.value.digest,
        credentialIds: [MCP_SECRET_ID],
        enabled: false
      }
    ],
    credentialIds: [MODEL_CREDENTIAL_ID]
  };
}

function harness(input: {
  readonly reader?: RuntimeResourceReader;
  readonly secretReader?: RuntimeSecretReader;
  readonly hooks?: Parameters<typeof createFakeNativeServer>[2];
  readonly authorizer?: RuntimeAuthorizer;
  readonly fetchImpl?: (input: string | URL, init?: RequestInit) => Promise<Response>;
  readonly wrapFetch?: (
    base: (input: string | URL, init?: RequestInit) => Promise<Response>
  ) => (input: string | URL, init?: RequestInit) => Promise<Response>;
} = {}) {
  const root = temporaryDirectory('workbench-w08-a2-');
  temporaryDirectories.push(root);
  const db = database();
  const spawner = new FakeSpawner();
  const server = createFakeNativeServer(root, spawner, input.hooks);
  const runtime = createRuntimeModule({
    database: db as unknown as RuntimeDatabase,
    dataRoot: root,
    probeVersion: async () => 'v2.2.7',
    secretReader:
      input.secretReader ??
      ({
        async read(_context, credentialId) {
          return { credentialId, version: 7, value: `secret-${credentialId}` };
        }
      } satisfies RuntimeSecretReader),
    ...(input.reader === undefined ? {} : { resourceReader: input.reader }),
    authorizer: input.authorizer ?? new LocalOwnerRuntimeAuthorizer(),
    processSpawner: spawner,
    findFreePort: async () => spawner.nextPort(),
    fetchImpl: input.wrapFetch?.(server.fetchImpl) ?? input.fetchImpl ?? server.fetchImpl,
    idFactory: () => randomUUID()
  });
  return { root, db, spawner, server, runtime };
}

async function registered(run: ReturnType<typeof harness>): Promise<string> {
  const installation = await run.runtime.installations.register({
    executablePath: '/tmp/opencode-w08-a2'
  });
  return installation.runtimeId;
}

describe('W08 A2 resource delivery', () => {
  it('denies before reader, vault, files or spawn', async () => {
    const skill = skillPackage('selected-skill');
    const enabled = mcpDefinition('selected-mcp', true);
    const disabled = mcpDefinition('selected-disabled', false);
    let readerCalls = 0;
    let secretCalls = 0;
    const reader: RuntimeResourceReader = {
      async read() {
        readerCalls += 1;
        throw new Error('reader should not run');
      }
    };
    const run = harness({
      reader,
      authorizer: {
        authorize() {
          throw new Error('denied');
        }
      },
      secretReader: {
        async read(_context, credentialId) {
          secretCalls += 1;
          return { credentialId, version: 1, value: 'secret' };
        }
      }
    });
    const runtimeId = await registered(run);
    await expect(
      run.runtime.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: run.root,
        settings: settings({ skill, mcpEnabled: enabled, mcpDisabled: disabled })
      })
    ).rejects.toThrow('denied');
    expect(readerCalls).toBe(0);
    expect(secretCalls).toBe(0);
    expect(run.spawner.count).toBe(0);
  });

  it('requires an injected reader with exact pins before secret or spawn', async () => {
    const skill = skillPackage('selected-skill');
    const enabled = mcpDefinition('selected-mcp', true);
    const disabled = mcpDefinition('selected-disabled', false);
    const calls: string[] = [];
    const run = harness({
      secretReader: {
        async read(_context, credentialId) {
          calls.push(`secret:${credentialId}`);
          return { credentialId, version: 7, value: 'secret' };
        }
      }
    });
    const runtimeId = await registered(run);
    const request: RuntimePreparationRequest = {
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: run.root,
      settings: settings({ skill, mcpEnabled: enabled, mcpDisabled: disabled })
    };
    await expect(run.runtime.nativeSessions.prepare(request)).rejects.toMatchObject({
      reasonCode: 'resource_reader_unavailable'
    });
    expect(run.spawner.count).toBe(0);
    expect(calls).toEqual([]);
  });

  it('reads only enabled MCP secrets, delivers owned aliases, and keeps disabled zero-read', async () => {
    const skill = skillPackage('selected-skill');
    const enabled = mcpDefinition('selected-mcp', true);
    const disabled = mcpDefinition('selected-disabled', false);
    const secretCalls: { purpose: string; resourceId?: string; credentialId: string }[] = [];
    const readerCalls: unknown[] = [];
    const selection = settings({ skill, mcpEnabled: enabled, mcpDisabled: disabled });
    const reader: RuntimeResourceReader = {
      async read(context, pins) {
        readerCalls.push({ context, pins });
        return {
          skills: pins.skills.map((pin) => ({ pin, package: skill.read })),
          mcp: pins.mcp.map((pin) => ({
            pin,
            definition:
              pin.resourceId === MCP_ENABLED_ID ? enabled.value : disabled.value
          }))
        };
      }
    };
    const run = harness({
      reader,
      secretReader: {
        async read(context, credentialId) {
          secretCalls.push({
            purpose: context.purpose,
            ...(context.resourceRef === undefined
              ? {}
              : { resourceId: context.resourceRef.resourceId }),
            credentialId
          });
          return {
            credentialId,
            version: context.purpose === 'mcp' ? 11 : 7,
            value: `secret-${context.purpose}-${credentialId}`
          };
        }
      }
    });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: run.root,
      settings: selection
    });
    expect(preparation.resources?.map((item) => item.kind)).toEqual(['skill', 'mcp', 'mcp']);
    expect(preparation.resources?.find((item) => item.kind === 'skill')?.deliveryDigest).toMatch(
      /^sha256:/
    );
    expect(readerCalls).toHaveLength(1);
    expect(secretCalls).toEqual([
      { purpose: 'model-provider', credentialId: MODEL_CREDENTIAL_ID },
      { purpose: 'mcp', resourceId: MCP_ENABLED_ID, credentialId: MCP_SECRET_ID }
    ]);
    expect(run.spawner.count).toBe(1);
    const config = findConfigEntries(run.root).find((entry) =>
      entry.path.includes('/runtime/')
    )?.config;
    expect(config).toBeDefined();
    const enabledName = preparation.resources?.find((item) => item.enabled === true)?.nativeName;
    const disabledName = preparation.resources?.find((item) => item.enabled === false)?.nativeName;
    expect(enabledName).toMatch(/^owned-mcp-/);
    expect(disabledName).toMatch(/^owned-mcp-/);
    const servers = Object.keys(config.mcp.servers).sort();
    expect(servers).toEqual([enabledName, disabledName].sort());
    expect(config.mcp.servers[enabledName!].disabled).toBeUndefined();
    expect(config.mcp.servers[disabledName!].disabled).toBe(true);
    expect(config.policies).toContainEqual({
      action: 'mcp.use',
      resource: enabledName,
      effect: 'allow'
    });
    expect(config.policies).not.toContainEqual({
      action: 'mcp.use',
      resource: disabledName,
      effect: 'allow'
    });
    expect(JSON.stringify(config)).not.toContain('secret-mcp-');
    const secretEnv = run.spawner.envs[0]!;
    const slots = Object.keys(secretEnv).filter((name) => name.startsWith('WORKBENCH_MCP_SLOT_'));
    expect(slots).toHaveLength(1);
    expect(secretEnv[slots[0]!]).toBe(`secret-mcp-${MCP_SECRET_ID}`);
    const descriptorPath = config.mcp.servers[enabledName!].command[3] as string;
    const descriptor = JSON.parse(readFileSync(descriptorPath, 'utf8'));
    expect(descriptor.literalEnv.MCP_LITERAL).toBe('{env:SHOULD_NOT_EXPAND}');
    expect(descriptor.secretSlots.MCP_TOKEN).toBe(slots[0]);
    expect(descriptor.secretSlots.MCP_TOKEN).not.toBe('secret-mcp-' + MCP_SECRET_ID);
    const skillRoot = config.skills[0] as string;
    const delivered = readFileSync(
      path.join(skillRoot, preparation.resources![0]!.nativeName, 'SKILL.md'),
      'utf8'
    );
    expect(delivered).toContain(`name: ${preparation.resources![0]!.nativeName}`);
    expect(delivered).toContain('Body for selected-skill.');
    const deliveredDir = path.join(skillRoot, preparation.resources![0]!.nativeName);
    const deliveredBinary = readFileSync(path.join(deliveredDir, 'assets/raw.bin'));
    expect([...deliveredBinary]).toEqual([0, 1, 2, 255]);
    expect(statSync(deliveredDir).mode & 0o777).toBe(0o500);
    expect(statSync(path.join(deliveredDir, 'SKILL.md')).mode & 0o777).toBe(0o400);
    expect(statSync(path.join(deliveredDir, 'references')).mode & 0o777).toBe(0o500);
    expect(statSync(path.join(deliveredDir, 'references/guide.md')).mode & 0o777).toBe(0o400);
    const live = await run.runtime.nativeSessions.getPreparationResources(
      preparation.preparationId
    );
    expect(live.status).toBe('ready');
    expect(live.verified).toBe(true);
    expect(live.resources.find((item) => item.enabled === false)?.status).toBe('disabled');
  });

  it('rejects a reader result that does not match the requested exact revision', async () => {
    const skill = skillPackage('selected-skill');
    const enabled = mcpDefinition('selected-mcp', true);
    const disabled = mcpDefinition('selected-disabled', false);
    const reader: RuntimeResourceReader = {
      async read(_context, pins) {
        return {
          skills: pins.skills.map((pin) => ({ pin, package: skill.read })),
          mcp: pins.mcp.map((pin) => ({
            pin: { ...pin, revision: pin.revision! + 1 },
            definition: pin.resourceId === MCP_ENABLED_ID ? enabled.value : disabled.value
          }))
        };
      }
    };
    const run = harness({ reader });
    const runtimeId = await registered(run);
    await expect(
      run.runtime.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: run.root,
        settings: settings({ skill, mcpEnabled: enabled, mcpDisabled: disabled })
      })
    ).rejects.toMatchObject({ reasonCode: 'resource_read_failed' });
    expect(run.spawner.count).toBe(0);
  });

  it('preserves an own __proto__ HTTP header in the delivered Native config', async () => {
    const secretId = '77777777-7777-4777-8777-777777777777';
    const definition = validateMcpDefinition(
      JSON.parse(
        `{"format":"workbench-mcp-v1","transport":"http","enabled":true,` +
        `"url":"http://127.0.0.1:1/mcp","headers":{"__proto__":{"kind":"secret","credentialId":"${secretId}"}}}`
      )
    );
    const pin = {
      name: 'http-proto',
      transport: 'http' as const,
      resourceId: '88888888-8888-4888-8888-888888888888',
      revision: 1,
      digest: definition.digest,
      credentialIds: [secretId],
      enabled: true
    };
    const reader: RuntimeResourceReader = {
      async read(_context, pins) {
        return {
          skills: [],
          mcp: pins.mcp.map((item) => ({ pin: item, definition }))
        };
      }
    };
    const run = harness({
      reader,
      secretReader: {
        async read(_context, credentialId) {
          return { credentialId, version: 3, value: 'http-proto-secret' };
        }
      }
    });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: run.root,
      settings: {
        roleRevision: 1,
        scopeId: SCOPE_ID,
        model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
        instructions: ['http header own data'],
        skills: [],
        mcp: [pin],
        credentialIds: [MODEL_CREDENTIAL_ID]
      }
    });
    expect(preparation.resources).toHaveLength(1);
    const config = findConfigEntries(run.root).find((entry) =>
      entry.path.includes('/runtime/')
    )?.config;
    const server = config.mcp.servers[preparation.resources![0]!.nativeName];
    expect(Object.prototype.hasOwnProperty.call(server.headers, '__proto__')).toBe(true);
    expect(server.headers.__proto__).toMatch(/^\{env:WORKBENCH_MCP_SLOT_/);
    expect(JSON.stringify(config)).not.toContain('http-proto-secret');
  });

  it('rejects a wrong digest, wrong revision, legacy path-only pin and scope mismatch', async () => {
    const skill = skillPackage('selected-skill');
    const enabled = mcpDefinition('selected-mcp', true);
    const disabled = mcpDefinition('selected-disabled', false);
    const reader: RuntimeResourceReader = {
      async read(_context, pins) {
        return {
          skills: pins.skills.map((pin) => ({ pin, package: skill.read })),
          mcp: pins.mcp.map((pin) => ({
            pin,
            definition: pin.resourceId === MCP_ENABLED_ID ? enabled.value : disabled.value
          }))
        };
      }
    };
    const run = harness({ reader });
    const runtimeId = await registered(run);
    const base = settings({ skill, mcpEnabled: enabled, mcpDisabled: disabled });
    const request = (next: unknown): RuntimePreparationRequest => ({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: run.root,
      settings: next as RuntimePreparationRequest['settings']
    });
    const digest = request({
      ...base,
      skills: [{ ...base.skills[0], digest: `sha256:${'0'.repeat(64)}` }]
    });
    await expect(run.runtime.nativeSessions.prepare(digest)).rejects.toMatchObject({
      reasonCode: 'resource_read_failed'
    });
    const legacy = request({
      ...base,
      skills: [{ name: 'legacy', path: '/tmp/legacy-skill' }]
    });
    await expect(run.runtime.nativeSessions.prepare(legacy)).rejects.toMatchObject({
      reasonCode: 'resource_pin_invalid'
    });
    const scope = request({ ...base, scopeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
    await expect(run.runtime.nativeSessions.prepare(scope)).rejects.toMatchObject({
      reasonCode: 'scope_mismatch'
    });
    expect(run.spawner.count).toBe(0);
  });

  it('rejects a selected enabled MCP that is failed or needs auth', async () => {
    const skill = skillPackage('selected-skill');
    const enabled = mcpDefinition('selected-mcp', true);
    const disabled = mcpDefinition('selected-disabled', false);
    const reader: RuntimeResourceReader = {
      async read(_context, pins) {
        return {
          skills: pins.skills.map((pin) => ({ pin, package: skill.read })),
          mcp: pins.mcp.map((pin) => ({
            pin,
            definition: pin.resourceId === MCP_ENABLED_ID ? enabled.value : disabled.value
          }))
        };
      }
    };
    for (const [status, reasonCode] of [
      ['failed', 'preparation_mcp_failed'],
      ['needs_auth', 'preparation_mcp_needs_auth']
    ] as const) {
      const run = harness({
        reader,
        hooks: {
          mcp(base) {
            return base.map((server) =>
              server.name.startsWith('owned-mcp-') && server.status.status === 'connected'
                ? { ...server, status: { status } }
                : server
            );
          }
        }
      });
      const runtimeId = await registered(run);
      await expect(
        run.runtime.nativeSessions.prepare({
          runtimeId,
          scopeId: SCOPE_ID,
          workspaceDirectory: run.root,
          settings: settings({ skill, mcpEnabled: enabled, mcpDisabled: disabled })
        })
      ).rejects.toMatchObject({ reasonCode });
      expect(run.spawner.children[0]!.exited).toBe(true);
    }
  });

  it('rejects an effective config that keeps the alias but changes the delivery mapping', async () => {
    const skill = skillPackage('selected-skill');
    const enabled = mcpDefinition('selected-mcp', true);
    const disabled = mcpDefinition('selected-disabled', false);
    const reader: RuntimeResourceReader = {
      async read(_context, pins) {
        return {
          skills: pins.skills.map((pin) => ({ pin, package: skill.read })),
          mcp: pins.mcp.map((pin) => ({
            pin,
            definition: pin.resourceId === MCP_ENABLED_ID ? enabled.value : disabled.value
          }))
        };
      }
    };
    const run = harness({
      reader,
      hooks: {
        configs(base) {
          const config = base[0]!.info as Record<string, any>;
          const name = Object.keys(config.mcp.servers)[0]!;
          config.mcp.servers[name] = { ...config.mcp.servers[name], cwd: '/tmp/foreign-cwd' };
          return base;
        }
      }
    });
    const runtimeId = await registered(run);
    await expect(
      run.runtime.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: run.root,
        settings: settings({ skill, mcpEnabled: enabled, mcpDisabled: disabled })
      })
    ).rejects.toMatchObject({ reasonCode: 'preparation_config_mcp_mapping_mismatch' });
    expect(run.spawner.children[0]!.exited).toBe(true);
  });

  it('rejects a foreign MCP inventory entry even when the effective config is owned', async () => {
    const skill = skillPackage('selected-skill');
    const enabled = mcpDefinition('selected-mcp', true);
    const disabled = mcpDefinition('selected-disabled', false);
    const reader: RuntimeResourceReader = {
      async read(_context, pins) {
        return {
          skills: pins.skills.map((pin) => ({ pin, package: skill.read })),
          mcp: pins.mcp.map((pin) => ({
            pin,
            definition: pin.resourceId === MCP_ENABLED_ID ? enabled.value : disabled.value
          }))
        };
      }
    };
    const run = harness({
      reader,
      hooks: {
        mcp(base) {
          return [...base, { name: 'foreign-inventory', status: { status: 'connected' } }];
        }
      }
    });
    const runtimeId = await registered(run);
    await expect(
      run.runtime.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: run.root,
        settings: settings({ skill, mcpEnabled: enabled, mcpDisabled: disabled })
      })
    ).rejects.toMatchObject({ reasonCode: 'preparation_mcp_foreign_inventory' });
    expect(run.spawner.children[0]!.exited).toBe(true);
  });

  it('rejects foreign policy allows and foreign MCP config entries', async () => {
    const skill = skillPackage('selected-skill');
    const enabled = mcpDefinition('selected-mcp', true);
    const disabled = mcpDefinition('selected-disabled', false);
    const reader: RuntimeResourceReader = {
      async read(_context, pins) {
        return {
          skills: pins.skills.map((pin) => ({ pin, package: skill.read })),
          mcp: pins.mcp.map((pin) => ({
            pin,
            definition: pin.resourceId === MCP_ENABLED_ID ? enabled.value : disabled.value
          }))
        };
      }
    };
    const baseSettings = settings({ skill, mcpEnabled: enabled, mcpDisabled: disabled });
    const policyRun = harness({
      reader,
      hooks: {
        configs(base) {
          const config = base[0]!.info as Record<string, any>;
          config.policies = [...config.policies, { action: 'skill.use', resource: 'foreign', effect: 'allow' }];
          return base;
        }
      }
    });
    const policyRuntimeId = await registered(policyRun);
    await expect(
      policyRun.runtime.nativeSessions.prepare({
        runtimeId: policyRuntimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: policyRun.root,
        settings: baseSettings
      })
    ).rejects.toMatchObject({ reasonCode: 'preparation_config_policy_mismatch' });
    expect(policyRun.spawner.count).toBe(1);
    expect(policyRun.spawner.children[0]!.exited).toBe(true);
    const mcpRun = harness({
      reader,
      hooks: {
        configs(base) {
          const config = base[0]!.info as Record<string, any>;
          config.mcp.servers['foreign-server'] = {
            type: 'local',
            command: [process.execPath, '-e', 'process.stdin.resume()']
          };
          return base;
        }
      }
    });
    const mcpRuntimeId = await registered(mcpRun);
    await expect(
      mcpRun.runtime.nativeSessions.prepare({
        runtimeId: mcpRuntimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: mcpRun.root,
        settings: baseSettings
      })
    ).rejects.toMatchObject({ reasonCode: 'preparation_config_mcp_foreign' });
    expect(mcpRun.spawner.count).toBe(1);
    expect(mcpRun.spawner.children[0]!.exited).toBe(true);
  });

  it('keeps live preparation resources uncached when the owned process disappears', async () => {
    const skill = skillPackage('selected-skill');
    const enabled = mcpDefinition('selected-mcp', true);
    const disabled = mcpDefinition('selected-disabled', false);
    const reader: RuntimeResourceReader = {
      async read(_context, pins) {
        return {
          skills: pins.skills.map((pin) => ({ pin, package: skill.read })),
          mcp: pins.mcp.map((pin) => ({
            pin,
            definition: pin.resourceId === MCP_ENABLED_ID ? enabled.value : disabled.value
          }))
        };
      }
    };
    const run = harness({ reader });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: run.root,
      settings: settings({ skill, mcpEnabled: enabled, mcpDisabled: disabled })
    });
    const before = await run.runtime.nativeSessions.getPreparationResources(
      preparation.preparationId
    );
    expect(before.status).toBe('ready');
    run.spawner.children[0]!.exit(1, null);
    const after = await run.runtime.nativeSessions.getPreparationResources(
      preparation.preparationId
    );
    expect(after.status).toBe('unavailable');
    expect(after.resources.every((item) => item.status === 'unavailable')).toBe(true);
  });

  it('does not return ready when the owned process exits during the GET metadata await', async () => {
    const skill = skillPackage('selected-skill');
    const enabled = mcpDefinition('selected-mcp', true);
    const disabled = mcpDefinition('selected-disabled', false);
    const reader: RuntimeResourceReader = {
      async read(_context, pins) {
        return {
          skills: pins.skills.map((pin) => ({ pin, package: skill.read })),
          mcp: pins.mcp.map((pin) => ({
            pin,
            definition: pin.resourceId === MCP_ENABLED_ID ? enabled.value : disabled.value
          }))
        };
      }
    };
    let delayMcp = false;
    let releaseMcp: (() => void) | undefined;
    const run = harness({
      reader,
      wrapFetch: (baseFetch) => async (input, init) => {
        const pathname = new URL(String(input)).pathname;
        if (delayMcp && pathname === '/api/mcp') {
          await new Promise<void>((resolve) => {
            releaseMcp = resolve;
          });
        }
        return baseFetch(input, init);
      }
    });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: run.root,
      settings: settings({ skill, mcpEnabled: enabled, mcpDisabled: disabled })
    });
    delayMcp = true;
    const pending = run.runtime.nativeSessions.getPreparationResources(preparation.preparationId);
    while (releaseMcp === undefined) await new Promise((resolve) => setTimeout(resolve, 5));
    run.spawner.children[0]!.exit(1, null);
    releaseMcp!();
    const result = await pending;
    expect(result).toMatchObject({ status: 'unavailable', verified: false });
    expect(result.resources.every((resource) => resource.observed === false)).toBe(true);
  });

  it('reuses one deterministic snapshot for concurrent identical preparations', async () => {
    const skill = skillPackage('selected-skill');
    const enabled = mcpDefinition('selected-mcp', true);
    const disabled = mcpDefinition('selected-disabled', false);
    const reader: RuntimeResourceReader = {
      async read(_context, pins) {
        return {
          skills: pins.skills.map((pin) => ({ pin, package: skill.read })),
          mcp: pins.mcp.map((pin) => ({
            pin,
            definition: pin.resourceId === MCP_ENABLED_ID ? enabled.value : disabled.value
          }))
        };
      }
    };
    const run = harness({ reader });
    const runtimeId = await registered(run);
    const request = {
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: run.root,
      settings: settings({ skill, mcpEnabled: enabled, mcpDisabled: disabled })
    };
    const [first, second] = await Promise.all([
      run.runtime.nativeSessions.prepare(request),
      run.runtime.nativeSessions.prepare(request)
    ]);
    expect(first.snapshotHash).toBe(second.snapshotHash);
    expect(run.spawner.count).toBe(1);
    expect(run.spawner.children[0]!.killSignals).toEqual([]);
  });

  it('does not rewrite an identical live config on a repeated prepare', async () => {
    const skill = skillPackage('selected-skill');
    const enabled = mcpDefinition('selected-mcp', true);
    const disabled = mcpDefinition('selected-disabled', false);
    const reader: RuntimeResourceReader = {
      async read(_context, pins) {
        return {
          skills: pins.skills.map((pin) => ({ pin, package: skill.read })),
          mcp: pins.mcp.map((pin) => ({
            pin,
            definition: pin.resourceId === MCP_ENABLED_ID ? enabled.value : disabled.value
          }))
        };
      }
    };
    const run = harness({ reader });
    const runtimeId = await registered(run);
    const request = {
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: run.root,
      settings: settings({ skill, mcpEnabled: enabled, mcpDisabled: disabled })
    };
    await run.runtime.nativeSessions.prepare(request);
    const configPath = findConfigEntries(run.root).find((entry) =>
      entry.path.includes('/runtime/')
    )!.path;
    const before = statSync(configPath, { bigint: true }).mtimeNs;
    await new Promise((resolve) => setTimeout(resolve, 20));
    await run.runtime.nativeSessions.prepare(request);
    expect(statSync(configPath, { bigint: true }).mtimeNs).toBe(before);
  });

  it('distinguishes a configured-disabled omission from an observed Native disabled status', async () => {
    const skill = skillPackage('selected-skill');
    const enabled = mcpDefinition('selected-mcp', true);
    const disabled = mcpDefinition('selected-disabled', false);
    const reader: RuntimeResourceReader = {
      async read(_context, pins) {
        return {
          skills: pins.skills.map((pin) => ({ pin, package: skill.read })),
          mcp: pins.mcp.map((pin) => ({
            pin,
            definition: pin.resourceId === MCP_ENABLED_ID ? enabled.value : disabled.value
          }))
        };
      }
    };
    const run = harness({
      reader,
      hooks: {
        mcp(base) {
          return base.filter((server) => server.status.status !== 'disabled');
        }
      }
    });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: run.root,
      settings: settings({ skill, mcpEnabled: enabled, mcpDisabled: disabled })
    });
    const disabledResource = preparation.resources?.find((item) => item.enabled === false);
    expect(disabledResource).toMatchObject({
      status: 'not_reported',
      observed: false,
      verified: false,
      reasonCode: 'native_inventory_omitted'
    });
    const live = await run.runtime.nativeSessions.getPreparationResources(
      preparation.preparationId
    );
    expect(live.status).toBe('unverified');
    expect(live.resources.find((item) => item.enabled === false)).toMatchObject({
      status: 'not_reported',
      observed: false,
      verified: false,
      reasonCode: 'native_inventory_omitted'
    });
  });

  it('writes an intact >8MiB descriptor and classifies the Darwin exec rejection', async () => {
    const root = temporaryDirectory('workbench-w08-a2-wide-descriptor-');
    temporaryDirectories.push(root);
    const summary = path.join(root, 'wide-target.json');
    const target = fileURLToPath(new URL('./fixtures/mcp-launcher-target.mjs', import.meta.url));
    const launcher = fileURLToPath(new URL('../src/mcp-stdio-launcher.ts', import.meta.url));
    const literalEnv: Record<string, string> = {};
    for (let index = 0; index < 64; index += 1) {
      literalEnv[`WIDE_ENV_${index}`] = '\u0001'.repeat(16 * 1024);
    }
    const wideArgs = Array.from({ length: 32 }, () => '\u0001'.repeat(16 * 1024));
    const command = [process.execPath, target, '--summary', summary, '--wide-args', ...wideArgs];
    const definition = validateMcpDefinition({
      format: 'workbench-mcp-v1',
      transport: 'stdio',
      enabled: true,
      command,
      cwd: root,
      environment: Object.fromEntries(
        Object.entries(literalEnv).map(([key, value]) => [key, { kind: 'literal', value }])
      )
    });
    const pin = {
      name: 'wide-mcp',
      transport: 'stdio' as const,
      resourceId: '99999999-9999-4999-8999-999999999999',
      revision: 1,
      digest: definition.digest,
      credentialIds: [],
      enabled: true
    };
    const nativeName = ownedName('mcp', SCOPE_ID, pin.resourceId, pin.revision);
    const artifacts = writeResourceDelivery({
      runtimeRoot: root,
      scopeId: SCOPE_ID,
      snapshotHash: 'wide-snapshot',
      workspaceDirectory: root,
      stateDir: path.join(root, 'state'),
      nodePath: process.execPath,
      launcherPath: launcher,
      skills: [],
      mcp: [{ pin, definition, nativeName }],
      mcpSecrets: { byResource: new Map(), facts: [], sourceEnv: {} }
    });
    const server = artifacts.configMcp?.[nativeName] as { command: readonly string[] } | undefined;
    expect(server?.command).toBeDefined();
    const descriptorPath = server!.command[3]!;
    expect(statSync(descriptorPath).size).toBeGreaterThan(8 * 1024 * 1024);
    const descriptor = JSON.parse(readFileSync(descriptorPath, 'utf8')) as {
      command: string[];
      literalEnv: Record<string, string>;
    };
    expect(Object.keys(descriptor.literalEnv)).toHaveLength(64);
    expect(new Set(Object.values(descriptor.literalEnv).map((value) => Buffer.byteLength(value)))).toEqual(new Set([16 * 1024]));
    const wideIndex = descriptor.command.indexOf('--wide-args');
    const descriptorArgs = descriptor.command.slice(wideIndex + 1);
    expect(descriptorArgs).toHaveLength(32);
    expect(new Set(descriptorArgs.map((value) => Buffer.byteLength(value, 'utf8')))).toEqual(new Set([16 * 1024]));

    const stateFlag = server!.command.indexOf('--state-dir');
    const stateDir = server!.command[stateFlag + 1]!;
    const child = spawn(server!.command[0]!, server!.command.slice(1), {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' },
      stdio: ['pipe', 'pipe', 'ignore']
    });
    let exitFact: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('exit', (code, signal) => {
        exitFact = { code, signal };
        resolve(exitFact);
      });
    });
    const waitExit = (timeoutMs: number) =>
      new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('launcher exit timeout')), timeoutMs);
        void exitPromise.then((value) => {
          clearTimeout(timer);
          resolve(value);
        });
      });
    try {
      if (process.platform === 'darwin') {
        const exit = await waitExit(10_000);
        expect(exit.code).toBe(127);
        expect(statSyncSafe(summary)).toBe(false);
        const state = readdirSync(stateDir)
          .filter((name) => name.endsWith('.json'))
          .map((name) => JSON.parse(readFileSync(path.join(stateDir, name), 'utf8')) as Record<string, unknown>)
          .find((value) => value.phase === 'target_spawn_error');
        expect(state).toBeDefined();
        expect(JSON.stringify(state)).not.toContain('WIDE_ENV_');
      } else {
        const deadline = Date.now() + 5000;
        while (!statSyncSafe(summary) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(statSyncSafe(summary)).toBe(true);
        const targetSummary = JSON.parse(readFileSync(summary, 'utf8'));
        const envKeys = Object.keys(literalEnv).sort();
        const envValues = envKeys.map((key) => literalEnv[key] ?? '');
        const argLengths = wideArgs.map((value) => Buffer.byteLength(value, 'utf8'));
        const envLengths = envValues.map((value) => Buffer.byteLength(value, 'utf8'));
        expect(targetSummary.argvEvidence).toEqual({
          count: 32,
          lengths: argLengths,
          totalBytes: argLengths.reduce((sum, value) => sum + value, 0),
          sha256: evidenceDigest(wideArgs)
        });
        expect(targetSummary.envEvidence).toEqual({
          count: 64,
          lengths: envLengths,
          totalBytes: envLengths.reduce((sum, value) => sum + value, 0),
          sha256: envEvidenceDigest(envKeys, literalEnv)
        });
        child.stdin.end();
        expect((await waitExit(5000)).code).toBe(0);
      }
    } finally {
      if (exitFact === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
        await Promise.race([exitPromise, new Promise((resolve) => setTimeout(resolve, 1000))]);
      }
    }
  }, 20_000);

  it('delivers a feasible wide arg and environment payload through the launcher on this Mac', async () => {
    const root = temporaryDirectory('workbench-w08-a2-feasible-descriptor-');
    temporaryDirectories.push(root);
    const summary = path.join(root, 'feasible-target.json');
    const target = fileURLToPath(new URL('./fixtures/mcp-launcher-target.mjs', import.meta.url));
    const launcher = fileURLToPath(new URL('../src/mcp-stdio-launcher.ts', import.meta.url));
    const literalEnv: Record<string, string> = {};
    for (let index = 0; index < 8; index += 1) {
      literalEnv[`WIDE_ENV_${index}`] = '\u0001'.repeat(4 * 1024);
    }
    const args = Array.from({ length: 4 }, () => '\u0001'.repeat(4 * 1024));
    const command = [process.execPath, target, '--summary', summary, '--wide-args', ...args];
    const definition = validateMcpDefinition({
      format: 'workbench-mcp-v1',
      transport: 'stdio',
      enabled: true,
      command,
      cwd: root,
      environment: Object.fromEntries(
        Object.entries(literalEnv).map(([key, value]) => [key, { kind: 'literal', value }])
      )
    });
    const pin = {
      name: 'feasible-mcp',
      transport: 'stdio' as const,
      resourceId: '88888888-8888-4888-8888-888888888888',
      revision: 1,
      digest: definition.digest,
      credentialIds: [],
      enabled: true
    };
    const nativeName = ownedName('mcp', SCOPE_ID, pin.resourceId, pin.revision);
    const artifacts = writeResourceDelivery({
      runtimeRoot: root,
      scopeId: SCOPE_ID,
      snapshotHash: 'feasible-snapshot',
      workspaceDirectory: root,
      stateDir: path.join(root, 'state'),
      nodePath: process.execPath,
      launcherPath: launcher,
      skills: [],
      mcp: [{ pin, definition, nativeName }],
      mcpSecrets: { byResource: new Map(), facts: [], sourceEnv: {} }
    });
    const server = artifacts.configMcp?.[nativeName] as { command: readonly string[] } | undefined;
    expect(server?.command).toBeDefined();
    const child = spawn(server!.command[0]!, server!.command.slice(1), {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' },
      stdio: ['pipe', 'pipe', 'ignore']
    });
    let exitFact: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('exit', (code, signal) => {
        exitFact = { code, signal };
        resolve(exitFact);
      });
    });
    try {
      const deadline = Date.now() + 5000;
      while (!statSyncSafe(summary) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(statSyncSafe(summary)).toBe(true);
      child.stdin.end();
      const exit = await Promise.race([
        exitPromise,
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error('feasible launcher exit timeout')), 5000)
        )
      ]);
      expect(exit.code).toBe(0);
    } finally {
      if (exitFact === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
        await Promise.race([exitPromise, new Promise((resolve) => setTimeout(resolve, 1000))]);
      }
    }
    const targetSummary = JSON.parse(readFileSync(summary, 'utf8'));
    const envKeys = Object.keys(literalEnv).sort();
    const envValues = envKeys.map((key) => literalEnv[key] ?? '');
    const argLengths = args.map((value) => Buffer.byteLength(value, 'utf8'));
    const envLengths = envValues.map((value) => Buffer.byteLength(value, 'utf8'));
    expect(targetSummary.argvEvidence).toEqual({
      count: 4,
      lengths: argLengths,
      totalBytes: argLengths.reduce((sum, value) => sum + value, 0),
      sha256: evidenceDigest(args)
    });
    expect(targetSummary.envEvidence).toEqual({
      count: 8,
      lengths: envLengths,
      totalBytes: envLengths.reduce((sum, value) => sum + value, 0),
      sha256: envEvidenceDigest(envKeys, literalEnv)
    });
  }, 20_000);

  it('preserves the empty-resource preparation path and reports it unavailable after process exit', async () => {
    const run = harness();
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: run.root,
      settings: {
        roleRevision: 1,
        scopeId: SCOPE_ID,
        model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
        instructions: ['empty resources'],
        skills: [],
        mcp: [],
        credentialIds: [MODEL_CREDENTIAL_ID]
      }
    });
    expect(preparation.resources).toBeUndefined();
    const ready = await run.runtime.nativeSessions.getPreparationResources(
      preparation.preparationId
    );
    expect(ready).toMatchObject({ status: 'ready', verified: true, resources: [] });
    run.spawner.children[0]!.exit(1, null);
    const dead = await run.runtime.nativeSessions.getPreparationResources(
      preparation.preparationId
    );
    expect(dead).toMatchObject({ status: 'unavailable', verified: false, resources: [] });
  });

  it.skipIf(process.platform !== 'darwin')('refuses enabled stdio delivery when the Darwin observer is unavailable', async () => {
    vi.resetModules();
    vi.doMock('../src/process-observer.js', () => ({
      checkMacosObserver: () => ({ available: false, path: '/missing', error: 'missing' })
    }));
    const { writeResourceDelivery: gated } = await import('../src/resource-delivery.js');
    const root = temporaryDirectory('workbench-w09-observer-gate-');
    temporaryDirectories.push(root);
    const definition = validateMcpDefinition({
      format: 'workbench-mcp-v1',
      transport: 'stdio',
      enabled: true,
      command: [process.execPath, '-e', 'process.stdin.resume()'],
      cwd: root,
      environment: {}
    });
    const pin = {
      name: 'gated-mcp',
      transport: 'stdio' as const,
      resourceId: '99999999-9999-4999-8999-999999999998',
      revision: 1,
      digest: definition.digest,
      credentialIds: [],
      enabled: true
    };
    const nativeName = ownedName('mcp', SCOPE_ID, pin.resourceId, pin.revision);
    const snapshotHash = 'observer-gate-snapshot';
    expect(() => gated({
      runtimeRoot: root,
      scopeId: SCOPE_ID,
      snapshotHash,
      workspaceDirectory: root,
      stateDir: path.join(root, 'state'),
      nodePath: process.execPath,
      launcherPath: '/tmp/not-used-launcher',
      skills: [],
      mcp: [{ pin, definition, nativeName }],
      mcpSecrets: { byResource: new Map(), facts: [], sourceEnv: {} }
    })).toThrow(/macos_process_observer_unavailable/);
    expect(statSyncSafe(path.join(root, 'scopes', SCOPE_ID, snapshotHash, 'resources', 'mcp', `${nativeName}.descriptor.json`))).toBe(false);

    const empty = gated({
      runtimeRoot: root,
      scopeId: SCOPE_ID,
      snapshotHash: 'observer-gate-empty',
      workspaceDirectory: root,
      stateDir: path.join(root, 'state'),
      nodePath: process.execPath,
      launcherPath: '/tmp/not-used-launcher',
      skills: [],
      mcp: [],
      mcpSecrets: { byResource: new Map(), facts: [], sourceEnv: {} }
    });
    expect(empty.configMcp).toBeUndefined();

    const disabledDefinition = validateMcpDefinition({
      format: 'workbench-mcp-v1',
      transport: 'stdio',
      enabled: false,
      command: [process.execPath, '-e', 'process.stdin.resume()'],
      cwd: root,
      environment: {}
    });
    const disabledPin = {
      name: 'gated-disabled',
      transport: 'stdio' as const,
      resourceId: '99999999-9999-4999-8999-999999999997',
      revision: 1,
      digest: disabledDefinition.digest,
      credentialIds: [],
      enabled: false
    };
    const disabledName = ownedName('mcp', SCOPE_ID, disabledPin.resourceId, disabledPin.revision);
    const disabled = gated({
      runtimeRoot: root,
      scopeId: SCOPE_ID,
      snapshotHash: 'observer-gate-disabled',
      workspaceDirectory: root,
      stateDir: path.join(root, 'state'),
      nodePath: process.execPath,
      launcherPath: '/tmp/not-used-launcher',
      skills: [],
      mcp: [{ pin: disabledPin, definition: disabledDefinition, nativeName: disabledName }],
      mcpSecrets: { byResource: new Map(), facts: [], sourceEnv: {} }
    });
    expect(disabled.configMcp?.[disabledName]).toMatchObject({ disabled: true });
    vi.doUnmock('../src/process-observer.js');
    vi.resetModules();
  });

  it('writes migration 0009 as nullable for old preparations', () => {
    const db = database();
    const table = db
      .prepare("SELECT name FROM pragma_table_info('runtime_preparations')")
      .all() as { name: string }[];
    expect(table.map((item) => item.name)).toContain('resource_snapshot_json');
    db.prepare(
      `INSERT INTO runtime_preparations
       (preparation_id, runtime_id, scope_id, snapshot_hash, process_id, agent_id,
        model_json, workspace_directory, config_path, created_at)
       VALUES ('p','r','s','h','x','a','{}','/tmp','/tmp/c','now')`
    ).run();
    const row = db
      .prepare('SELECT resource_snapshot_json FROM runtime_preparations WHERE preparation_id = ?')
      .get('p') as { resource_snapshot_json: string | null };
    expect(row.resource_snapshot_json).toBeNull();
    db.close();
  });
});

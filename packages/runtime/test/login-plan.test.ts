import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import {
  ClaudeNativeStatusService,
  CodexNativeStatusService,
  LocalOwnerRuntimeAuthorizer,
  OpenCodeNativeStatusService,
  PiNativeStatusService,
  RuntimeStore,
  runtimeMigrations,
  type RuntimeDatabase,
  type RuntimeInstallation
} from '../src/index.js';

function store(kind: string, executablePath = `/opt/${kind} "selected"/bin/${kind}`): RuntimeStore {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  const runtimeStore = new RuntimeStore(db as unknown as RuntimeDatabase);
  const installation: RuntimeInstallation = {
    runtimeId: '11111111-1111-4111-8111-111111111111',
    kind,
    executablePath,
    version: 'v1.0.0',
    capabilities: {},
    registeredAt: '2026-11-21T00:00:00.000Z'
  };
  runtimeStore.createInstallation(installation);
  return runtimeStore;
}

const authorizer = new LocalOwnerRuntimeAuthorizer();
const root = '/tmp/workbench login profiles';

function shellParses(display: string): boolean {
  return spawnSync('/bin/sh', ['-n', '-c', display], { encoding: 'utf8' }).status === 0;
}

describe('native login plans', () => {
  it('binds the selected Codex profile and quotes an executable path with spaces', async () => {
    const codexHome = `${root}/codex "selected"`;
    const service = new CodexNativeStatusService({
      store: store('codex', `/opt/codex 'selected' "profile"/bin/codex`),
      dataRoot: '/tmp/runtime-data',
      authorizer,
      codexHomeDirectory: codexHome,
      codexEnvironment: { HOME: '/tmp/codex-home' }
    });
    const plan = await service.planLogin({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      providerId: 'openai'
    });
    expect(plan.env.CODEX_HOME).toBe(codexHome);
    expect(plan.argv).toEqual(['login']);
    expect(plan.display).toContain('CODEX_HOME=');
    expect(plan.display).toContain(codexHome);
    expect(shellParses(plan.display)).toBe(true);
  });

  it('binds the selected Claude and Pi profiles without forwarding secrets', async () => {
    const claude = new ClaudeNativeStatusService({
      store: store('claude'),
      dataRoot: '/tmp/runtime-data',
      authorizer,
      claudeConfigDirectory: `${root}/claude profile`,
      claudeEnvironment: { HOME: '/tmp/claude-home' }
    });
    const claudePlan = await claude.planLogin({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      providerId: 'anthropic'
    });
    expect(claudePlan.env.CLAUDE_CONFIG_DIR).toBe(`${root}/claude profile`);
    expect(claudePlan.argv).toEqual(['auth', 'login']);
    expect(shellParses(claudePlan.display)).toBe(true);

    const pi = new PiNativeStatusService({
      store: store('pi'),
      dataRoot: '/tmp/runtime-data',
      authorizer,
      piAgentDirectory: `${root}/pi profile`,
      piEnvironment: { HOME: '/tmp/pi-home' }
    });
    const piPlan = await pi.planLogin({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      providerId: 'anthropic'
    });
    expect(piPlan.env.PI_CODING_AGENT_DIR).toBe(`${root}/pi profile`);
    expect(piPlan.argv).toEqual(['auth', 'login', 'anthropic']);
    expect(piPlan.hint).toBeUndefined();
    expect(shellParses(piPlan.display)).toBe(true);

    const piGeneric = await pi.planLogin({ runtimeId: '11111111-1111-4111-8111-111111111111' });
    expect(piGeneric.argv).toEqual([]);
    expect(piGeneric.hint).toContain('/login');
    expect(piGeneric.display).not.toContain('/login');
    expect(shellParses(piGeneric.display)).toBe(true);
  });

  it('binds the selected OpenCode data root', async () => {
    const service = new OpenCodeNativeStatusService({
      store: store('opencode'),
      dataRoot: '/tmp/runtime-data',
      authorizer,
      nativeDataDirectory: `${root}/opencode data`
    });
    const plan = await service.planLogin({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      providerId: 'opencode-go'
    });
    expect(plan.env.XDG_DATA_HOME).toBe(`${root}/opencode data`);
    expect(plan.argv).toEqual(['auth', 'login']);
    expect(plan.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(shellParses(plan.display)).toBe(true);
  });
});

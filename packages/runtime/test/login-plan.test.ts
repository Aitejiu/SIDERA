import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  OarNativeStatusService,
  RuntimeStore,
  runtimeMigrations,
  type RuntimeDatabase,
  type RuntimeInstallation
} from '../src/index.js';

function store(
  kind: string,
  executablePath = `/opt/${kind} "selected"/bin/${kind}`,
  version = kind === 'opencode' ? 'v2.3.2' : 'v1.5.2'
): RuntimeStore {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  const runtimeStore = new RuntimeStore(db as unknown as RuntimeDatabase);
  const installation: RuntimeInstallation = {
    runtimeId: '11111111-1111-4111-8111-111111111111',
    kind,
    executablePath,
    version,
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

describe('OAR native login plans', () => {
  it('binds the selected Codex profile and quotes an executable path with spaces', async () => {
    const codexHome = `${root}/codex "selected"`;
    const service = new OarNativeStatusService({
      store: store('codex', `/opt/codex 'selected' "profile"/bin/codex`),
      dataRoot: '/tmp/runtime-data',
      authorizer,
      codexHomeDirectory: codexHome,
      codexEnvironment: { HOME: '/tmp/codex-home', OPENAI_API_KEY: 'must-not-leak-into-plan' }
    });
    const plan = await service.planLogin({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      providerId: 'openai'
    });
    expect(plan.env.CODEX_HOME).toBe(codexHome);
    expect(plan.env).not.toHaveProperty('OPENAI_API_KEY');
    expect(plan.argv).toEqual(['login']);
    expect(plan.display).toContain('CODEX_HOME=');
    expect(plan.display).toContain(codexHome);
    expect(shellParses(plan.display)).toBe(true);
  });

  it('binds the selected Claude and Pi profiles without forwarding secrets', async () => {
    const claude = new OarNativeStatusService({
      store: store('claude'),
      dataRoot: '/tmp/runtime-data',
      authorizer,
      claudeConfigDirectory: `${root}/claude profile`,
      claudeEnvironment: {
        HOME: '/tmp/claude-home',
        ANTHROPIC_API_KEY: 'sk-ant-must-not-leak'
      }
    });
    const claudePlan = await claude.planLogin({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      providerId: 'anthropic'
    });
    expect(claudePlan.env.CLAUDE_CONFIG_DIR).toBe(`${root}/claude profile`);
    expect(claudePlan.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(claudePlan.argv).toEqual(['auth', 'login']);
    expect(shellParses(claudePlan.display)).toBe(true);

    const pi = new OarNativeStatusService({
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

  it('plans shell-safe login commands for additional OAR CLIs and refuses external-only runtimes', async () => {
    const cases = [
      { kind: 'antigravity', expectedArgv: ['acp', '--login'] },
      { kind: 'grok', expectedArgv: ['login', '--device-auth'] },
      { kind: 'devin', expectedArgv: ['auth', 'login'] },
      { kind: 'kimi', expectedArgv: ['login'] },
      { kind: 'qoder', expectedArgv: ['login'] },
      { kind: 'factory', expectedArgv: [] }
    ] as const;

    for (const item of cases) {
      const service = new OarNativeStatusService({
        store: store(item.kind, undefined, 'v2.5.0'),
        dataRoot: '/tmp/runtime-data',
        authorizer,
        homeDirectory: '/tmp/oar-home'
      });
      const plan = await service.planLogin({ runtimeId: '11111111-1111-4111-8111-111111111111' });
      expect(plan.argv).toEqual(item.expectedArgv);
      expect(shellParses(plan.display)).toBe(true);
      if (item.kind === 'factory') {
        expect(plan.hint).toContain('FACTORY_API_KEY');
      }
    }

    for (const externalKind of ['dsh', 'bottega'] as const) {
      const service = new OarNativeStatusService({
        store: store(externalKind),
        dataRoot: '/tmp/runtime-data',
        authorizer
      });
      await expect(
        service.planLogin({ runtimeId: '11111111-1111-4111-8111-111111111111' })
      ).rejects.toMatchObject({ reasonCode: 'native_login_unsupported' });
    }
  });

  it('refuses to plan a login for an OpenCode version below the OAR version floor', async () => {
    const service = new OarNativeStatusService({
      store: store('opencode', undefined, 'v1.17.0'),
      dataRoot: '/tmp/runtime-data',
      authorizer,
      nativeDataDirectory: `${root}/opencode data`
    });
    await expect(
      service.planLogin({
        runtimeId: '11111111-1111-4111-8111-111111111111',
        providerId: 'opencode-go'
      })
    ).rejects.toMatchObject({
      reasonCode: 'opencode_version_unsupported'
    });
  });

  it('fails closed when authorizer is omitted or denies native.login', async () => {
    const withoutAuthorizer = new OarNativeStatusService({
      store: store('codex'),
      dataRoot: '/tmp/runtime-data',
      codexHomeDirectory: `${root}/codex policy`
    });
    await expect(
      withoutAuthorizer.planLogin({
        runtimeId: '11111111-1111-4111-8111-111111111111',
        providerId: 'openai'
      })
    ).rejects.toMatchObject({
      reasonCode: 'native_login_forbidden'
    });

    const policy = {
      authorize(action: string) {
        if (action !== 'native.status') throw new Error('host policy denied login');
      }
    };
    const service = new OarNativeStatusService({
      store: store('codex'),
      dataRoot: '/tmp/runtime-data',
      authorizer: policy as never,
      codexHomeDirectory: `${root}/codex policy`,
      codexEnvironment: { HOME: '/tmp/codex-home' }
    });
    await expect(
      service.planLogin({
        runtimeId: '11111111-1111-4111-8111-111111111111',
        providerId: 'openai'
      })
    ).rejects.toMatchObject({
      reasonCode: 'native_login_forbidden'
    });
  });

  it('binds the selected OpenCode data root and refuses OPENCODE_DB overrides', async () => {
    const service = new OarNativeStatusService({
      store: store('opencode'),
      dataRoot: '/tmp/runtime-data',
      authorizer,
      nativeDataDirectory: `${root}/opencode data`,
      hostEnv: { HOME: '/tmp/home' }
    });
    const plan = await service.planLogin({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      providerId: 'opencode-go'
    });
    expect(plan.env.XDG_DATA_HOME).toBe(`${root}/opencode data`);
    expect(plan.argv).toEqual(['auth', 'login']);
    expect(plan.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(shellParses(plan.display)).toBe(true);

    const dbOverride = new OarNativeStatusService({
      store: store('opencode'),
      dataRoot: '/tmp/runtime-data',
      authorizer,
      nativeDataDirectory: `${root}/opencode data`,
      hostEnv: { HOME: '/tmp/home', OPENCODE_DB: '/tmp/other.db' }
    });
    await expect(
      dbOverride.planLogin({ runtimeId: '11111111-1111-4111-8111-111111111111' })
    ).rejects.toMatchObject({ reasonCode: 'native_db_override_unsupported' });
  });

  it('OAR1-R1-02: never leaks COPILOT_GITHUB_TOKEN, HF_TOKEN, or arbitrary host overrides into planLogin or inspect().login', async () => {
    const syntheticCopilot = 'ghu_synthetic_copilot_token_never_leak_01';
    const syntheticHf = 'hf_synthetic_token_never_leak_02';
    const piDir = `${root}/pi-missing-profile-r1-02`;
    const service = new OarNativeStatusService({
      store: store('pi'),
      dataRoot: '/tmp/runtime-data',
      authorizer,
      piAgentDirectory: piDir,
      piEnvironment: {
        HOME: '/tmp/pi-home',
        COPILOT_GITHUB_TOKEN: syntheticCopilot,
        HF_TOKEN: syntheticHf,
        ARBITRARY_CUSTOM_VAR: 'should-not-appear-in-login-env'
      },
      runtimeEnvironmentOverrides: {
        pi: {
          COPILOT_GITHUB_TOKEN: syntheticCopilot,
          HF_TOKEN: syntheticHf
        }
      }
    });

    const plan = await service.planLogin({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      providerId: 'github-copilot'
    });
    expect(Object.keys(plan.env).sort()).toEqual([
      'HOME',
      'LANG',
      'LC_ALL',
      'PATH',
      'PI_CODING_AGENT_DIR',
      'TMPDIR'
    ]);
    expect(plan.env.PI_CODING_AGENT_DIR).toBe(piDir);
    const planJson = JSON.stringify(plan);
    expect(planJson).not.toContain(syntheticCopilot);
    expect(planJson).not.toContain(syntheticHf);
    expect(planJson).not.toContain('should-not-appear-in-login-env');

    const status = await service.inspect({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      providerId: 'github-copilot'
    });
    expect(status.login).toBeDefined();
    const statusJson = JSON.stringify(status);
    expect(statusJson).not.toContain(syntheticCopilot);
    expect(statusJson).not.toContain(syntheticHf);
    expect(statusJson).not.toContain('should-not-appear-in-login-env');
  });
});

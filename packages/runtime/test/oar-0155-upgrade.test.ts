import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBuiltinHarnesses, createRuntime } from '../src/index.js';
import { createOarDriver } from '../src/drivers/oar/index.js';
import { createScriptedDriver } from '../src/drivers/scripted/index.js';

type OarDriverOptions = NonNullable<Parameters<typeof createOarDriver>[0]>;
type OarRuntimeMap = NonNullable<OarDriverOptions['runtimes']>;
type OarRuntimeHandle = OarRuntimeMap extends ReadonlyMap<string, infer RuntimeHandle>
  ? RuntimeHandle
  : OarRuntimeMap extends Readonly<Record<string, infer RuntimeHandle>>
    ? RuntimeHandle
    : never;

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('L1-OAR-0155 Muse Code, upgrade, metadata, and native sideQuestion contracts', () => {
  it('registers the official muse passthrough descriptor with isolated XDG config and expected capabilities', () => {
    const harnesses = createBuiltinHarnesses();
    const muse = harnesses.find((harness) => harness.id === 'muse');
    expect(muse).toBeDefined();
    expect(muse).toMatchObject({
      id: 'muse',
      binaryNames: ['muse'],
      binaryOverrideEnv: 'OAR_MUSE_BIN',
      profileEnv: { XDG_CONFIG_HOME: 'xdg-config' },
      supportsCrossCwdResume: false,
      supportsHistoryInjection: false,
      instructions: {
        supportsSystemPromptReplace: false,
        supportsAppendSystemPrompt: true
      },
      permissions: {
        supportsNativeReadOnly: false,
        supportsSandboxReadOnlyFallback: true,
        supportsDisallowedTools: false
      }
    });
    const scripted = createScriptedDriver();
    const runtime = createRuntime({ driver: scripted, hostHome: makeTempDir('sdr-muse-home-') });
    expect(runtime.getDescriptor('muse')).toMatchObject({
      id: 'muse',
      binaryNames: ['muse'],
      binaryOverrideEnv: 'OAR_MUSE_BIN'
    });
    const profileRoot = makeTempDir('sdr-muse-prof-');
    return (async () => {
      const session = await runtime.openSession({ runtimeId: 'muse', cwd: profileRoot, profileRoot });
      await session.dispose();
      const input = scripted.getLastOpenInput('muse');
      expect(input?.env.XDG_CONFIG_HOME).toBe(path.join(input!.profileDir, 'xdg-config'));
    })();
  });

  it('maps OAR 0.155.4 auth/model/update metadata, upgrade, capability flags, graceful ephemeral fallback, and native sideQuestion', async () => {
    const home = makeTempDir('sdr-oar155-home-');
    const profileRoot = makeTempDir('sdr-oar155-prof-');
    const cwd = makeTempDir('sdr-oar155-cwd-');
    const sideQuestionCalls: Array<Record<string, unknown>> = [];
    const upgradeCalls: Array<Record<string, unknown>> = [];
    const sessionOpenCalls: Array<Record<string, unknown>> = [];
    const openSteps: Array<Record<string, unknown>> = [];

    let updateMode: 'ok' | 'unavailable' | 'unavailable_no_versions' = 'ok';
    let upgradeMode: 'upgraded' | 'current' | 'failed' | 'unsupported' = 'upgraded';
    let sideMode: 'ok' | 'failed' | 'throw' = 'ok';
    let refuseEphemeralOptions = false;

    const fakeOarSession = {
      id: 'native-session-abc',
      capabilities: {
        queue: { durable: false },
        attribution: 'attributed',
        images: false
      },
      prompt: async () => ({ kind: 'accepted' }),
      queue: async () => ({ kind: 'accepted' }),
      abort: async () => ({ kind: 'accepted' }),
      dispose: async () => {},
      rawEvents: () => () => {},
      status: () => ({ value: { kind: 'idle' }, seq: -1 }),
      model: () => ({ value: null, seq: -1 }),
      effort: () => ({ value: null, seq: -1 }),
      usage: () => ({ value: { total: null }, seq: -1 }),
      contextUsage: () => ({ value: null, seq: -1 }),
      nativeSessionFile: async () => null
    };

    const fakeRuntime = {
      id: 'claude',
      brand: { name: 'Fake Claude', icon: 'claude' },
      execution: 'process',
      placement: 'isolated',
      minVersion: '1.0.0',
      verifiedPlatforms: ['darwin', 'linux'],
      refusedSessionOptions: {},
      sessionCapabilities: () => ({
        steer: true,
        images: true,
        sideQuestion: true,
        refusedSessionOptions: refuseEphemeralOptions
          ? { ephemeral: 'ephemeral not supported', maxTokens: 'maxTokens not supported' }
          : {}
      }),
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/fake/bin/claude',
        version: '2.1.400'
      }),
      authStatus: async () => ({
        kind: 'logged_in',
        source: 'fake-status',
        account: {
          method: 'oauth',
          email: 'pilot@example.test',
          trainingOptIn: true
        }
      }),
      listModels: async () => ({
        kind: 'ok',
        models: [
          {
            id: 'claude-sonnet',
            displayName: 'Claude Sonnet',
            effortLevels: ['low', 'high'],
            effortDetails: [
              { id: 'low', displayName: 'Low', description: 'Fast responses' },
              { id: 'high' }
            ],
            defaultEffort: 'low',
            serviceTiers: ['fast'],
            serviceTierDetails: [{ id: 'fast', displayName: 'Fast tier' }],
            defaultServiceTier: 'fast'
          }
        ]
      }),
      checkUpdate: async () => {
        if (updateMode === 'ok') {
          return {
            kind: 'ok',
            installed: '1.0.0',
            latest: '1.2.0',
            updateAvailable: true,
            channel: 'stable',
            source: 'native-updater'
          };
        }
        if (updateMode === 'unavailable') {
          return {
            kind: 'unavailable',
            reason: 'package_manager',
            installed: '1.0.0',
            latest: '1.2.0',
            source: 'homebrew'
          };
        }
        return {
          kind: 'unavailable',
          reason: 'updates_disabled',
          source: 'native-updater'
        };
      },
      upgrade: async (_installation: unknown, opts?: Record<string, unknown>) => {
        upgradeCalls.push({ ...(opts ?? {}) });
        if (upgradeMode === 'upgraded') {
          return { kind: 'upgraded', from: '1.0.0', to: '1.2.0', output: 'upgraded ok' };
        }
        if (upgradeMode === 'current') {
          return {
            kind: 'current',
            version: '1.2.0',
            check: { kind: 'ok', installed: '1.2.0', latest: '1.2.0', source: 'x' }
          };
        }
        if (upgradeMode === 'failed') {
          return { kind: 'failed', exitCode: 1, output: 'boom', reason: 'permission_denied' };
        }
        return { kind: 'unsupported', reason: 'requires_terminal', detail: 'needs tty' };
      },
      sideQuestion: async (_installation: unknown, opts: Record<string, unknown>) => {
        sideQuestionCalls.push({ ...opts });
        if (sideMode === 'throw') {
          throw new Error('native failure with super-secret-token-12345');
        }
        if (sideMode === 'failed') {
          return {
            kind: 'failed',
            reason: 'fork failed super-secret-token-12345',
            usage: { input: 2, output: 1 }
          };
        }
        return {
          kind: 'ok',
          answer: 'native fork answer super-secret-token-12345',
          usage: { input: 7, output: 3, cacheRead: 4 }
        };
      },
      session: async (_installation: unknown, opts: Record<string, unknown>) => {
        sessionOpenCalls.push({ ...opts });
        const telemetry = opts.telemetry as
          | { readonly onOpenStep?: (step: Record<string, unknown>) => void }
          | undefined;
        telemetry?.onOpenStep?.({
          seq: 1,
          method: 'prepare',
          durationMs: 9,
          outcome: 'success'
        });
        return fakeOarSession;
      }
    } as unknown as OarRuntimeHandle;

    const driver = createOarDriver({ runtimes: { claude: fakeRuntime } });
    const runtime = createRuntime({
      driver,
      hostHome: home,
      hostEnv: {}
    });

    const probe = await runtime.probe('claude');
    expect(probe.installed).toBe(true);
    expect(probe.capabilities).toMatchObject({
      sideQuestion: true,
      ephemeral: true,
      upgrade: true
    });

    const auth = await runtime.authStatus('claude');
    expect(auth).toMatchObject({
      runtimeId: 'claude',
      authenticated: true,
      trainingOptIn: true
    });

    const models = await runtime.listModels('claude');
    expect(models).toEqual([
      {
        id: 'claude-sonnet',
        label: 'Claude Sonnet',
        effortLevels: ['low', 'high'],
        effortDetails: [
          { id: 'low', displayName: 'Low', description: 'Fast responses' },
          { id: 'high' }
        ],
        defaultEffort: 'low',
        serviceTiers: ['fast'],
        serviceTierDetails: [{ id: 'fast', displayName: 'Fast tier' }],
        defaultServiceTier: 'fast'
      }
    ]);

    updateMode = 'ok';
    expect(await runtime.checkUpdate('claude')).toEqual({
      runtimeId: 'claude',
      currentVersion: '1.0.0',
      latestVersion: '1.2.0',
      updateAvailable: true,
      channel: 'stable',
      source: 'native-updater'
    });
    updateMode = 'unavailable';
    expect(await runtime.checkUpdate('claude')).toEqual({
      runtimeId: 'claude',
      currentVersion: '1.0.0',
      latestVersion: '1.2.0',
      updateAvailable: true,
      managedExternally: true,
      unavailableReason: 'package_manager',
      source: 'homebrew'
    });
    updateMode = 'unavailable_no_versions';
    expect(await runtime.checkUpdate('claude')).toBeNull();

    upgradeMode = 'upgraded';
    expect(await runtime.upgrade('claude', { timeoutMs: 4321 })).toEqual({
      runtimeId: 'claude',
      kind: 'upgraded',
      previousVersion: '1.0.0',
      installedVersion: '1.2.0',
      output: 'upgraded ok'
    });
    expect(upgradeCalls[0]).toMatchObject({ timeoutMs: 4321 });
    upgradeMode = 'current';
    expect(await runtime.upgrade('claude')).toEqual({
      runtimeId: 'claude',
      kind: 'up_to_date',
      installedVersion: '1.2.0'
    });
    upgradeMode = 'failed';
    expect(await runtime.upgrade('claude')).toEqual({
      runtimeId: 'claude',
      kind: 'failed',
      reason: 'permission_denied',
      output: 'boom'
    });
    upgradeMode = 'unsupported';
    expect(await runtime.upgrade('claude')).toEqual({
      runtimeId: 'claude',
      kind: 'unsupported',
      reason: 'requires_terminal',
      output: 'needs tty'
    });

    // Unsupported CLI without runtime.upgrade -> deterministic unsupported.
    const scriptedRuntime = createRuntime({
      driver: createScriptedDriver(),
      hostHome: home,
      hostEnv: {}
    });
    expect(await scriptedRuntime.upgrade('claude')).toEqual({
      runtimeId: 'claude',
      kind: 'unsupported',
      reason: 'upgrade_not_supported'
    });

    // Refused ephemeral/maxTokens are omitted gracefully; supported ones are forwarded.
    refuseEphemeralOptions = true;
    const degraded = await runtime.openSession({
      runtimeId: 'claude',
      cwd,
      profileRoot,
      ephemeral: true,
      maxTokens: 512,
      onOpenStep: (step) => openSteps.push({ ...step })
    });
    expect(sessionOpenCalls[0]?.ephemeral).toBeUndefined();
    expect(sessionOpenCalls[0]?.maxTokens).toBeUndefined();
    expect(openSteps[0]).toMatchObject({ seq: 1, method: 'prepare', durationMs: 9 });
    await degraded.dispose();

    refuseEphemeralOptions = false;
    const full = await runtime.openSession({
      runtimeId: 'claude',
      cwd,
      profileRoot,
      ephemeral: true,
      maxTokens: 512,
      effort: 'high',
      effortFallback: 'any',
      auth: { mode: 'env', credentials: { TEST_TOKEN: 'super-secret-token-12345' } }
    });
    expect(sessionOpenCalls[1]).toMatchObject({
      ephemeral: true,
      maxTokens: 512,
      effortFallback: 'any'
    });
    expect(typeof full.askSideQuestion).toBe('function');

    sideMode = 'ok';
    const side = await full.askSideQuestion!({
      question: 'what changed?',
      model: 'claude-fast',
      timeoutMs: 250
    });
    expect(side).toEqual({
      ok: true,
      answer: 'native fork answer [REDACTED]',
      usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 4 },
      mechanism: 'native_fork'
    });
    expect(sideQuestionCalls[0]).toMatchObject({
      sessionId: 'native-session-abc',
      cwd: path.resolve(cwd),
      question: 'what changed?',
      model: 'claude-fast',
      timeoutMs: 250
    });
    expect(sideQuestionCalls[0]?.env).toBeDefined();

    sideMode = 'failed';
    const sideFailed = await full.askSideQuestion!({ question: 'again?' });
    expect(sideFailed).toEqual({
      ok: false,
      reason: 'fork failed [REDACTED]',
      usage: { inputTokens: 2, outputTokens: 1 },
      mechanism: 'native_fork'
    });

    sideMode = 'throw';
    await expect(full.askSideQuestion!({ question: 'boom?' })).rejects.toThrow(/REDACTED/);
    await full.dispose();
  });
});

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { RuntimeMountError, RuntimeNotFoundError } from '../src/contracts/index.js';
import {
  createOarDriver,
  resolveOarModelSelector
} from '../src/drivers/oar/index.js';
import { createRuntime } from '../src/index.js';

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

function createFakeSession() {
  return {
    id: 'native-seam-session',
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
    contextUsage: () => ({ value: null, seq: -1 })
  };
}

describe('L1 L4 seam contracts', () => {
  it('passes through OAR native model metadata fields in listModels', async () => {
    const fakeRuntime = {
      id: 'opencode',
      brand: { name: 'Fake OpenCode', icon: 'opencode' },
      execution: 'process',
      placement: 'isolated',
      minVersion: '1.0.0',
      verifiedPlatforms: ['darwin', 'linux'],
      refusedSessionOptions: {},
      sessionCapabilities: () => ({ steer: true, images: true }),
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/fake/bin/opencode',
        version: '2.0.0'
      }),
      listModels: async () => ({
        kind: 'ok',
        models: [
          {
            id: 'openai/gpt-5',
            resolvedId: 'gpt-5-2026',
            displayName: 'GPT-5',
            effortLevels: ['low', 'high'],
            effortUnavailableReason: 'effort menu unavailable',
            default: true,
            disabled: { reason: 'quota exhausted' },
            provider: { id: 'openai', displayName: 'OpenAI' }
          },
          {
            id: 'anthropic/claude',
            displayName: 'Claude'
          }
        ]
      })
    } as unknown as OarRuntimeHandle;

    const driver = createOarDriver({ runtimes: { opencode: fakeRuntime } });
    const runtime = createRuntime({
      driver,
      hostHome: makeTempDir('sdr-l1-seam-home-'),
      hostEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin' }
    });

    const models = await runtime.listModels('opencode');
    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({
      id: 'openai/gpt-5',
      label: 'GPT-5',
      providerId: 'openai',
      providerLabel: 'OpenAI',
      resolvedId: 'gpt-5-2026',
      isDefault: true,
      disabledReason: 'quota exhausted',
      effortUnavailableReason: 'effort menu unavailable',
      effortLevels: ['low', 'high']
    });
    expect('providerId' in models[1]!).toBe(false);
    expect('providerLabel' in models[1]!).toBe(false);
    expect('resolvedId' in models[1]!).toBe(false);
    expect('isDefault' in models[1]!).toBe(false);
    expect('disabledReason' in models[1]!).toBe(false);
    expect('effortUnavailableReason' in models[1]!).toBe(false);
  });

  it('maps multi-provider OAR runtimes to configuredProviders whether zero or some providers are configured', async () => {
    const providerList = [
      {
        providerId: 'anthropic',
        configured: true,
        method: 'oauth' as const,
        label: 'Claude Pro',
        subscription: true
      },
      {
        providerId: 'openai',
        configured: false
      }
    ];
    const fakeRuntime = {
      id: 'opencode',
      brand: { name: 'Fake OpenCode', icon: 'opencode' },
      execution: 'process',
      placement: 'isolated',
      minVersion: '1.0.0',
      verifiedPlatforms: ['darwin', 'linux'],
      refusedSessionOptions: {},
      sessionCapabilities: () => ({ steer: true }),
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/fake/bin/opencode',
        version: '2.0.0'
      }),
      providers: async () => providerList.map((p) => ({ ...p }))
    } as unknown as OarRuntimeHandle;

    const driver = createOarDriver({ runtimes: { opencode: fakeRuntime } });
    const runtime = createRuntime({
      driver,
      hostHome: makeTempDir('sdr-l1-provider-home-'),
      hostEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin' }
    });

    const withConfigured = await runtime.authStatus('opencode');
    expect(withConfigured.authenticated).toBe(true);
    expect(withConfigured.method).toBe('oauth');
    expect(withConfigured.accountLabel).toBe('anthropic');
    expect(withConfigured.configuredProviders).toEqual([
      {
        providerId: 'anthropic',
        configured: true,
        method: 'oauth',
        label: 'Claude Pro',
        subscription: true
      },
      {
        providerId: 'openai',
        configured: false
      }
    ]);

    providerList[0]!.configured = false;
    const noneConfigured = await runtime.authStatus('opencode');
    expect(noneConfigured.authenticated).toBe(false);
    expect(noneConfigured.detail).toBe('no_provider_configured');
    expect(noneConfigured.configuredProviders).toEqual([
      {
        providerId: 'anthropic',
        configured: false,
        method: 'oauth',
        label: 'Claude Pro',
        subscription: true
      },
      {
        providerId: 'openai',
        configured: false
      }
    ]);
  });

  it('applies RuntimeEngine binary overrides to probe/listModels/openSession, respects explicit session env, clears on null, and rejects unknown runtime', async () => {
    const overridePath = path.join(makeTempDir('sdr-l1-override-bin-'), 'bin', 'opencode-custom');
    const observedProbeEnvs: Array<Record<string, string | null> | undefined> = [];
    const observedModelEnvs: Array<Record<string, string | null> | undefined> = [];
    const observedSessionEnvs: Array<Record<string, string | null> | undefined> = [];

    const fakeRuntime = {
      id: 'opencode',
      brand: { name: 'Fake OpenCode', icon: 'opencode' },
      execution: 'process',
      placement: 'isolated',
      minVersion: '1.0.0',
      verifiedPlatforms: ['darwin', 'linux'],
      refusedSessionOptions: {},
      sessionCapabilities: () => ({ steer: true }),
      installation: async (opts?: { readonly env?: Record<string, string | null> }) => {
        observedProbeEnvs.push(opts?.env);
        const bin = opts?.env?.OAR_OPENCODE_BIN;
        if (typeof bin === 'string' && bin.length > 0) {
          return {
            kind: 'available',
            via: 'executable',
            command: bin,
            version: '2.0.0'
          };
        }
        return { kind: 'not_found' };
      },
      listModels: async (
        _installation: unknown,
        opts?: { readonly env?: Record<string, string | null> }
      ) => {
        observedModelEnvs.push(opts?.env);
        if (opts?.env?.OAR_OPENCODE_BIN !== overridePath) {
          return { kind: 'unauthenticated' };
        }
        return { kind: 'ok', models: [{ id: 'seam-model', displayName: 'Seam Model' }] };
      },
      session: async (_installation: unknown, opts?: { readonly env?: Record<string, string | null> }) => {
        observedSessionEnvs.push(opts?.env);
        return createFakeSession();
      }
    } as unknown as OarRuntimeHandle;

    const driver = createOarDriver({ runtimes: { opencode: fakeRuntime } });
    const runtime = createRuntime({
      driver,
      hostHome: makeTempDir('sdr-l1-override-home-'),
      hostEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin' }
    });

    expect(await runtime.probe('opencode')).toMatchObject({ installed: false });
    expect(await runtime.listModels('opencode')).toEqual([]);
    expect(runtime.getBinaryOverrides()).toEqual({});

    expect(() => runtime.setBinaryOverride('unknown-runtime', overridePath)).toThrow(
      RuntimeNotFoundError
    );
    expect(() => runtime.setBinaryOverride('opencode', '/bad\0path')).toThrow(RuntimeMountError);

    // Whitespace is trimmed and resolved to an absolute path before storage.
    runtime.setBinaryOverride('opencode', `  ${path.join(path.dirname(overridePath), '.', 'opencode-custom')}  `);
    expect(runtime.getBinaryOverrides()).toEqual({ opencode: overridePath });

    const probed = await runtime.probe('opencode');
    expect(probed).toMatchObject({
      installed: true,
      binaryPath: overridePath,
      version: '2.0.0'
    });
    expect(observedProbeEnvs.at(-1)?.OAR_OPENCODE_BIN).toBe(overridePath);

    expect(await runtime.listModels('opencode')).toEqual([
      { id: 'seam-model', label: 'Seam Model' }
    ]);
    expect(observedModelEnvs.at(-1)?.OAR_OPENCODE_BIN).toBe(overridePath);

    const profileRoot = makeTempDir('sdr-l1-override-prof-');
    const cwd = makeTempDir('sdr-l1-override-cwd-');
    const session = await runtime.openSession({ runtimeId: 'opencode', cwd, profileRoot });
    expect(observedSessionEnvs.at(-1)?.OAR_OPENCODE_BIN).toBe(overridePath);
    await session.dispose();

    // Explicit per-session env override wins over the engine-level override.
    const explicitSession = await runtime.openSession({
      runtimeId: 'opencode',
      cwd,
      profileRoot,
      env: { OAR_OPENCODE_BIN: '/explicit/session/bin' }
    });
    expect(observedSessionEnvs.at(-1)?.OAR_OPENCODE_BIN).toBe('/explicit/session/bin');
    await explicitSession.dispose();

    // Clearing the override restores default resolution and session mounting.
    runtime.setBinaryOverride('opencode', null);
    expect(runtime.getBinaryOverrides()).toEqual({});
    expect(await runtime.probe('opencode')).toMatchObject({ installed: false });
    expect(await runtime.listModels('opencode')).toEqual([]);

    // Empty/whitespace string also clears and returns a defensive shallow copy.
    runtime.setBinaryOverride('opencode', overridePath);
    runtime.setBinaryOverride('opencode', '   ');
    expect(runtime.getBinaryOverrides()).toEqual({});
  });

  it('resolves multi-provider OAR model selectors while leaving single-provider runtimes bare', () => {
    const opencodeRuntime = {
      id: 'opencode',
      providers: async () => []
    } as unknown as Parameters<typeof resolveOarModelSelector>[0];
    const piRuntime = {
      id: 'pi',
      providers: async () => []
    } as unknown as Parameters<typeof resolveOarModelSelector>[0];
    const dshRuntime = {
      id: 'dsh'
    } as unknown as Parameters<typeof resolveOarModelSelector>[0];
    const perProviderRuntime = {
      id: 'custom-multi',
      credentials: { scope: 'per_provider' as const }
    } as unknown as Parameters<typeof resolveOarModelSelector>[0];
    const claudeRuntime = {
      id: 'claude'
    } as unknown as Parameters<typeof resolveOarModelSelector>[0];
    const codexRuntime = {
      id: 'codex'
    } as unknown as Parameters<typeof resolveOarModelSelector>[0];

    expect(
      resolveOarModelSelector(opencodeRuntime, 'deepseek-v4.1-flash', 'opencode-go')
    ).toBe('opencode-go/deepseek-v4.1-flash');
    expect(
      resolveOarModelSelector(opencodeRuntime, 'opencode-go/deepseek-v4.1-flash', 'opencode-go')
    ).toBe('opencode-go/deepseek-v4.1-flash');
    expect(resolveOarModelSelector(piRuntime, 'deepseek-v4.1-flash', 'opencode-go')).toBe(
      'opencode-go/deepseek-v4.1-flash'
    );
    expect(resolveOarModelSelector(dshRuntime, 'deepseek-v4.1-flash', 'opencode-go')).toBe(
      'opencode-go/deepseek-v4.1-flash'
    );
    expect(resolveOarModelSelector(perProviderRuntime, 'm1', 'p1')).toBe('p1/m1');
    expect(resolveOarModelSelector(opencodeRuntime, '  m1  ', '  p1  ')).toBe('p1/m1');
    expect(resolveOarModelSelector(opencodeRuntime, 'm1', '')).toBe('m1');
    expect(resolveOarModelSelector(opencodeRuntime, 'm1')).toBe('m1');
    expect(resolveOarModelSelector(opencodeRuntime, undefined, 'p1')).toBeUndefined();
    expect(resolveOarModelSelector(claudeRuntime, 'claude-sonnet-4-6', 'anthropic')).toBe(
      'claude-sonnet-4-6'
    );
    expect(resolveOarModelSelector(codexRuntime, 'gpt-5', 'openai')).toBe('gpt-5');
  });

  it('keeps the read-only os-sandbox wrapper for setBinaryOverride binaries and resolves it before mount modules run', async () => {
    const customBinDir = makeTempDir('sdr-l1-cr01-bin-');
    const customBinPath = path.join(customBinDir, 'custom-opencode');
    fs.writeFileSync(customBinPath, '#!/bin/sh\necho custom-opencode\n', {
      encoding: 'utf8',
      mode: 0o755
    });
    fs.chmodSync(customBinPath, 0o755);

    const observedSessionEnvs: Array<Record<string, string | null> | undefined> = [];
    const fakeRuntime = {
      id: 'opencode',
      brand: { name: 'Fake OpenCode', icon: 'opencode' },
      execution: 'process',
      placement: 'isolated',
      minVersion: '1.0.0',
      verifiedPlatforms: ['darwin', 'linux'],
      refusedSessionOptions: {},
      sessionCapabilities: () => ({ steer: true }),
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/fake/bin/opencode',
        version: '2.0.0'
      }),
      session: async (
        _installation: unknown,
        opts?: { readonly env?: Record<string, string | null> }
      ) => {
        observedSessionEnvs.push(opts?.env);
        return createFakeSession();
      }
    } as unknown as OarRuntimeHandle;

    const driver = createOarDriver({ runtimes: { opencode: fakeRuntime } });
    const runtime = createRuntime({
      driver,
      hostHome: makeTempDir('sdr-l1-cr01-home-'),
      hostEnv: { PATH: '/usr/bin:/bin' }
    });
    runtime.setBinaryOverride('opencode', customBinPath);

    const profileRoot = makeTempDir('sdr-l1-cr01-prof-');
    const cwd = makeTempDir('sdr-l1-cr01-cwd-');
    const session = await runtime.openSession({
      runtimeId: 'opencode',
      cwd,
      profileRoot,
      permissions: { mode: 'read-only' }
    });
    const wrapperPath = path.join(session.profileDir, '.sidera-bin', 'opencode');
    expect(observedSessionEnvs.at(-1)?.OAR_OPENCODE_BIN).toBe(wrapperPath);
    expect(observedSessionEnvs.at(-1)?.OAR_OPENCODE_BIN).not.toBe(customBinPath);
    expect(fs.existsSync(wrapperPath)).toBe(true);
    expect(fs.readFileSync(wrapperPath, 'utf8')).toContain(customBinPath);
    await session.dispose();
  });

  it('keeps packages/runtime/src/modules/** and harnesses/** at zero diff against main', () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
    const diff = execFileSync(
      'git',
      ['diff', '--name-only', 'main', '--', 'packages/runtime/src/modules', 'packages/runtime/src/harnesses'],
      { cwd: repoRoot, encoding: 'utf8' }
    ).trim();
    expect(diff).toBe('');
  });
});

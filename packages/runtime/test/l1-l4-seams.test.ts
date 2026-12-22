import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { RuntimeMountError, RuntimeNotFoundError } from '../src/contracts/index.js';
import { createOarDriver } from '../src/drivers/oar/index.js';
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

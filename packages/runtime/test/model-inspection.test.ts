import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  OarModelInspectionService,
  RuntimeModuleError,
  RuntimeStore,
  createRuntimeModule,
  runtimeMigrations,
  type OarRuntimeAdapter,
  type RuntimeAuthorizer,
  type RuntimeDatabase,
  type RuntimeSecretReader
} from '../src/index.js';

const SCOPE_ID = '22222222-2222-4222-8222-222222222222';
const CREDENTIAL_ID = '33333333-3333-4333-8333-333333333333';
const SECOND_CREDENTIAL_ID = '44444444-4444-4444-8444-444444444444';
const SYNTHETIC_SECRET = 'wb-synthetic-secret-never-leak-9f8e7d';

const roots: string[] = [];

function tempDir(prefix = 'workbench-oar-inspect-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function database(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

function createSecretReader(
  secretValue = SYNTHETIC_SECRET
): RuntimeSecretReader & { readonly calls: ReturnType<typeof vi.fn> } {
  const calls = vi.fn(async (_context, credentialId: string) => ({
    credentialId,
    version: 7,
    value: secretValue
  }));
  return { calls, read: calls as RuntimeSecretReader['read'] };
}

function createMockAdapter(
  overrides: Partial<OarRuntimeAdapter> = {}
): OarRuntimeAdapter {
  return {
    probeInstallation: vi.fn(async (_kind, executablePath) => ({
      kind: 'available' as const,
      via: 'executable' as const,
      command: executablePath,
      version: '2.3.2'
    })),
    sessionCapabilities: vi.fn(async () => ({ mcpTransports: ['stdio', 'http'] })),
    credentialsOf: vi.fn(async (kind) => {
      if (kind === 'claude') {
        return {
          scope: 'single_account' as const,
          management: 'native' as const,
          env: [{ name: 'ANTHROPIC_API_KEY', purpose: 'api_key' as const, secret: true, provider: 'anthropic' }]
        };
      }
      if (kind === 'codex') {
        return {
          scope: 'single_account' as const,
          management: 'native' as const,
          env: [{ name: 'OPENAI_API_KEY', purpose: 'api_key' as const, secret: true, provider: 'openai' }]
        };
      }
      if (kind === 'opencode') {
        return {
          scope: 'per_provider' as const,
          management: 'native' as const,
          env: [
            { name: 'OPENAI_API_KEY', purpose: 'api_key' as const, secret: true, provider: 'openai' },
            { name: 'ANTHROPIC_API_KEY', purpose: 'api_key' as const, secret: true, provider: 'anthropic' },
            { name: 'OPENCODE_API_KEY', purpose: 'api_key' as const, secret: true, provider: 'opencode-go' }
          ]
        };
      }
      if (kind === 'antigravity') {
        return {
          scope: 'single_account' as const,
          management: 'native' as const,
          env: [{ name: 'GEMINI_API_KEY', purpose: 'api_key' as const, secret: true, provider: 'google' }]
        };
      }
      return {
        scope: 'single_account' as const,
        management: 'external' as const,
        env: []
      };
    }),
    authStatus: vi.fn(async () => ({ kind: 'logged_in' as const, source: 'fixture' })),
    providers: vi.fn(async () => undefined),
    listModels: vi.fn(async () => ({
      kind: 'ok' as const,
      models: [
        {
          id: 'opencode-go/deepseek-v4.1-flash',
          displayName: 'DeepSeek V4.1 Flash',
          effortLevels: ['low', 'max'],
          default: true
        },
        {
          id: 'other-provider/other-model',
          displayName: 'Other Model',
          disabled: 'archived'
        }
      ]
    })),
    accountUsage: vi.fn(async () => undefined),
    ...overrides
  };
}

describe('OAR unified model inspection', () => {
  it('returns an observed multi-provider snapshot with zero credential reads and zero disk writes', async () => {
    const root = tempDir();
    const workspace = path.join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const dataRoot = path.join(root, 'runtime-data');
    const db = database();
    const reader = createSecretReader();
    const adapter = createMockAdapter();
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot,
      oarAdapter: adapter,
      secretReader: reader,
      authorizer: new LocalOwnerRuntimeAuthorizer()
    });
    try {
      const installation = await runtime.installations.register({
        executablePath: '/opt/opencode',
        kind: 'opencode'
      });

      const result = await runtime.models.inspect({
        runtimeId: installation.runtimeId,
        workspaceDirectory: workspace,
        scopeId: SCOPE_ID
      });

      expect(result).toMatchObject({
        contractVersion: 'workbench.v1',
        runtimeId: installation.runtimeId,
        status: 'observed',
        providers: [
          { providerId: 'opencode-go', canonicalProviderId: 'opencode-go', activation: 'enabled' },
          { providerId: 'other-provider', canonicalProviderId: 'other-provider', activation: 'disabled' }
        ],
        models: [
          {
            providerId: 'opencode-go',
            modelId: 'deepseek-v4.1-flash',
            name: 'DeepSeek V4.1 Flash',
            variants: ['low', 'max'],
            enabled: true,
            nativeStatus: 'active'
          },
          {
            providerId: 'other-provider',
            modelId: 'other-model',
            name: 'Other Model',
            variants: [],
            enabled: false,
            nativeStatus: 'disabled'
          }
        ]
      });
      expect(result.selection).toBeUndefined();
      expect(reader.calls).not.toHaveBeenCalled();
      expect(existsSync(dataRoot)).toBe(false);
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('authorizes model.inspect before credential-check secret read and injects secret only into ephemeral env overlay', async () => {
    const root = tempDir();
    const workspace = path.join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const db = database();
    const order: string[] = [];
    const observedCwds: string[] = [];
    const observedEnvs: Array<Readonly<Record<string, string | null | undefined>>> = [];
    const authorizer: RuntimeAuthorizer = {
      authorize(action, context) {
        order.push(`authorize:${action}:${context.credentialId ?? 'none'}`);
      }
    };
    const reader: RuntimeSecretReader = {
      async read(context, credentialId) {
        order.push(`secret:${context.purpose}:${credentialId}`);
        return {
          credentialId,
          version: 1,
          value: credentialId === CREDENTIAL_ID ? 'secret-alpha-111' : 'secret-beta-222'
        };
      }
    };
    const adapter = createMockAdapter({
        listModels: vi.fn(async (_kind, _inst, opts) => {
          order.push('listModels');
          observedCwds.push(opts?.cwd ?? '');
          observedEnvs.push({ ...(opts?.env ?? {}) });
          return {
            kind: 'ok' as const,
            models: [
              {
                id: 'claude-sonnet-5-5',
                displayName: 'Claude Sonnet 5.5',
                effortLevels: ['low', 'high', 'max']
              }
            ]
          };
        })
      });
      const runtime = createRuntimeModule({
        database: db as unknown as RuntimeDatabase,
        dataRoot: path.join(root, 'runtime-data'),
        oarAdapter: adapter,
        secretReader: reader,
        authorizer
      });
      try {
        const claude = await runtime.installations.register({
          executablePath: '/opt/claude',
          kind: 'claude'
        });

        const [first, second] = await Promise.all([
          runtime.models.inspect({
            runtimeId: claude.runtimeId,
            workspaceDirectory: workspace,
            scopeId: SCOPE_ID,
            providerId: 'anthropic',
            credentialId: CREDENTIAL_ID,
            modelId: 'claude-sonnet-5-5',
            variant: 'max'
          }),
          runtime.models.inspect({
            runtimeId: claude.runtimeId,
            workspaceDirectory: workspace,
            scopeId: SCOPE_ID,
            providerId: 'anthropic',
            credentialId: SECOND_CREDENTIAL_ID,
            modelId: 'claude-sonnet-5-5',
            variant: 'high'
          })
        ]);

        expect(order[0]).toBe(`authorize:model.inspect:${CREDENTIAL_ID}`);
        expect(order.indexOf(`authorize:model.inspect:${CREDENTIAL_ID}`)).toBeLessThan(
          order.indexOf(`secret:credential-check:${CREDENTIAL_ID}`)
        );
        expect(order.indexOf(`secret:credential-check:${CREDENTIAL_ID}`)).toBeLessThan(
          order.indexOf('listModels')
        );
        expect(observedCwds).toHaveLength(2);
        for (const cwd of observedCwds) {
          expect(cwd).not.toBe(workspace);
          expect(cwd).not.toContain(workspace);
          expect(existsSync(cwd)).toBe(false);
        }
        expect(observedEnvs.map((env) => env.ANTHROPIC_API_KEY).sort()).toEqual([
          'secret-alpha-111',
          'secret-beta-222'
        ]);
        expect(first.selection).toEqual({
          requestedModel: {
            providerId: 'anthropic',
            modelId: 'claude-sonnet-5-5',
            variant: 'max'
          },
          status: 'matched'
        });
        expect(second.selection?.status).toBe('matched');
        expect(JSON.stringify(first)).not.toContain('secret-alpha-111');
        expect(JSON.stringify(second)).not.toContain('secret-beta-222');
        expect(readdirSync(root)).toEqual(['workspace']);
      } finally {
        await runtime.close();
        db.close();
      }
  });

  it('OAR1-R1-01: isolates OpenCode credential-backed inspection from workspaceDirectory with OPENCODE_CONFIG_PROJECT_DISABLE and temp XDG dirs', async () => {
    const root = tempDir();
    const workspace = path.join(root, 'untrusted-workspace');
    mkdirSync(workspace, { recursive: true });
    const db = database();
    const reader = createSecretReader();
    let capturedCwd: string | undefined;
    let capturedEnv: Readonly<Record<string, string | null | undefined>> | undefined;
    let cwdExistedDuringCall = false;
    const adapter = createMockAdapter({
      listModels: vi.fn(async (_kind, _inst, opts) => {
        capturedCwd = opts?.cwd;
        capturedEnv = { ...(opts?.env ?? {}) };
        cwdExistedDuringCall = capturedCwd !== undefined && existsSync(capturedCwd);
        return {
          kind: 'ok' as const,
          models: [{ id: 'opencode-go/deepseek-v4.1-flash', displayName: 'DeepSeek' }]
        };
      })
    });
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime-data'),
      nativeDataDirectory: path.join(root, 'user-native-data'),
      oarAdapter: adapter,
      secretReader: reader,
      authorizer: new LocalOwnerRuntimeAuthorizer()
    });
    try {
      const opencode = await runtime.installations.register({
        executablePath: '/opt/opencode',
        kind: 'opencode'
      });

      const result = await runtime.models.inspect({
        runtimeId: opencode.runtimeId,
        workspaceDirectory: workspace,
        scopeId: SCOPE_ID,
        providerId: 'opencode-go',
        credentialId: CREDENTIAL_ID,
        modelId: 'deepseek-v4.1-flash'
      });

      expect(result.status).toBe('observed');
      expect(result.selection?.status).toBe('matched');
      expect(cwdExistedDuringCall).toBe(true);
      expect(capturedCwd).toBeDefined();
      expect(capturedCwd).not.toBe(workspace);
      expect(capturedCwd).not.toContain('untrusted-workspace');
      expect(capturedEnv?.OPENCODE_CONFIG_PROJECT_DISABLE).toBe('1');
      expect(capturedEnv?.OPENCODE_API_KEY).toBe(SYNTHETIC_SECRET);
      expect(capturedEnv?.XDG_CONFIG_HOME).toBeTruthy();
      expect(capturedEnv?.XDG_CACHE_HOME).toBeTruthy();
      expect(capturedEnv?.XDG_STATE_HOME).toBeTruthy();
      expect(capturedEnv?.XDG_DATA_HOME).toBeTruthy();
      expect(capturedEnv?.XDG_DATA_HOME).not.toBe(path.join(root, 'user-native-data'));
      // Temporary scratch root and all isolated XDG subdirectories are cleaned up in finally.
      expect(existsSync(capturedCwd!)).toBe(false);
      expect(existsSync(String(capturedEnv?.XDG_CONFIG_HOME))).toBe(false);
      expect(JSON.stringify(result)).not.toContain(SYNTHETIC_SECRET);
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('OAR1-R1-01 & OAR1-R1-04: refuses credential-backed inspection on unisolated runtimes or SDK-missing Pi before calling secretReader', async () => {
    const root = tempDir();
    const db = database();
    const reader = createSecretReader();
    const adapter = createMockAdapter({
      probeInstallation: vi.fn(async (kind, executablePath) => ({
        kind: 'available' as const,
        via: 'executable' as const,
        command: executablePath,
        version: '2.3.2',
        ...(kind === 'pi' ? { sdkDependencyMissing: true } : {})
      })),
      credentialsOf: vi.fn(async (kind) => {
        if (kind === 'bottega') {
          return {
            scope: 'per_provider' as const,
            management: 'external' as const,
            env: []
          };
        }
        return {
          scope: 'single_account' as const,
          management: 'native' as const,
          env: [{ name: 'OPENAI_API_KEY', purpose: 'api_key' as const, secret: true, provider: 'openai' }]
        };
      })
    });
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      oarAdapter: adapter,
      secretReader: reader,
      authorizer: new LocalOwnerRuntimeAuthorizer()
    });
    try {
      // Unisolated runtimes (e.g. codex, dsh, codebuddy, antigravity) fail closed BEFORE secretReader.read.
      for (const kind of ['codex', 'dsh', 'codebuddy', 'antigravity'] as const) {
        const installed = await runtime.installations.register({
          executablePath: `/opt/${kind}`,
          kind
        });
        await expect(
          runtime.models.inspect({
            runtimeId: installed.runtimeId,
            workspaceDirectory: root,
            scopeId: SCOPE_ID,
            providerId: 'openai',
            credentialId: CREDENTIAL_ID
          })
        ).rejects.toMatchObject({ reasonCode: 'credential_inspection_unsupported' });
      }

      // Isolated runtime (bottega) with no matching credential env fails with credential_env_unsupported BEFORE secretReader.read.
      const bottega = await runtime.installations.register({
        executablePath: '/opt/bottega',
        kind: 'bottega'
      });
      await expect(
        runtime.models.inspect({
          runtimeId: bottega.runtimeId,
          workspaceDirectory: root,
          scopeId: SCOPE_ID,
          providerId: 'unknown-provider',
          credentialId: CREDENTIAL_ID
        })
      ).rejects.toMatchObject({ reasonCode: 'credential_env_unsupported' });

      // Pi installed without optional SDK fails with pi_sdk_dependency_missing BEFORE secretReader.read.
      const piMissingSdk = await runtime.installations.register({
        executablePath: '/opt/pi',
        kind: 'pi'
      });
      await expect(
        runtime.models.inspect({
          runtimeId: piMissingSdk.runtimeId,
          workspaceDirectory: root,
          scopeId: SCOPE_ID,
          providerId: 'openai',
          credentialId: CREDENTIAL_ID
        })
      ).rejects.toMatchObject({ reasonCode: 'pi_sdk_dependency_missing' });

      expect(reader.calls).not.toHaveBeenCalled();
      expect(adapter.listModels).not.toHaveBeenCalled();
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('validates request dependencies and fails closed on denied or omitted authorizer', async () => {
    const root = tempDir();
    const db = database();
    const reader = createSecretReader();
    const adapter = createMockAdapter();
    const deny: RuntimeAuthorizer = {
      authorize() {
        throw new RuntimeModuleError('runtime_unavailable', 'denied', 'model_inspection_denied');
      }
    };
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      oarAdapter: adapter,
      secretReader: reader,
      authorizer: deny
    });
    try {
      const installation = await runtime.installations.register({
        executablePath: '/opt/opencode',
        kind: 'opencode'
      });

      await expect(
        runtime.models.inspect({
          runtimeId: installation.runtimeId,
          workspaceDirectory: root,
          scopeId: SCOPE_ID,
          credentialId: CREDENTIAL_ID
        })
      ).rejects.toMatchObject({ reasonCode: 'invalid_request' });

      await expect(
        runtime.models.inspect({
          runtimeId: installation.runtimeId,
          workspaceDirectory: root,
          scopeId: SCOPE_ID,
          modelId: 'deepseek-v4.1-flash'
        })
      ).rejects.toMatchObject({ reasonCode: 'invalid_request' });

      await expect(
        runtime.models.inspect({
          runtimeId: installation.runtimeId,
          workspaceDirectory: root,
          scopeId: SCOPE_ID,
          variant: 'max'
        })
      ).rejects.toMatchObject({ reasonCode: 'invalid_request' });

      await expect(
        runtime.models.inspect({
          runtimeId: installation.runtimeId,
          workspaceDirectory: root,
          scopeId: SCOPE_ID,
          providerId: 'owned-generated-alias'
        })
      ).rejects.toMatchObject({ reasonCode: 'invalid_request' });

      await expect(
        runtime.models.inspect({
          runtimeId: installation.runtimeId,
          workspaceDirectory: root,
          scopeId: SCOPE_ID,
          providerId: 'opencode-go',
          credentialId: CREDENTIAL_ID
        })
      ).rejects.toMatchObject({ reasonCode: 'model_inspection_denied' });

      const directNoAuth = new OarModelInspectionService({
        store: new RuntimeStore(db as unknown as RuntimeDatabase),
        oarAdapter: adapter,
        secretReader: reader
      });
      await expect(
        directNoAuth.inspect({
          runtimeId: installation.runtimeId,
          workspaceDirectory: root,
          scopeId: SCOPE_ID,
          providerId: 'opencode-go',
          credentialId: CREDENTIAL_ID
        })
      ).rejects.toMatchObject({ reasonCode: 'runtime_preparation_denied' });

      expect(reader.calls).not.toHaveBeenCalled();
      expect(adapter.listModels).not.toHaveBeenCalled();
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('evaluates matched, mismatch, unverified, unauthenticated, and unsupported model selection states', async () => {
    const root = tempDir();
    const db = database();
    const adapter = createMockAdapter({
      listModels: vi.fn(async () => ({
        kind: 'ok' as const,
        models: [
          {
            id: 'opencode-go/deepseek-v4.1-flash',
            displayName: 'DeepSeek',
            effortLevels: ['max']
          },
          {
            id: 'opencode-go/no-variants',
            displayName: 'No Variants'
          },
          {
            id: 'opencode-go/disabled-model',
            displayName: 'Disabled',
            disabled: 'disabled'
          }
        ]
      }))
    });
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      oarAdapter: adapter,
      authorizer: new LocalOwnerRuntimeAuthorizer()
    });
    try {
      const installation = await runtime.installations.register({
        executablePath: '/opt/opencode',
        kind: 'opencode'
      });

      const variantMismatch = await runtime.models.inspect({
        runtimeId: installation.runtimeId,
        workspaceDirectory: root,
        scopeId: SCOPE_ID,
        providerId: 'opencode-go',
        modelId: 'deepseek-v4.1-flash',
        variant: 'high'
      });
      expect(variantMismatch.selection).toMatchObject({
        status: 'mismatch',
        reasonCode: 'variant_not_observed'
      });

      const variantUnverified = await runtime.models.inspect({
        runtimeId: installation.runtimeId,
        workspaceDirectory: root,
        scopeId: SCOPE_ID,
        providerId: 'opencode-go',
        modelId: 'no-variants',
        variant: 'high'
      });
      expect(variantUnverified.selection).toMatchObject({
        status: 'unverified',
        reasonCode: 'variant_unverified'
      });

      const disabled = await runtime.models.inspect({
        runtimeId: installation.runtimeId,
        workspaceDirectory: root,
        scopeId: SCOPE_ID,
        providerId: 'opencode-go',
        modelId: 'disabled-model'
      });
      expect(disabled.selection).toMatchObject({
        status: 'mismatch',
        reasonCode: 'model_disabled'
      });

      const missingModel = await runtime.models.inspect({
        runtimeId: installation.runtimeId,
        workspaceDirectory: root,
        scopeId: SCOPE_ID,
        providerId: 'opencode-go',
        modelId: 'nonexistent'
      });
      expect(missingModel.selection).toMatchObject({
        status: 'mismatch',
        reasonCode: 'model_not_observed'
      });
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('maps unauthenticated, unsupported, and thrown OAR listModels results without leaking secrets', async () => {
    const root = tempDir();
    const db = database();
    let mode: 'unauthenticated' | 'unsupported' | 'throw' = 'unauthenticated';
    const adapter = createMockAdapter({
      listModels: vi.fn(async () => {
        if (mode === 'unauthenticated') return { kind: 'unauthenticated' as const, detail: 'missing login' };
        if (mode === 'unsupported') return { kind: 'unsupported' as const, reason: 'not supported' };
        throw new Error(`raw failure mentioning ${SYNTHETIC_SECRET}`);
      })
    });
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      oarAdapter: adapter,
      secretReader: createSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer()
    });
    try {
      const antigravity = await runtime.installations.register({
        executablePath: '/opt/agy',
        kind: 'antigravity'
      });
      const claude = await runtime.installations.register({
        executablePath: '/opt/claude',
        kind: 'claude'
      });

      const unauth = await runtime.models.inspect({
        runtimeId: antigravity.runtimeId,
        workspaceDirectory: root,
        scopeId: SCOPE_ID,
        providerId: 'google',
        modelId: 'gemini-4-neon'
      });
      expect(unauth).toMatchObject({
        status: 'unconfirmed',
        providers: [],
        models: [],
        selection: { status: 'unverified', reasonCode: 'native_unauthenticated' }
      });

      mode = 'unsupported';
      const unsup = await runtime.models.inspect({
        runtimeId: antigravity.runtimeId,
        workspaceDirectory: root,
        scopeId: SCOPE_ID,
        providerId: 'google',
        modelId: 'gemini-4-neon'
      });
      expect(unsup).toMatchObject({
        status: 'unsupported',
        selection: { status: 'unverified', reasonCode: 'model_inspection_unsupported' }
      });

      mode = 'throw';
      const failed = await runtime.models.inspect({
        runtimeId: claude.runtimeId,
        workspaceDirectory: root,
        scopeId: SCOPE_ID,
        providerId: 'anthropic',
        credentialId: CREDENTIAL_ID,
        modelId: 'claude-sonnet-5-5'
      });
      expect(failed).toMatchObject({
        status: 'unconfirmed',
        selection: { status: 'unverified', reasonCode: 'metadata_unconfirmed' }
      });
      expect(JSON.stringify(failed)).not.toContain(SYNTHETIC_SECRET);
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('refuses OPENCODE_DB overrides before secret reads and drains in-flight inspections on module.close()', async () => {
    const root = tempDir();
    const db = database();
    const reader = createSecretReader();
    let releaseList!: () => void;
    let started = false;
    const gate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    const adapter = createMockAdapter({
      listModels: vi.fn(async () => {
        started = true;
        await gate;
        return { kind: 'ok' as const, models: [] };
      })
    });
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      oarAdapter: adapter,
      secretReader: reader,
      authorizer: new LocalOwnerRuntimeAuthorizer()
    });
    const originalDb = process.env.OPENCODE_DB;
    try {
      const opencode = await runtime.installations.register({
        executablePath: '/opt/opencode',
        kind: 'opencode'
      });

      process.env.OPENCODE_DB = '/tmp/forbidden.db';
      await expect(
        runtime.models.inspect({
          runtimeId: opencode.runtimeId,
          workspaceDirectory: root,
          scopeId: SCOPE_ID,
          providerId: 'opencode-go',
          credentialId: CREDENTIAL_ID
        })
      ).rejects.toMatchObject({ reasonCode: 'native_db_override_unsupported' });
      expect(reader.calls).not.toHaveBeenCalled();

      delete process.env.OPENCODE_DB;
      const inFlight = runtime.models.inspect({
        runtimeId: opencode.runtimeId,
        workspaceDirectory: root,
        scopeId: SCOPE_ID
      });
      while (!started) await new Promise((resolve) => setTimeout(resolve, 5));

      let closed = false;
      const closing = runtime.close().then(() => {
        closed = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(closed).toBe(false);

      await expect(
        runtime.models.inspect({
          runtimeId: opencode.runtimeId,
          workspaceDirectory: root,
          scopeId: SCOPE_ID
        })
      ).rejects.toMatchObject({ reasonCode: 'runtime_module_closed' });

      releaseList();
      await expect(inFlight).resolves.toMatchObject({ status: 'observed' });
      await closing;
      expect(closed).toBe(true);
    } finally {
      if (originalDb === undefined) delete process.env.OPENCODE_DB;
      else process.env.OPENCODE_DB = originalDb;
      db.close();
    }
  });
});

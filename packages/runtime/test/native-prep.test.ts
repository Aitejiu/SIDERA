import { randomUUID } from 'node:crypto';
import { realpathSync, rmSync } from 'node:fs';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  OpenCodeProcessManager,
  RuntimeStore,
  createRuntimeModule,
  runtimeMigrations,
  type RuntimeAuthorizeContext,
  type RuntimeAuthorizer,
  type RuntimeDatabase,
  type RuntimeModuleError,
  type RuntimeSecretReader,
  type RuntimeSessionRow
} from '../src/index.js';
import { RuntimeNativeService } from '../src/native-service.js';
import {
  CREDENTIAL_ID,
  FakeSpawner,
  SCOPE_ID,
  SECRET,
  SECRET_ENV_NAME,
  createFakeNativeServer,
  findConfigEntries,
  temporaryDirectory,
  workspace,
  type FakeNativeHooks
} from './native-fixtures.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function database(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

function deferred<T>(): { readonly promise: Promise<T>; resolve(value: T): void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

function settings() {
  return {
    roleRevision: 1,
    scopeId: SCOPE_ID,
    model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
    instructions: ['Do the named test work.'],
    skills: [],
    mcp: [],
    credentialIds: [CREDENTIAL_ID]
  };
}

function secretReader(): RuntimeSecretReader {
  return {
    async read(_context, credentialId) {
      return { credentialId, version: 7, value: SECRET };
    }
  };
}

interface Harness {
  readonly root: string;
  readonly db: Database.Database;
  readonly spawner: FakeSpawner;
  readonly server: ReturnType<typeof createFakeNativeServer>;
  readonly runtime: ReturnType<typeof createRuntimeModule>;
}

async function registered(run: Harness): Promise<string> {
  const installation = await run.runtime.installations.register({
    executablePath: '/tmp/opencode-w04a-r01'
  });
  return installation.runtimeId;
}

describe('W04A native preparation', () => {
  it('registers an installation, prepares scopes and owns a named empty Session', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harnessWithRoot(root, new FakeSpawner());
    const runtimeId = await registered(run);
    const secondInstallation = await run.runtime.installations.register({
      executablePath: '/tmp/opencode-w04a-r01-second'
    });

    const [first, second] = await Promise.all([
      run.runtime.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: run.root,
        settings: settings()
      }),
      run.runtime.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: run.root,
        settings: settings()
      })
    ]);
    expect(run.spawner.count).toBe(1);
    expect(first.snapshotHash).toBe(second.snapshotHash);
    expect(first.agentId).toContain('owned-');
    expect(first.model.variant).toBe('max');
    expect('port' in first).toBe(false);
    expect('configPath' in first).toBe(false);
    expect('dataDirectory' in first).toBe(false);

    const otherInstallation = await run.runtime.nativeSessions.prepare({
      runtimeId: secondInstallation.runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: run.root,
      settings: settings()
    });
    expect(run.spawner.count).toBe(2);
    expect(otherInstallation.runtimeId).toBe(secondInstallation.runtimeId);
    expect(otherInstallation.snapshotHash).not.toBe(first.snapshotHash);
    expect(run.spawner.commands).toEqual(['/tmp/opencode-w04a-r01', '/tmp/opencode-w04a-r01-second']);

    const configs = findConfigEntries(run.root);
    expect(configs).toHaveLength(2);
    expect(configs.every((entry) => entry.config.providers)).toBe(true);
    expect(JSON.stringify(configs)).not.toContain(SECRET);
    expect(run.spawner.envs[0]?.[SECRET_ENV_NAME]).toBe(SECRET);
    expect(run.spawner.envs[0]?.UNRELATED_W04A_SECRET).toBeUndefined();

    const session = await run.runtime.nativeSessions.createSession({
      preparationId: first.preparationId,
      title: 'workbench-w04a-session'
    });
    expect(session.status).toBe('ready');
    const secondSession = await run.runtime.nativeSessions.createSession({
      preparationId: otherInstallation.preparationId,
      title: 'workbench-w04a-session-2'
    });
    expect(secondSession.nativeSessionId).not.toBe(session.nativeSessionId);
    expect(await run.runtime.nativeSessions.getSession(secondSession.nativeSessionId)).toMatchObject({
      nativeSessionId: secondSession.nativeSessionId,
      status: 'ready'
    });
    expect(session.nativeSessionId.startsWith('ses_')).toBe(true);
    expect(session.model.modelId).toBe('deepseek-v4.1-flash');

    const movedDirectory = workspace(run.root, 'moved');
    const moved = await run.runtime.nativeSessions.moveSession(
      session.nativeSessionId,
      movedDirectory
    );
    expect(moved.directory).toBe(realpathSync(movedDirectory));
    expect(await run.runtime.nativeSessions.getSession(session.nativeSessionId)).toMatchObject({
      directory: realpathSync(movedDirectory)
    });
    await expect(run.runtime.nativeSessions.getSession('ses_external')).rejects.toMatchObject({
      reasonCode: 'session_not_found'
    });

    const stored = run.db
      .prepare('SELECT * FROM runtime_sessions WHERE native_session_id = ?')
      .get(session.nativeSessionId) as RuntimeSessionRow;
    expect(stored.state).toBe('ready');
    const tables = run.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as { name: string }[];
    for (const table of tables) {
      expect(JSON.stringify(run.db.prepare(`SELECT * FROM "${table.name}"`).all())).not.toContain(
        SECRET
      );
    }

    await run.runtime.close();
    expect(run.spawner.children.every((child) => child.killed)).toBe(true);
    expect(run.spawner.children.every((child) => child.exited)).toBe(true);
    const states = run.db
      .prepare('SELECT state FROM runtime_processes')
      .all() as { state: string }[];
    expect(states.every((row) => row.state === 'closed')).toBe(true);
    run.db.close();
  });

  it('does not kill a shared process when a second acquisition fails metadata', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const otherWorkspace = realpathSync(workspace(root, 'other-workspace'));
    const spawner = new FakeSpawner();
    const run = harnessWithRoot(root, spawner, {
      metadataTimeoutMs: 40,
      metadataPollIntervalMs: 10,
      hooks: {
        models: (models, context) => (context.directory === otherWorkspace ? [] : models)
      }
    });
    const runtimeId = await registered(run);

    const first = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    const session = await run.runtime.nativeSessions.createSession({
      preparationId: first.preparationId,
      title: 'workbench-shared-owner'
    });

    await expect(
      run.runtime.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: otherWorkspace,
        settings: settings()
      })
    ).rejects.toMatchObject({ reasonCode: 'preparation_model_missing' });

    expect(spawner.count).toBe(1);
    expect(spawner.children[0]?.exited).toBe(false);
    await expect(run.runtime.nativeSessions.getSession(session.nativeSessionId)).resolves.toMatchObject({
      nativeSessionId: session.nativeSessionId
    });
    const preparations = run.db
      .prepare('SELECT preparation_id FROM runtime_preparations')
      .all();
    expect(preparations).toHaveLength(1);
    await run.runtime.close();
    run.db.close();
  });

  it('recovers a create whose POST response was lost by reading the original id', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    let server: ReturnType<typeof createFakeNativeServer>;
    server = createFakeNativeServer(root, spawner, {
      beforeSessionCreate: (body) => {
        server.sessions.set(body.id, {
          id: body.id,
          projectID: 'project',
          title: body.title,
          location: body.location,
          model: body.model,
          agent: body.agent,
          metadata: body.metadata,
          time: { created: 1, updated: 1 }
        });
        return Response.json({ _tag: 'Unknown', message: 'response lost' }, { status: 503 });
      }
    });
    const run = harnessWithRoot(root, spawner, { server });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });

    const session = await run.runtime.nativeSessions.createSession({
      preparationId: preparation.preparationId,
      title: 'workbench-lost-response'
    });
    expect(server.posts).toBe(1);
    expect(session.status).toBe('ready');
    expect(server.sessions.has(session.nativeSessionId)).toBe(true);
    await run.runtime.close();
    run.db.close();
  });

  it('keeps an unverified original id and reconciles it later without another create', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    let denyGets = true;
    const run = harnessWithRoot(root, spawner, {
      hooks: {
        beforeSessionGet: () =>
          denyGets
            ? Response.json({ _tag: 'NotFound', message: 'not yet visible' }, { status: 404 })
            : undefined
      }
    });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });

    let failure: RuntimeModuleError | undefined;
    try {
      await run.runtime.nativeSessions.createSession({
        preparationId: preparation.preparationId,
        title: 'workbench-unverified'
      });
    } catch (error) {
      failure = error as RuntimeModuleError;
    }
    expect(failure).toMatchObject({
      reasonCode: 'session_readback_unconfirmed',
      message: expect.stringContaining('ses_'),
      nativeSessionRef: { runtimeId, sessionId: expect.stringMatching(/^ses_/) }
    });
    expect(run.server.posts).toBe(1);
    const row = run.db
      .prepare('SELECT * FROM runtime_sessions')
      .get() as RuntimeSessionRow;
    expect(row.state).toBe('unverified');

    denyGets = false;
    const nativeSessionId = failure!.nativeSessionRef!.sessionId;
    const reconciled = await run.runtime.nativeSessions.reconcileSession(failure!.nativeSessionRef!);
    expect(reconciled).toMatchObject({ nativeSessionId, status: 'ready' });
    expect(run.server.posts).toBe(1);
    const after = run.db
      .prepare('SELECT state FROM runtime_sessions WHERE native_session_id = ?')
      .get(nativeSessionId) as { state: string };
    expect(after.state).toBe('ready');
    await run.runtime.close();
    run.db.close();
  });

  it('does not update the recorded directory when a move returns a different identity', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    let gets = 0;
    const run = harnessWithRoot(root, spawner, {
      moveConfirmTimeoutMs: 200,
      moveConfirmIntervalMs: 10,
      hooks: {
        beforeSessionGet: (session) => {
          gets += 1;
          if (gets === 3 && session) {
            return Response.json({
              data: { ...session, metadata: { ...session.metadata, owner: 'other-owner' } }
            });
          }
          return undefined;
        }
      }
    });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    const session = await run.runtime.nativeSessions.createSession({
      preparationId: preparation.preparationId,
      title: 'workbench-move-identity'
    });
    const target = workspace(root, 'move-target');

    await expect(
      run.runtime.nativeSessions.moveSession(session.nativeSessionId, target)
    ).rejects.toMatchObject({ reasonCode: 'session_move_identity_mismatch' });
    const row = run.db
      .prepare('SELECT directory FROM runtime_sessions WHERE native_session_id = ?')
      .get(session.nativeSessionId) as { directory: string };
    expect(row.directory).toBe(realpathSync(root));
    await run.runtime.close();
    run.db.close();
  });

  it('waits for a named model on a cold location instead of accepting an empty catalog', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    let modelCalls = 0;
    const run = harnessWithRoot(root, spawner, {
      metadataTimeoutMs: 300,
      metadataPollIntervalMs: 10,
      hooks: {
        models: (models, context) => {
          modelCalls += 1;
          return modelCalls < 3 && context.directory === realpathSync(root) ? [] : models;
        }
      }
    });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    expect(preparation.status).toBe('ready');
    expect(modelCalls).toBeGreaterThanOrEqual(3);
    await run.runtime.close();
    run.db.close();
  });

  it('polls past transient OpenCode default-model mismatch and inactive model until metadata settles (W14A-F01)', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    let modelPolls = 0;
    let defaultPolls = 0;
    const run = harnessWithRoot(root, spawner, {
      metadataTimeoutMs: 300,
      metadataPollIntervalMs: 5,
      hooks: {
        models: (models) => {
          modelPolls += 1;
          if (modelPolls === 1) {
            return models.map((item) => ({ ...item, enabled: false }));
          }
          return models;
        },
        defaultModel: (model) => {
          defaultPolls += 1;
          if (defaultPolls === 1) {
            return {
              providerID: 'opencode-go',
              id: 'hungerg-free',
              status: 'active',
              enabled: true,
              variants: []
            };
          }
          return model;
        }
      }
    });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    expect(preparation.status).toBe('ready');
    expect(modelPolls).toBeGreaterThanOrEqual(2);
    expect(defaultPolls).toBeGreaterThanOrEqual(2);
    await run.runtime.close();
    run.db.close();
  });

  it.each([
    {
      name: 'another default model',
      hooks: {
        defaultModel: () => ({
          providerID: 'other-provider',
          id: 'other-model',
          status: 'active',
          enabled: true,
          variants: []
        })
      },
      reasonCode: 'preparation_default_model_mismatch'
    },
    {
      name: 'an auxiliary agent explicitly routed elsewhere',
      hooks: {
        agents: (agents) =>
          agents.map((agent) =>
            agent.id === 'title'
              ? {
                  ...agent,
                  mode: 'subagent',
                  hidden: true,
                  system: 'helper instructions',
                  model: { providerID: 'other-provider', id: 'other-model', variant: 'max' }
                }
              : agent
          )
      },
      reasonCode: 'preparation_agent_model_mismatch'
    },
    {
      name: 'an integration that still needs authentication',
      hooks: {
        integration: (integration) => ({
          ...integration,
          connections: [
            { type: 'env', name: SECRET_ENV_NAME, status: { status: 'needs_auth', message: 'x' } }
          ]
        })
      },
      reasonCode: 'preparation_integration_needs_auth'
    },
    {
      name: 'a provider canonical mismatch',
      hooks: {
        configs: (entries) =>
          entries.map((entry) => ({
            ...entry,
            info: {
              ...entry.info,
              providers: {
                ...entry.info.providers,
                ...Object.fromEntries(
                  Object.entries(entry.info.providers).map(([alias, provider]) => [
                    alias,
                    { ...(provider as Record<string, unknown>), canonical: 'another-provider' }
                  ])
                )
              }
            }
          }))
      },
      reasonCode: 'preparation_config_provider_mismatch'
    },
    {
      name: 'role instructions that did not reach the agent',
      hooks: {
        agents: (agents) => agents.map((agent) => ({ ...agent, system: 'stale instructions' }))
      },
      reasonCode: 'preparation_agent_system_mismatch'
    }
  ])('rejects $name', async ({ hooks, reasonCode }) => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    const run = harnessWithRoot(root, spawner, {
      hooks,
      metadataTimeoutMs: 40,
      metadataPollIntervalMs: 5
    });
    const runtimeId = await registered(run);
    await expect(
      run.runtime.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      })
    ).rejects.toMatchObject({ reasonCode });
    expect(spawner.children[0]?.killed).toBe(true);
    expect(spawner.children[0]?.exited).toBe(true);
    await run.runtime.close();
    run.db.close();
  });

  it('does not expose a native error body containing the fake secret', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    const run = harnessWithRoot(root, spawner, {
      hooks: {
        beforeSessionCreate: () =>
          Response.json({ _tag: 'Failure', message: `leaked ${SECRET}` }, { status: 500 })
      }
    });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    let message = '';
    try {
      await run.runtime.nativeSessions.createSession({
        preparationId: preparation.preparationId,
        title: 'workbench-redaction'
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('ses_');
    expect(message).not.toContain(SECRET);
    await run.runtime.close();
    run.db.close();
  });

  it('uses the highest-priority effective configuration and ignores lower old values', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    const run = harnessWithRoot(root, spawner, {
      hooks: {
        configs: (entries, { config }) => {
          const alias = String(Object.keys(config.providers ?? {})[0] ?? '');
          const agentId = String(Object.keys(config.agents ?? {})[0] ?? '');
          const low = {
            type: 'document',
            path: '/lower-priority/opencode.json',
            info: {
              model: { providerID: 'old-provider', model: 'old-model', variant: 'low' },
              default_agent: 'old-agent',
              providers: {
                [alias]: { canonical: 'old-provider', env: ['OLD_KEY'], models: { 'old-model': {} } }
              },
              agents: {
                [agentId]: { mode: 'subagent', system: 'old instructions', disabled: true }
              }
            }
          };
          return [low, ...entries];
        }
      }
    });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    expect(preparation.status).toBe('ready');
    await run.runtime.close();
    run.db.close();
  });

  it('rejects a higher-priority configuration that overrides the owned route', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    const run = harnessWithRoot(root, spawner, {
      hooks: {
        configs: (entries) => [
          ...entries,
          {
            type: 'document',
            path: '/higher-priority/opencode.json',
            info: { model: { providerID: 'other-provider', model: 'other-model' } }
          }
        ]
      }
    });
    const runtimeId = await registered(run);
    await expect(
      run.runtime.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      })
    ).rejects.toMatchObject({ reasonCode: 'preparation_config_model_mismatch' });
    await run.runtime.close();
    run.db.close();
  });

  it('rejects another enabled model at the target location', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    const run = harnessWithRoot(root, spawner, {
      hooks: {
        models: (models) => [
          ...models,
          {
            providerID: 'other-provider',
            id: 'other-model',
            status: 'active',
            enabled: true,
            variants: []
          }
        ]
      }
    });
    const runtimeId = await registered(run);
    await expect(
      run.runtime.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      })
    ).rejects.toMatchObject({ reasonCode: 'preparation_unexpected_model' });
    await run.runtime.close();
    run.db.close();
  });

  it('accepts a hidden subagent helper whose explicit route matches', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    const run = harnessWithRoot(root, spawner, {
      hooks: {
        agents: (agents, { config }) => {
          const alias = String(Object.keys(config.providers ?? {})[0] ?? '');
          const modelId = String(config.model?.model ?? '');
          const variant = config.model?.variant as string | undefined;
          return agents.map((agent) =>
            agent.id === 'title'
              ? {
                  ...agent,
                  mode: 'subagent',
                  hidden: true,
                  system: 'helper instructions',
                  model: {
                    providerID: alias,
                    id: modelId,
                    ...(variant === undefined ? {} : { variant })
                  }
                }
              : agent
          );
        }
      }
    });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    expect(preparation.status).toBe('ready');
    await run.runtime.close();
    run.db.close();
  });

  it('recovers a move whose accepted response was lost by reading the original id', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    let server: ReturnType<typeof createFakeNativeServer>;
    server = createFakeNativeServer(root, spawner, {
      beforeSessionMove: (session, body) => {
        if (session) server.sessions.set(session.id, { ...session, location: { directory: body.directory } });
        return Response.json({ _tag: 'Unknown', message: 'response lost' }, { status: 503 });
      }
    });
    const run = harnessWithRoot(root, spawner, { server });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    const session = await run.runtime.nativeSessions.createSession({
      preparationId: preparation.preparationId,
      title: 'workbench-move-lost'
    });
    const target = workspace(root, 'move-lost-target');
    const moved = await run.runtime.nativeSessions.moveSession(session.nativeSessionId, target);
    expect(moved.directory).toBe(realpathSync(target));
    await run.runtime.close();
    run.db.close();
  });

  it('returns a structured original ref when create POST and immediate GET responses are lost', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    let denyGets = true;
    let server: ReturnType<typeof createFakeNativeServer>;
    server = createFakeNativeServer(root, spawner, {
      beforeSessionCreate: (body) => {
        server.sessions.set(body.id, {
          id: body.id,
          projectID: 'project',
          title: body.title,
          location: body.location,
          model: body.model,
          agent: body.agent,
          metadata: body.metadata,
          time: { created: 1, updated: 1 }
        });
        return Response.json({ _tag: 'Unknown', message: 'response lost' }, { status: 503 });
      },
      beforeSessionGet: () =>
        denyGets ? Response.json({ _tag: 'Unknown', message: 'lost' }, { status: 503 }) : undefined
    });
    const run = harnessWithRoot(root, spawner, { server });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });

    let failure: RuntimeModuleError | undefined;
    try {
      await run.runtime.nativeSessions.createSession({
        preparationId: preparation.preparationId,
        title: 'workbench-create-lost'
      });
    } catch (error) {
      failure = error as RuntimeModuleError;
    }
    expect(failure).toMatchObject({
      reasonCode: 'session_create_unconfirmed',
      nativeSessionRef: { runtimeId, sessionId: expect.stringMatching(/^ses_/) }
    });
    expect(server.posts).toBe(1);

    denyGets = false;
    const reconciled = await run.runtime.nativeSessions.getSession(failure!.nativeSessionRef!);
    expect(reconciled).toMatchObject({
      nativeSessionId: failure!.nativeSessionRef!.sessionId,
      status: 'ready'
    });
    expect(server.posts).toBe(1);
    await run.runtime.close();
    run.db.close();
  });

  it('keeps the same structured ref when Native did not create the Session', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner, {
      beforeSessionCreate: () =>
        Response.json({ _tag: 'Unknown', message: 'not created' }, { status: 503 }),
      beforeSessionGet: () => Response.json({ _tag: 'NotFound' }, { status: 404 })
    });
    const run = harnessWithRoot(root, spawner, { server });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });

    let failure: RuntimeModuleError | undefined;
    try {
      await run.runtime.nativeSessions.createSession({
        preparationId: preparation.preparationId,
        title: 'workbench-create-absent'
      });
    } catch (error) {
      failure = error as RuntimeModuleError;
    }
    expect(failure).toMatchObject({
      reasonCode: 'session_create_unconfirmed',
      nativeSessionRef: { runtimeId, sessionId: expect.stringMatching(/^ses_/) }
    });
    await expect(
      run.runtime.nativeSessions.getSession(failure!.nativeSessionRef!)
    ).rejects.toMatchObject({ reasonCode: 'session_reconcile_not_found' });
    expect(server.posts).toBe(1);
    const row = run.db
      .prepare('SELECT native_session_id, state FROM runtime_sessions')
      .get() as { native_session_id: string; state: string };
    expect(row).toEqual({
      native_session_id: failure!.nativeSessionRef!.sessionId,
      state: 'unverified'
    });
    await run.runtime.close();
    run.db.close();
  });

  it('persists an unconfirmed move and retries by reading the original id only', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    let applyMove = false;
    let corruptNextGet = false;
    const authorizeContexts: ({ action: string } & RuntimeAuthorizeContext)[] = [];
    const authorizer: RuntimeAuthorizer = {
      authorize(action, context) {
        authorizeContexts.push({ action, ...context });
      }
    };
    let server: ReturnType<typeof createFakeNativeServer>;
    server = createFakeNativeServer(root, spawner, {
      beforeSessionMove: (session, body) => {
        if (applyMove && session) {
          server.sessions.set(session.id, { ...session, location: { directory: body.directory } });
        }
        return new Response(null, { status: 204 });
      },
      beforeSessionGet: (session) =>
        corruptNextGet && session
          ? Response.json({
              data: { ...session, metadata: { ...session.metadata, owner: 'other-owner' } }
            })
          : undefined
    });
    const run = harnessWithRoot(root, spawner, {
      server,
      authorizer,
      moveConfirmTimeoutMs: 40,
      moveConfirmIntervalMs: 10
    });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    const session = await run.runtime.nativeSessions.createSession({
      preparationId: preparation.preparationId,
      title: 'workbench-pending-move'
    });
    const target = realpathSync(workspace(root, 'pending-target'));
    const otherTarget = realpathSync(workspace(root, 'pending-other'));
    const source = realpathSync(root);

    let firstFailure: RuntimeModuleError | undefined;
    try {
      await run.runtime.nativeSessions.moveSession(session.nativeSessionId, target);
    } catch (error) {
      firstFailure = error as RuntimeModuleError;
    }
    expect(firstFailure).toMatchObject({
      reasonCode: 'session_move_unconfirmed',
      nativeSessionRef: { runtimeId, sessionId: session.nativeSessionId }
    });
    expect(server.moves).toBe(1);

    await expect(
      run.runtime.nativeSessions.moveSession(session.nativeSessionId, target)
    ).rejects.toMatchObject({ reasonCode: 'session_move_unconfirmed' });
    expect(server.moves).toBe(1);
    await expect(
      run.runtime.nativeSessions.moveSession(session.nativeSessionId, otherTarget)
    ).rejects.toMatchObject({ reasonCode: 'session_move_pending_conflict' });
    expect(server.moves).toBe(1);

    const store = new RuntimeStore(run.db as unknown as RuntimeDatabase);
    expect(store.getPendingMove(session.nativeSessionId)).toMatchObject({
      targetDirectory: target,
      state: 'pending'
    });

    corruptNextGet = true;
    await expect(
      run.runtime.nativeSessions.getSession({
        runtimeId,
        sessionId: session.nativeSessionId
      })
    ).rejects.toMatchObject({ reasonCode: 'session_identity_mismatch' });
    expect(store.getPendingMove(session.nativeSessionId)?.state).toBe('pending');
    const unchanged = run.db
      .prepare('SELECT directory FROM runtime_sessions WHERE native_session_id = ?')
      .get(session.nativeSessionId) as { directory: string };
    expect(unchanged.directory).toBe(source);

    corruptNextGet = false;
    const native = server.sessions.get(session.nativeSessionId)!;
    server.sessions.set(session.nativeSessionId, { ...native, location: { directory: target } });
    const confirmed = await run.runtime.nativeSessions.reconcileSession({
      runtimeId,
      sessionId: session.nativeSessionId
    });
    expect(confirmed).toMatchObject({
      nativeSessionId: session.nativeSessionId,
      directory: target,
      status: 'ready'
    });
    expect(store.getPendingMove(session.nativeSessionId)).toBeUndefined();
    expect(server.moves).toBe(1);

    const moveContext = authorizeContexts.find(
      (context) =>
        context.action === 'session.move' &&
        context.workspaceDirectory === target &&
        context.targetDirectory === target
    );
    expect(moveContext).toMatchObject({
      nativeSessionId: session.nativeSessionId,
      workspaceDirectory: target,
      targetDirectory: target
    });
    const reconcileContext = authorizeContexts.find(
      (context) =>
        context.action === 'session.get' &&
        context.workspaceDirectory === source &&
        context.targetDirectory === target
    );
    expect(reconcileContext).toMatchObject({
      nativeSessionId: session.nativeSessionId,
      workspaceDirectory: source,
      targetDirectory: target
    });
    await run.runtime.close();
    run.db.close();
  });

  it('waits for an in-flight prepare and rejects new calls after close starts', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner);
    const secretStarted = deferred<void>();
    const secretRelease = deferred<void>();
    let reads = 0;
    const reader: RuntimeSecretReader = {
      async read(_context, credentialId) {
        reads += 1;
        secretStarted.resolve(undefined);
        await secretRelease.promise;
        return { credentialId, version: 1, value: SECRET };
      }
    };
    const run = harnessWithRoot(root, spawner, { server, secretReader: reader });
    const runtimeId = await registered(run);
    const preparing = run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    const outcome = preparing.catch((error: unknown) => error);
    await secretStarted.promise;

    let closeSettled = false;
    const closing = run.runtime.close();
    void closing.then(
      () => {
        closeSettled = true;
      },
      () => {
        closeSettled = true;
      }
    );
    await flushMicrotasks();
    expect(closeSettled).toBe(false);

    secretRelease.resolve(undefined);
    await expect(outcome).resolves.toMatchObject({ reasonCode: 'runtime_closed' });
    await closing;
    expect(spawner.count).toBe(0);
    expect(run.db.prepare('SELECT * FROM runtime_processes').all()).toEqual([]);
    expect(run.db.open).toBe(true);

    const secretReads = reads;
    await expect(
      run.runtime.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      })
    ).rejects.toMatchObject({ reasonCode: 'runtime_module_closed' });
    expect(reads).toBe(secretReads);
    expect(spawner.count).toBe(0);
    expect(server.posts).toBe(0);
    run.db.close();
  });

  it('keeps close pending through deferred create POST/GET and persists the original ref', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner);
    const postStarted = deferred<void>();
    const postRelease = deferred<Response>();
    const getStarted = deferred<void>();
    const getRelease = deferred<Response>();
    let holdPost = false;
    let holdGet = false;
    const fetchImpl = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
      const url = new URL(String(input));
      const method = (init.method ?? 'GET').toUpperCase();
      if (holdPost && method === 'POST' && url.pathname === '/api/session') {
        postStarted.resolve(undefined);
        return postRelease.promise;
      }
      if (holdGet && method === 'GET' && url.pathname.startsWith('/api/session/')) {
        getStarted.resolve(undefined);
        return getRelease.promise;
      }
      return server.fetchImpl(input, init);
    };
    const run = harnessWithRoot(root, spawner, { server, fetchImpl });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    holdPost = true;
    const creating = run.runtime.nativeSessions.createSession({
      preparationId: preparation.preparationId,
      title: 'workbench-close-create'
    });
    const outcome = creating.catch((error: unknown) => error);
    await postStarted.promise;

    let closeSettled = false;
    const closing = run.runtime.close();
    void closing.then(
      () => {
        closeSettled = true;
      },
      () => {
        closeSettled = true;
      }
    );
    await flushMicrotasks();
    expect(closeSettled).toBe(false);

    holdPost = false;
    holdGet = true;
    postRelease.resolve(Response.json({ data: { id: 'ignored' } }));
    await getStarted.promise;
    await flushMicrotasks();
    expect(closeSettled).toBe(false);
    holdGet = false;
    getRelease.resolve(Response.json({ _tag: 'NotFound' }, { status: 404 }));

    const failure = await outcome;
    expect(failure).toMatchObject({
      reasonCode: 'session_create_unconfirmed',
      nativeSessionRef: { runtimeId, sessionId: expect.stringMatching(/^ses_/) }
    });
    await closing;
    const row = run.db
      .prepare('SELECT native_session_id, state FROM runtime_sessions')
      .get() as { native_session_id: string; state: string };
    expect(row).toEqual({
      native_session_id: (failure as RuntimeModuleError).nativeSessionRef!.sessionId,
      state: 'unverified'
    });
    expect(run.db.open).toBe(true);
    expect(server.posts).toBe(0);
    await expect(
      run.runtime.nativeSessions.createSession({
        preparationId: preparation.preparationId,
        title: 'workbench-close-create-late'
      })
    ).rejects.toMatchObject({ reasonCode: 'runtime_module_closed' });
    expect(server.posts).toBe(0);
    run.db.close();
  });

  it('keeps close pending through a deferred move POST and preserves the pending target', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner, {
      beforeSessionMove: () => new Response(null, { status: 204 })
    });
    const moveStarted = deferred<void>();
    const moveRelease = deferred<Response>();
    let holdMove = false;
    const fetchImpl = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
      const url = new URL(String(input));
      const method = (init.method ?? 'GET').toUpperCase();
      if (holdMove && method === 'POST' && url.pathname.endsWith('/move')) {
        moveStarted.resolve(undefined);
        return moveRelease.promise;
      }
      return server.fetchImpl(input, init);
    };
    const run = harnessWithRoot(root, spawner, {
      server,
      fetchImpl,
      moveConfirmTimeoutMs: 30,
      moveConfirmIntervalMs: 10
    });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    const session = await run.runtime.nativeSessions.createSession({
      preparationId: preparation.preparationId,
      title: 'workbench-close-move'
    });
    const target = realpathSync(workspace(root, 'close-move-target'));
    holdMove = true;
    const moving = run.runtime.nativeSessions.moveSession(session.nativeSessionId, target);
    const outcome = moving.catch((error: unknown) => error);
    await moveStarted.promise;
    const pending = run.db
      .prepare('SELECT target_directory, state FROM runtime_session_moves')
      .get() as { target_directory: string; state: string };
    expect(pending).toEqual({ target_directory: target, state: 'pending' });

    let closeSettled = false;
    const closing = run.runtime.close();
    void closing.then(
      () => {
        closeSettled = true;
      },
      () => {
        closeSettled = true;
      }
    );
    await flushMicrotasks();
    expect(closeSettled).toBe(false);
    holdMove = false;
    moveRelease.resolve(new Response(null, { status: 204 }));

    const failure = await outcome;
    expect(failure).toMatchObject({
      reasonCode: 'session_move_unconfirmed',
      nativeSessionRef: { runtimeId, sessionId: session.nativeSessionId }
    });
    await closing;
    const after = run.db
      .prepare('SELECT target_directory, state FROM runtime_session_moves')
      .get() as { target_directory: string; state: string };
    expect(after).toEqual({ target_directory: target, state: 'pending' });
    const sessionRow = run.db
      .prepare('SELECT directory FROM runtime_sessions WHERE native_session_id = ?')
      .get(session.nativeSessionId) as { directory: string };
    expect(sessionRow.directory).toBe(realpathSync(root));
    expect(run.db.open).toBe(true);
    run.db.close();
  });

  it('atomically reserves a move before precheck and issues one POST under concurrency', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner, {
      beforeSessionMove: () => new Response(null, { status: 204 })
    });
    let holdGets = false;
    const held: { url: string; init: RequestInit; resolve: (response: Response) => void }[] = [];
    const firstHeld = deferred<void>();
    const secondHeld = deferred<void>();
    const fetchImpl = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
      const url = new URL(String(input));
      const method = (init.method ?? 'GET').toUpperCase();
      if (holdGets && method === 'GET' && url.pathname.startsWith('/api/session/')) {
        return new Promise<Response>((resolve) => {
          held.push({ url: url.toString(), init, resolve });
          if (held.length === 1) firstHeld.resolve(undefined);
          if (held.length === 2) secondHeld.resolve(undefined);
        });
      }
      return server.fetchImpl(input, init);
    };
    const run = harnessWithRoot(root, spawner, {
      server,
      fetchImpl,
      moveConfirmTimeoutMs: 40,
      moveConfirmIntervalMs: 10
    });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    const session = await run.runtime.nativeSessions.createSession({
      preparationId: preparation.preparationId,
      title: 'workbench-concurrent-move'
    });
    const targetA = realpathSync(workspace(root, 'concurrent-target-a'));
    const targetB = realpathSync(workspace(root, 'concurrent-target-b'));

    holdGets = true;
    const moveA = run.runtime.nativeSessions.moveSession(session.nativeSessionId, targetA);
    const outcomeA = moveA.catch((error: unknown) => error);
    await firstHeld.promise;
    const pending = run.db
      .prepare('SELECT target_directory, state FROM runtime_session_moves')
      .get() as { target_directory: string; state: string };
    expect(pending).toEqual({ target_directory: targetA, state: 'pending' });

    const moveB = run.runtime.nativeSessions.moveSession(session.nativeSessionId, targetA);
    const outcomeB = moveB.catch((error: unknown) => error);
    await secondHeld.promise;

    await expect(
      run.runtime.nativeSessions.moveSession(session.nativeSessionId, targetB)
    ).rejects.toMatchObject({ reasonCode: 'session_move_pending_conflict' });
    expect(server.moves).toBe(0);

    const otherStore = new RuntimeStore(run.db as unknown as RuntimeDatabase);
    const now = new Date().toISOString();
    expect(
      otherStore.tryReserveMove({
        nativeSessionId: session.nativeSessionId,
        runtimeId,
        scopeId: SCOPE_ID,
        fromDirectory: realpathSync(root),
        targetDirectory: targetB,
        reservationId: randomUUID(),
        state: 'pending',
        requestedAt: now,
        updatedAt: now
      })
    ).toBe(false);
    expect(otherStore.getPendingMove(session.nativeSessionId)).toMatchObject({
      targetDirectory: targetA,
      state: 'pending'
    });

    holdGets = false;
    for (const item of held.splice(0)) {
      const response = await server.fetchImpl(item.url, item.init);
      item.resolve(response);
    }

    await expect(outcomeA).resolves.toMatchObject({ reasonCode: 'session_move_unconfirmed' });
    await expect(outcomeB).resolves.toMatchObject({ reasonCode: 'session_move_unconfirmed' });
    expect(server.moves).toBe(1);
    const preserved = run.db
      .prepare('SELECT target_directory, state FROM runtime_session_moves')
      .get() as { target_directory: string; state: string };
    expect(preserved).toEqual({ target_directory: targetA, state: 'pending' });

    const native = server.sessions.get(session.nativeSessionId)!;
    server.sessions.set(session.nativeSessionId, {
      ...native,
      location: { directory: targetA }
    });
    const confirmed = await run.runtime.nativeSessions.reconcileSession({
      runtimeId,
      sessionId: session.nativeSessionId
    });
    expect(confirmed).toMatchObject({ directory: targetA, status: 'ready' });
    expect(otherStore.getPendingMove(session.nativeSessionId)).toBeUndefined();
    await run.runtime.close();
    run.db.close();
  });

  it('keeps the same pending move visible to a rebuilt facade and only reads the original id', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const db = database();
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner, {
      beforeSessionMove: () => new Response(null, { status: 204 })
    });
    const runtimeId = randomUUID();
    store.createInstallation({
      runtimeId,
      kind: 'opencode',
      executablePath: '/tmp/opencode-rebuilt-facade',
      version: 'v2.2.7',
      capabilities: {},
      registeredAt: new Date().toISOString()
    });
    const manager = new OpenCodeProcessManager({
      store,
      runtimeId,
      dataRoot: root,
      spawner,
      findFreePort: async () => spawner.nextPort(),
      fetchImpl: server.fetchImpl,
      idFactory: () => randomUUID()
    });
    const options = {
      store,
      processManager: manager,
      runtimeId,
      dataRoot: root,
      secretReader: secretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      fetchImpl: server.fetchImpl,
      moveConfirmTimeoutMs: 40,
      moveConfirmIntervalMs: 10
    };
    const facadeA = new RuntimeNativeService(options);
    const preparation = await facadeA.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    const session = await facadeA.createSession({
      preparationId: preparation.preparationId,
      title: 'workbench-rebuilt-facade'
    });
    const target = realpathSync(workspace(root, 'rebuilt-target'));
    await expect(facadeA.moveSession(session.nativeSessionId, target)).rejects.toMatchObject({
      reasonCode: 'session_move_unconfirmed'
    });
    expect(server.moves).toBe(1);

    const facadeB = new RuntimeNativeService(options);
    await expect(facadeB.moveSession(session.nativeSessionId, target)).rejects.toMatchObject({
      reasonCode: 'session_move_unconfirmed'
    });
    expect(server.moves).toBe(1);
    await expect(
      facadeB.getSession({ runtimeId, sessionId: session.nativeSessionId })
    ).rejects.toMatchObject({ reasonCode: 'session_move_unconfirmed' });
    expect(server.moves).toBe(1);

    const native = server.sessions.get(session.nativeSessionId)!;
    server.sessions.set(session.nativeSessionId, {
      ...native,
      location: { directory: target }
    });
    const confirmed = await facadeB.getSession({
      runtimeId,
      sessionId: session.nativeSessionId
    });
    expect(confirmed).toMatchObject({ directory: target, status: 'ready' });
    expect(store.getPendingMove(session.nativeSessionId)).toBeUndefined();
    expect(server.moves).toBe(1);
    await facadeA.dispose();
    await facadeB.dispose();
    await expect(
      facadeA.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      })
    ).rejects.toMatchObject({ reasonCode: 'runtime_closed' });
    db.close();
  });

  it('keeps close pending while a pending-move read settles', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner, {
      beforeSessionMove: () => new Response(null, { status: 204 })
    });
    const getStarted = deferred<void>();
    const getRelease = deferred<void>();
    let holdGet = false;
    const fetchImpl = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
      const url = new URL(String(input));
      if (holdGet && (init.method ?? 'GET').toUpperCase() === 'GET' && url.pathname.startsWith('/api/session/')) {
        getStarted.resolve(undefined);
        await getRelease.promise;
      }
      return server.fetchImpl(input, init);
    };
    const run = harnessWithRoot(root, spawner, {
      server,
      fetchImpl,
      moveConfirmTimeoutMs: 30,
      moveConfirmIntervalMs: 10
    });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    const session = await run.runtime.nativeSessions.createSession({
      preparationId: preparation.preparationId,
      title: 'workbench-close-read'
    });
    const target = realpathSync(workspace(root, 'close-read-target'));
    await expect(run.runtime.nativeSessions.moveSession(session.nativeSessionId, target)).rejects.toMatchObject({
      reasonCode: 'session_move_unconfirmed'
    });

    holdGet = true;
    const reading = run.runtime.nativeSessions.getSession({
      runtimeId,
      sessionId: session.nativeSessionId
    });
    const outcome = reading.catch((error: unknown) => error);
    await getStarted.promise;
    let closeSettled = false;
    const closing = run.runtime.close();
    void closing.then(
      () => {
        closeSettled = true;
      },
      () => {
        closeSettled = true;
      }
    );
    await flushMicrotasks();
    expect(closeSettled).toBe(false);
    holdGet = false;
    getRelease.resolve(undefined);

    await expect(outcome).resolves.toMatchObject({ reasonCode: 'session_move_unconfirmed' });
    await closing;
    expect(
      run.db.prepare('SELECT state FROM runtime_session_moves').get()
    ).toEqual({ state: 'pending' });
    expect(run.db.open).toBe(true);
    run.db.close();
  });

  it('does not POST after another confirmation clears the reservation during precheck', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner);
    let store: RuntimeStore;
    let clearOnGet = false;
    let cleared = false;
    const fetchImpl = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
      const response = await server.fetchImpl(input, init);
      const url = new URL(String(input));
      if (
        clearOnGet &&
        !cleared &&
        (init.method ?? 'GET').toUpperCase() === 'GET' &&
        url.pathname.startsWith('/api/session/')
      ) {
        cleared = true;
        const reserved = store.getPendingMove(url.pathname.split('/')[3] ?? '');
        if (reserved) store.clearPendingMove(reserved.nativeSessionId, reserved.reservationId);
      }
      return response;
    };
    const run = harnessWithRoot(root, spawner, {
      server,
      fetchImpl,
      moveConfirmTimeoutMs: 30,
      moveConfirmIntervalMs: 10
    });
    store = new RuntimeStore(run.db as unknown as RuntimeDatabase);
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    const session = await run.runtime.nativeSessions.createSession({
      preparationId: preparation.preparationId,
      title: 'workbench-cleared-reservation'
    });
    const target = realpathSync(workspace(root, 'cleared-target'));
    clearOnGet = true;
    await expect(
      run.runtime.nativeSessions.moveSession(session.nativeSessionId, target)
    ).rejects.toMatchObject({ reasonCode: 'session_move_unconfirmed' });
    expect(cleared).toBe(true);
    expect(server.moves).toBe(0);
    expect(run.db.prepare('SELECT * FROM runtime_session_moves').all()).toEqual([]);
    await run.runtime.close();
    run.db.close();
  });

  it('applies the in-flight close gate to a directly constructed facade', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const db = database();
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner);
    const runtimeId = randomUUID();
    store.createInstallation({
      runtimeId,
      kind: 'opencode',
      executablePath: '/tmp/opencode-direct-facade',
      version: 'v2.2.7',
      capabilities: {},
      registeredAt: new Date().toISOString()
    });
    const manager = new OpenCodeProcessManager({
      store,
      runtimeId,
      dataRoot: root,
      spawner,
      findFreePort: async () => spawner.nextPort(),
      fetchImpl: server.fetchImpl,
      idFactory: () => randomUUID()
    });
    const secretStarted = deferred<void>();
    const secretRelease = deferred<void>();
    const facade = new RuntimeNativeService({
      store,
      processManager: manager,
      runtimeId,
      dataRoot: root,
      secretReader: {
        async read(_context, credentialId) {
          secretStarted.resolve(undefined);
          await secretRelease.promise;
          return { credentialId, version: 1, value: SECRET };
        }
      },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      fetchImpl: server.fetchImpl
    });
    const preparing = facade.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    const outcome = preparing.catch((error: unknown) => error);
    await secretStarted.promise;
    let settled = false;
    const disposing = facade.dispose();
    void disposing.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    await flushMicrotasks();
    expect(settled).toBe(false);
    secretRelease.resolve(undefined);
    await expect(outcome).resolves.toMatchObject({ reasonCode: 'runtime_closed' });
    await disposing;
    expect(spawner.count).toBe(0);
    expect(db.prepare('SELECT * FROM runtime_processes').all()).toEqual([]);
    await expect(
      facade.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      })
    ).rejects.toMatchObject({ reasonCode: 'runtime_closed' });
    db.close();
  });

  it('does not let an old no-op move precheck clear a newer pending move', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner, {
      beforeSessionMove: () => new Response(null, { status: 204 })
    });
    let holdSessionGet = false;
    let holdMovePost = false;
    const heldGets: { url: string; init: RequestInit; resolve: (response: Response) => void }[] = [];
    const heldPosts: { resolve: (response: Response) => void }[] = [];
    const firstGetHeld = deferred<void>();
    const movePostHeld = deferred<void>();
    const fetchImpl = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
      const url = new URL(String(input));
      const method = (init.method ?? 'GET').toUpperCase();
      if (holdSessionGet && method === 'GET' && url.pathname.startsWith('/api/session/')) {
        return new Promise<Response>((resolve) => {
          heldGets.push({ url: url.toString(), init, resolve });
          firstGetHeld.resolve(undefined);
        });
      }
      if (holdMovePost && method === 'POST' && url.pathname.endsWith('/move')) {
        return new Promise<Response>((resolve) => {
          heldPosts.push({ resolve });
          movePostHeld.resolve(undefined);
        });
      }
      return server.fetchImpl(input, init);
    };
    const run = harnessWithRoot(root, spawner, {
      server,
      fetchImpl,
      moveConfirmTimeoutMs: 120,
      moveConfirmIntervalMs: 10
    });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    const session = await run.runtime.nativeSessions.createSession({
      preparationId: preparation.preparationId,
      title: 'workbench-old-reservation'
    });
    const d0 = realpathSync(root);
    const d1 = realpathSync(workspace(root, 'old-reservation-d1'));
    const d2 = realpathSync(workspace(root, 'old-reservation-d2'));

    holdSessionGet = true;
    const oldMove = run.runtime.nativeSessions.moveSession(session.nativeSessionId, d0);
    const oldOutcome = oldMove.catch((error: unknown) => error);
    await firstGetHeld.promise;
    holdSessionGet = false;

    await expect(
      run.runtime.nativeSessions.getSession({
        runtimeId,
        sessionId: session.nativeSessionId
      })
    ).resolves.toMatchObject({ directory: d0, status: 'ready' });
    expect(run.db.prepare('SELECT * FROM runtime_session_moves').all()).toEqual([]);

    holdMovePost = true;
    const newerMove = run.runtime.nativeSessions.moveSession(session.nativeSessionId, d1);
    const newerOutcome = newerMove.catch((error: unknown) => error);
    await movePostHeld.promise;
    const newerPending = run.db
      .prepare('SELECT target_directory, state FROM runtime_session_moves')
      .get() as { target_directory: string; state: string };
    expect(newerPending).toEqual({ target_directory: d1, state: 'pending' });
    expect(server.moves).toBe(0);

    for (const held of heldGets.splice(0)) {
      held.resolve(await server.fetchImpl(held.url, held.init));
    }
    const oldResult = await oldOutcome;
    expect(oldResult).toMatchObject({ reasonCode: 'session_move_unconfirmed' });

    const pendingAfterOld = run.db
      .prepare('SELECT target_directory, state FROM runtime_session_moves')
      .get() as { target_directory: string; state: string };
    expect(pendingAfterOld).toEqual({ target_directory: d1, state: 'pending' });
    const directoryAfterOld = run.db
      .prepare('SELECT directory FROM runtime_sessions WHERE native_session_id = ?')
      .get(session.nativeSessionId) as { directory: string };
    expect(directoryAfterOld.directory).toBe(d0);

    await expect(
      run.runtime.nativeSessions.moveSession(session.nativeSessionId, d2)
    ).rejects.toMatchObject({ reasonCode: 'session_move_pending_conflict' });
    expect(server.moves).toBe(0);

    holdMovePost = false;
    for (const held of heldPosts.splice(0)) {
      held.resolve(new Response(null, { status: 204 }));
    }
    await expect(newerOutcome).resolves.toMatchObject({ reasonCode: 'session_move_unconfirmed' });
    await run.runtime.close();
    run.db.close();
  });

  it('does not let an old move confirmation clear a newer pending move', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner);
    let movePosts = 0;
    let holdConfirmGet = false;
    const confirmHeld = deferred<void>();
    const heldGets: { url: string; init: RequestInit; resolve: (response: Response) => void }[] = [];
    const secondPostHeld = deferred<void>();
    const secondPostRelease = deferred<Response>();
    const fetchImpl = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
      const url = new URL(String(input));
      const method = (init.method ?? 'GET').toUpperCase();
      if (holdConfirmGet && method === 'GET' && url.pathname.startsWith('/api/session/')) {
        holdConfirmGet = false;
        return new Promise<Response>((resolve) => {
          heldGets.push({ url: url.toString(), init, resolve });
          confirmHeld.resolve(undefined);
        });
      }
      if (method === 'POST' && url.pathname.endsWith('/move')) {
        movePosts += 1;
        if (movePosts === 1) {
          holdConfirmGet = true;
          return new Response(null, { status: 204 });
        }
        if (movePosts === 2) {
          secondPostHeld.resolve(undefined);
          return secondPostRelease.promise;
        }
      }
      return server.fetchImpl(input, init);
    };
    const run = harnessWithRoot(root, spawner, {
      server,
      fetchImpl,
      moveConfirmTimeoutMs: 120,
      moveConfirmIntervalMs: 10
    });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    const session = await run.runtime.nativeSessions.createSession({
      preparationId: preparation.preparationId,
      title: 'workbench-old-confirm'
    });
    const d0 = realpathSync(root);
    const d1 = realpathSync(workspace(root, 'old-confirm-d1'));
    const d2 = realpathSync(workspace(root, 'old-confirm-d2'));
    const d3 = realpathSync(workspace(root, 'old-confirm-d3'));

    const oldMove = run.runtime.nativeSessions.moveSession(session.nativeSessionId, d1);
    const oldOutcome = oldMove.catch((error: unknown) => error);
    await confirmHeld.promise;
    const native = server.sessions.get(session.nativeSessionId)!;
    server.sessions.set(session.nativeSessionId, { ...native, location: { directory: d1 } });
    await expect(
      run.runtime.nativeSessions.getSession({ runtimeId, sessionId: session.nativeSessionId })
    ).resolves.toMatchObject({ directory: d1 });
    expect(run.db.prepare('SELECT * FROM runtime_session_moves').all()).toEqual([]);

    const newerMove = run.runtime.nativeSessions.moveSession(session.nativeSessionId, d2);
    const newerOutcome = newerMove.catch((error: unknown) => error);
    await secondPostHeld.promise;
    expect(
      run.db.prepare('SELECT target_directory FROM runtime_session_moves').get()
    ).toEqual({ target_directory: d2 });

    for (const held of heldGets.splice(0)) {
      held.resolve(await server.fetchImpl(held.url, held.init));
    }
    await expect(oldOutcome).resolves.toMatchObject({ reasonCode: 'session_move_unconfirmed' });
    expect(
      run.db.prepare('SELECT target_directory, state FROM runtime_session_moves').get()
    ).toEqual({ target_directory: d2, state: 'pending' });
    expect(
      run.db.prepare('SELECT directory FROM runtime_sessions WHERE native_session_id = ?').get(session.nativeSessionId)
    ).toEqual({ directory: d1 });
    await expect(
      run.runtime.nativeSessions.moveSession(session.nativeSessionId, d3)
    ).rejects.toMatchObject({ reasonCode: 'session_move_pending_conflict' });
    expect(movePosts).toBe(2);

    secondPostRelease.resolve(new Response(null, { status: 204 }));
    await expect(newerOutcome).resolves.toMatchObject({ reasonCode: 'session_move_unconfirmed' });
    expect(
      run.db.prepare('SELECT target_directory FROM runtime_session_moves').get()
    ).toEqual({ target_directory: d2 });
    await run.runtime.close();
    run.db.close();
    void d0;
  });

  it('does not let an old 4xx reject mark a newer pending move rejected', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner);
    let movePosts = 0;
    const firstPostHeld = deferred<void>();
    const firstPostRelease = deferred<Response>();
    const secondPostHeld = deferred<void>();
    const secondPostRelease = deferred<Response>();
    const fetchImpl = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
      const url = new URL(String(input));
      if ((init.method ?? 'GET').toUpperCase() === 'POST' && url.pathname.endsWith('/move')) {
        movePosts += 1;
        if (movePosts === 1) {
          firstPostHeld.resolve(undefined);
          return firstPostRelease.promise;
        }
        if (movePosts === 2) {
          secondPostHeld.resolve(undefined);
          return secondPostRelease.promise;
        }
      }
      return server.fetchImpl(input, init);
    };
    const run = harnessWithRoot(root, spawner, {
      server,
      fetchImpl,
      moveConfirmTimeoutMs: 120,
      moveConfirmIntervalMs: 10
    });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    const session = await run.runtime.nativeSessions.createSession({
      preparationId: preparation.preparationId,
      title: 'workbench-old-reject'
    });
    const d1 = realpathSync(workspace(root, 'old-reject-d1'));
    const d2 = realpathSync(workspace(root, 'old-reject-d2'));
    const d3 = realpathSync(workspace(root, 'old-reject-d3'));

    const oldMove = run.runtime.nativeSessions.moveSession(session.nativeSessionId, d1);
    const oldOutcome = oldMove.catch((error: unknown) => error);
    await firstPostHeld.promise;
    const native = server.sessions.get(session.nativeSessionId)!;
    server.sessions.set(session.nativeSessionId, { ...native, location: { directory: d1 } });
    await expect(
      run.runtime.nativeSessions.getSession({ runtimeId, sessionId: session.nativeSessionId })
    ).resolves.toMatchObject({ directory: d1 });

    const newerMove = run.runtime.nativeSessions.moveSession(session.nativeSessionId, d2);
    const newerOutcome = newerMove.catch((error: unknown) => error);
    await secondPostHeld.promise;
    firstPostRelease.resolve(Response.json({ _tag: 'Rejected' }, { status: 400 }));

    await expect(oldOutcome).resolves.toMatchObject({ reasonCode: 'session_move_unconfirmed' });
    expect(
      run.db.prepare('SELECT target_directory, state FROM runtime_session_moves').get()
    ).toEqual({ target_directory: d2, state: 'pending' });
    expect(
      run.db.prepare('SELECT directory FROM runtime_sessions WHERE native_session_id = ?').get(session.nativeSessionId)
    ).toEqual({ directory: d1 });
    await expect(
      run.runtime.nativeSessions.moveSession(session.nativeSessionId, d3)
    ).rejects.toMatchObject({ reasonCode: 'session_move_pending_conflict' });
    expect(movePosts).toBe(2);

    secondPostRelease.resolve(new Response(null, { status: 204 }));
    await expect(newerOutcome).resolves.toMatchObject({ reasonCode: 'session_move_unconfirmed' });
    await run.runtime.close();
    run.db.close();
  });

  it('does not let an old precheck failure abandon a newer pending move', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner);
    let holdPrecheck = false;
    const precheckHeld = deferred<void>();
    let held: { url: string; init: RequestInit; resolve: (response: Response) => void } | undefined;
    const secondPostHeld = deferred<void>();
    const secondPostRelease = deferred<Response>();
    let movePosts = 0;
    const fetchImpl = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
      const url = new URL(String(input));
      const method = (init.method ?? 'GET').toUpperCase();
      if (holdPrecheck && method === 'GET' && url.pathname.startsWith('/api/session/')) {
        holdPrecheck = false;
        return new Promise<Response>((resolve) => {
          held = { url: url.toString(), init, resolve };
          precheckHeld.resolve(undefined);
        });
      }
      if (method === 'POST' && url.pathname.endsWith('/move')) {
        movePosts += 1;
        if (movePosts === 1) {
          secondPostHeld.resolve(undefined);
          return secondPostRelease.promise;
        }
        return new Response(null, { status: 204 });
      }
      return server.fetchImpl(input, init);
    };
    const run = harnessWithRoot(root, spawner, {
      server,
      fetchImpl,
      moveConfirmTimeoutMs: 120,
      moveConfirmIntervalMs: 10
    });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    const session = await run.runtime.nativeSessions.createSession({
      preparationId: preparation.preparationId,
      title: 'workbench-old-abandon'
    });
    const d1 = realpathSync(workspace(root, 'old-abandon-d1'));
    const d2 = realpathSync(workspace(root, 'old-abandon-d2'));
    const d3 = realpathSync(workspace(root, 'old-abandon-d3'));

    holdPrecheck = true;
    const oldMove = run.runtime.nativeSessions.moveSession(session.nativeSessionId, d1);
    const oldOutcome = oldMove.catch((error: unknown) => error);
    await precheckHeld.promise;
    const native = server.sessions.get(session.nativeSessionId)!;
    server.sessions.set(session.nativeSessionId, { ...native, location: { directory: d1 } });
    await expect(
      run.runtime.nativeSessions.getSession({ runtimeId, sessionId: session.nativeSessionId })
    ).resolves.toMatchObject({ directory: d1 });

    const newerMove = run.runtime.nativeSessions.moveSession(session.nativeSessionId, d2);
    const newerOutcome = newerMove.catch((error: unknown) => error);
    await secondPostHeld.promise;
    expect(
      run.db.prepare('SELECT target_directory, state FROM runtime_session_moves').get()
    ).toEqual({ target_directory: d2, state: 'pending' });

    const current = server.sessions.get(session.nativeSessionId)!;
    held!.resolve(
      Response.json({
        data: {
          ...current,
          metadata: { ...current.metadata, owner: 'other-owner' },
          location: { directory: d1 }
        }
      })
    );
    await expect(oldOutcome).resolves.toMatchObject({ reasonCode: 'session_move_unconfirmed' });
    expect(
      run.db.prepare('SELECT target_directory, state FROM runtime_session_moves').get()
    ).toEqual({ target_directory: d2, state: 'pending' });
    expect(
      run.db.prepare('SELECT directory FROM runtime_sessions WHERE native_session_id = ?').get(session.nativeSessionId)
    ).toEqual({ directory: d1 });
    await expect(
      run.runtime.nativeSessions.moveSession(session.nativeSessionId, d3)
    ).rejects.toMatchObject({ reasonCode: 'session_move_pending_conflict' });
    expect(movePosts).toBe(1);

    secondPostRelease.resolve(new Response(null, { status: 204 }));
    await expect(newerOutcome).resolves.toMatchObject({ reasonCode: 'session_move_unconfirmed' });
    await run.runtime.close();
    run.db.close();
  });

  it('keeps a newer reservation across facades when an old response returns', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const db = database();
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner);
    const runtimeId = randomUUID();
    store.createInstallation({
      runtimeId,
      kind: 'opencode',
      executablePath: '/tmp/opencode-cross-facade-aba',
      version: 'v2.2.7',
      capabilities: {},
      registeredAt: new Date().toISOString()
    });
    let holdPrecheck = false;
    let held: { url: string; init: RequestInit; resolve: (response: Response) => void } | undefined;
    const precheckHeld = deferred<void>();
    const newerPostHeld = deferred<void>();
    const newerPostRelease = deferred<Response>();
    let movePosts = 0;
    const fetchImpl = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
      const url = new URL(String(input));
      const method = (init.method ?? 'GET').toUpperCase();
      if (holdPrecheck && method === 'GET' && url.pathname.startsWith('/api/session/')) {
        holdPrecheck = false;
        return new Promise<Response>((resolve) => {
          held = { url: url.toString(), init, resolve };
          precheckHeld.resolve(undefined);
        });
      }
      if (method === 'POST' && url.pathname.endsWith('/move')) {
        movePosts += 1;
        if (movePosts === 1) {
          newerPostHeld.resolve(undefined);
          return newerPostRelease.promise;
        }
        return new Response(null, { status: 204 });
      }
      return server.fetchImpl(input, init);
    };
    const manager = new OpenCodeProcessManager({
      store,
      runtimeId,
      dataRoot: root,
      spawner,
      findFreePort: async () => spawner.nextPort(),
      fetchImpl,
      idFactory: () => randomUUID()
    });
    const options = {
      store,
      processManager: manager,
      runtimeId,
      dataRoot: root,
      secretReader: secretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      fetchImpl,
      moveConfirmTimeoutMs: 120,
      moveConfirmIntervalMs: 10
    };
    const facadeA = new RuntimeNativeService(options);
    const facadeB = new RuntimeNativeService(options);
    const preparation = await facadeA.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    const session = await facadeA.createSession({
      preparationId: preparation.preparationId,
      title: 'workbench-cross-facade-aba'
    });
    const d0 = realpathSync(root);
    const d1 = realpathSync(workspace(root, 'cross-facade-d1'));
    const d2 = realpathSync(workspace(root, 'cross-facade-d2'));

    holdPrecheck = true;
    const oldMove = facadeA.moveSession(session.nativeSessionId, d0);
    const oldOutcome = oldMove.catch((error: unknown) => error);
    await precheckHeld.promise;
    await expect(
      facadeB.getSession({ runtimeId, sessionId: session.nativeSessionId })
    ).resolves.toMatchObject({ directory: d0 });
    expect(store.getPendingMove(session.nativeSessionId)).toBeUndefined();

    const newerMove = facadeB.moveSession(session.nativeSessionId, d1);
    const newerOutcome = newerMove.catch((error: unknown) => error);
    await newerPostHeld.promise;
    expect(store.getPendingMove(session.nativeSessionId)).toMatchObject({
      targetDirectory: d1,
      state: 'pending'
    });

    held!.resolve(await server.fetchImpl(held!.url, held!.init));
    await expect(oldOutcome).resolves.toMatchObject({ reasonCode: 'session_move_unconfirmed' });
    expect(store.getPendingMove(session.nativeSessionId)).toMatchObject({
      targetDirectory: d1,
      state: 'pending'
    });
    await expect(facadeA.moveSession(session.nativeSessionId, d2)).rejects.toMatchObject({
      reasonCode: 'session_move_pending_conflict'
    });
    expect(movePosts).toBe(1);

    newerPostRelease.resolve(new Response(null, { status: 204 }));
    await expect(newerOutcome).resolves.toMatchObject({ reasonCode: 'session_move_unconfirmed' });
    expect(store.getPendingMove(session.nativeSessionId)).toMatchObject({
      targetDirectory: d1,
      state: 'pending'
    });
    await facadeA.dispose();
    await facadeB.dispose();
    db.close();
  });

  it('converges a pre-0003 partial move through get without writing on identity mismatch', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner);
    const run = harnessWithRoot(root, spawner, { server });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    const session = await run.runtime.nativeSessions.createSession({
      preparationId: preparation.preparationId,
      title: 'workbench-legacy-partial-get'
    });
    const d0 = realpathSync(root);
    const d1 = realpathSync(workspace(root, 'legacy-partial-d1'));
    const store = new RuntimeStore(run.db as unknown as RuntimeDatabase);
    store.updateSessionDirectory(session.nativeSessionId, d1);
    store.tryReserveMove({
      nativeSessionId: session.nativeSessionId,
      runtimeId,
      scopeId: SCOPE_ID,
      fromDirectory: d0,
      targetDirectory: d1,
      reservationId: randomUUID(),
      state: 'pending',
      requestedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    const native = server.sessions.get(session.nativeSessionId)!;
    server.sessions.set(session.nativeSessionId, {
      ...native,
      location: { directory: d1 },
      metadata: { ...native.metadata, owner: 'other-owner' }
    });

    await expect(
      run.runtime.nativeSessions.getSession({ runtimeId, sessionId: session.nativeSessionId })
    ).rejects.toMatchObject({ reasonCode: 'session_identity_mismatch' });
    expect(store.getPendingMove(session.nativeSessionId)).toBeDefined();
    expect(
      run.db.prepare('SELECT directory FROM runtime_sessions WHERE native_session_id = ?').get(session.nativeSessionId)
    ).toEqual({ directory: d1 });
    expect(server.moves).toBe(0);

    server.sessions.set(session.nativeSessionId, { ...native, location: { directory: d1 } });
    const confirmed = await run.runtime.nativeSessions.getSession({
      runtimeId,
      sessionId: session.nativeSessionId
    });
    expect(confirmed).toMatchObject({ directory: d1, status: 'ready' });
    expect(store.getPendingMove(session.nativeSessionId)).toBeUndefined();
    expect(server.moves).toBe(0);
    await run.runtime.close();
    run.db.close();
  });

  it('converges a pre-0003 partial move through same-target move without a second POST', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const spawner = new FakeSpawner();
    const server = createFakeNativeServer(root, spawner);
    const run = harnessWithRoot(root, spawner, { server });
    const runtimeId = await registered(run);
    const preparation = await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings: settings()
    });
    const session = await run.runtime.nativeSessions.createSession({
      preparationId: preparation.preparationId,
      title: 'workbench-legacy-partial-move'
    });
    const d0 = realpathSync(root);
    const d1 = realpathSync(workspace(root, 'legacy-partial-move-d1'));
    const store = new RuntimeStore(run.db as unknown as RuntimeDatabase);
    store.updateSessionDirectory(session.nativeSessionId, d1);
    store.tryReserveMove({
      nativeSessionId: session.nativeSessionId,
      runtimeId,
      scopeId: SCOPE_ID,
      fromDirectory: d0,
      targetDirectory: d1,
      reservationId: randomUUID(),
      state: 'pending',
      requestedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    const native = server.sessions.get(session.nativeSessionId)!;
    server.sessions.set(session.nativeSessionId, { ...native, location: { directory: d1 } });

    const moved = await run.runtime.nativeSessions.moveSession(session.nativeSessionId, d1);
    expect(moved).toMatchObject({ directory: d1, status: 'ready' });
    expect(store.getPendingMove(session.nativeSessionId)).toBeUndefined();
    expect(server.moves).toBe(0);
    expect(
      run.db.prepare('SELECT directory FROM runtime_sessions WHERE native_session_id = ?').get(session.nativeSessionId)
    ).toEqual({ directory: d1 });
    await run.runtime.close();
    run.db.close();
  });
});

function harnessWithRoot(
  root: string,
  spawner: FakeSpawner,
  options: {
    readonly hooks?: FakeNativeHooks;
    readonly server?: ReturnType<typeof createFakeNativeServer>;
    readonly metadataTimeoutMs?: number;
    readonly metadataPollIntervalMs?: number;
    readonly moveConfirmTimeoutMs?: number;
    readonly moveConfirmIntervalMs?: number;
    readonly authorizer?: RuntimeAuthorizer;
    readonly secretReader?: RuntimeSecretReader;
    readonly fetchImpl?: (input: string | URL, init?: RequestInit) => Promise<Response>;
  } = {}
): Harness {
  const db = database();
  const server = options.server ?? createFakeNativeServer(root, spawner, options.hooks);
  let next = 0;
  const runtime = createRuntimeModule({
    database: db as unknown as RuntimeDatabase,
    dataRoot: root,
    probeVersion: async () => 'v2.2.7',
    secretReader: options.secretReader ?? secretReader(),
    authorizer: options.authorizer ?? new LocalOwnerRuntimeAuthorizer(),
    processSpawner: spawner,
    findFreePort: async () => spawner.nextPort(),
    fetchImpl: options.fetchImpl ?? server.fetchImpl,
    ...(options.metadataTimeoutMs === undefined
      ? {}
      : { metadataTimeoutMs: options.metadataTimeoutMs }),
    ...(options.metadataPollIntervalMs === undefined
      ? {}
      : { metadataPollIntervalMs: options.metadataPollIntervalMs }),
    ...(options.moveConfirmTimeoutMs === undefined
      ? {}
      : { moveConfirmTimeoutMs: options.moveConfirmTimeoutMs }),
    ...(options.moveConfirmIntervalMs === undefined
      ? {}
      : { moveConfirmIntervalMs: options.moveConfirmIntervalMs }),
    idFactory: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`
  });
  return { root, db, spawner, server, runtime };
}

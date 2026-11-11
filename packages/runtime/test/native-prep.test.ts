import { realpathSync, rmSync } from 'node:fs';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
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
    const run = harnessWithRoot(root, spawner, { hooks });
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
  } = {}
): Harness {
  const db = database();
  const server = options.server ?? createFakeNativeServer(root, spawner, options.hooks);
  let next = 0;
  const runtime = createRuntimeModule({
    database: db as unknown as RuntimeDatabase,
    dataRoot: root,
    probeVersion: async () => 'v2.2.7',
    secretReader: secretReader(),
    authorizer: options.authorizer ?? new LocalOwnerRuntimeAuthorizer(),
    processSpawner: spawner,
    findFreePort: async () => spawner.nextPort(),
    fetchImpl: server.fetchImpl,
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

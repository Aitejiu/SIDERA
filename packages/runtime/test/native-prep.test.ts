import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  createRuntimeModule,
  runtimeMigrations,
  type RuntimeChildProcess,
  type RuntimeDatabase,
  type RuntimeProcessSpawner,
  type RuntimeSecretReader,
  type RuntimeSessionRow
} from '../src/index.js';

const SCOPE_ID = '11111111-1111-4111-8111-111111111111';
const CREDENTIAL_ID = '22222222-2222-4222-8222-222222222222';
const PORT = 45678;
const SECRET = 'fake-w04a-secret';

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-w04a-'));
  temporaryDirectories.push(directory);
  return directory;
}

function database(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

function findConfigs(root: string): Record<string, any>[] {
  const configs: Record<string, any>[] = [];
  for (const entry of readdirSync(root)) {
    const full = path.join(root, entry);
    if (statSync(full).isDirectory()) {
      configs.push(...findConfigs(full));
    } else if (entry === 'opencode.jsonc') {
      configs.push(JSON.parse(readFileSync(full, 'utf8')) as Record<string, any>);
    }
  }
  return configs;
}

class FakeChild extends EventEmitter implements RuntimeChildProcess {
  readonly pid = 4321;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;

  kill(_signal?: NodeJS.Signals): boolean {
    this.killed = true;
    setImmediate(() => this.emit('exit', 0, null));
    return true;
  }
}

class FakeSpawner implements RuntimeProcessSpawner {
  count = 0;
  child: FakeChild | undefined;
  readonly children: FakeChild[] = [];
  readonly commands: string[] = [];
  env: Record<string, string> | undefined;

  spawn(command: string, _args: readonly string[], options: { env: Record<string, string> }): RuntimeChildProcess {
    this.count += 1;
    this.commands.push(command);
    this.env = options.env;
    const child = new FakeChild();
    this.child = child;
    this.children.push(child);
    setImmediate(() => {
      child.stdout.write(`server listening on http://127.0.0.1:${PORT}\nserver password fake-password\n`);
    });
    return child;
  }
}

function fakeFetch(root: string, requests: string[]) {
  const sessions = new Map<string, Record<string, any>>();
  return async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init.method ?? 'GET').toUpperCase();
    requests.push(`${method} ${url.pathname}`);
    const configs = findConfigs(root);
    const models = configs.map((config) => ({
      providerID: Object.keys(config.providers)[0]!,
      id: config.model.model as string,
      status: 'active',
      enabled: true,
      variants: [{ id: 'max', settings: { reasoningEffort: 'max' } }]
    }));
    const agents = configs.map((config) => {
      const agent = Object.keys(config.agents)[0]!;
      return { id: agent, name: agent, mode: 'primary' };
    });

    if (method === 'GET' && url.pathname === '/api/info') {
      return new Response(JSON.stringify({ version: '2.2.7', pid: 4321 }), { status: 200 });
    }
    if (method === 'GET' && url.pathname === '/api/model') {
      return new Response(JSON.stringify({ data: models }), { status: 200 });
    }
    if (method === 'GET' && url.pathname === '/api/agent') {
      return new Response(
        JSON.stringify({ location: { directory: '/tmp' }, data: agents }),
        { status: 200 }
      );
    }
    if (method === 'POST' && url.pathname === '/api/session') {
      const body = JSON.parse(String(init.body)) as Record<string, any>;
      const session = {
        id: body.id,
        projectID: 'project',
        title: body.title,
        location: body.location,
        model: body.model,
        agent: body.agent,
        metadata: body.metadata,
        time: { created: 1, updated: 1 }
      };
      sessions.set(body.id, session);
      return new Response(JSON.stringify({ data: session }), { status: 200 });
    }
    if (method === 'GET' && url.pathname.startsWith('/api/session/')) {
      const id = url.pathname.split('/')[3];
      const session = sessions.get(id ?? '');
      if (session) return new Response(JSON.stringify({ data: session }), { status: 200 });
    }
    if (method === 'POST' && url.pathname.endsWith('/move')) {
      const id = url.pathname.split('/')[3] ?? '';
      const existing = sessions.get(id);
      if (existing) {
        const body = JSON.parse(String(init.body)) as { directory: string };
        const updated = { ...existing, location: { directory: body.directory } };
        sessions.set(id, updated);
        return new Response(null, { status: 204 });
      }
    }
    return new Response(JSON.stringify({ _tag: 'NotFound', message: 'not found' }), { status: 404 });
  };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('W04A native preparation', () => {
  it('registers an installation, prepares scopes and owns a named empty Session', async () => {
    const root = temporaryDirectory();
    const db = database();
    const dbPort = db as unknown as RuntimeDatabase;
    const spawner = new FakeSpawner();
    const requests: string[] = [];
    const secretReader: RuntimeSecretReader = {
      async read(context, credentialId) {
        expect(context.actor).toBe('local-owner');
        expect(credentialId).toBe(CREDENTIAL_ID);
        return { credentialId, version: 7, value: SECRET };
      }
    };
    let next = 0;
    const runtime = createRuntimeModule({
      database: dbPort,
      dataRoot: root,
      probeVersion: async () => 'v2.2.7',
      secretReader,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      processSpawner: spawner,
      findFreePort: async () => PORT,
      fetchImpl: fakeFetch(root, requests),
      idFactory: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`
    });
    expect(runtime.availability.nativeSessions).toBe('available');

    const installationA = await runtime.installations.register({
      executablePath: '/tmp/opencode-a'
    });
    const installationB = await runtime.installations.register({
      executablePath: '/tmp/opencode-b'
    });
    expect((await runtime.installations.list()).map((item) => item.runtimeId)).toEqual([
      installationA.runtimeId,
      installationB.runtimeId
    ]);

    const settings = {
      roleRevision: 1,
      scopeId: SCOPE_ID,
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
      instructions: ['Do the named test work.'],
      skills: [],
      mcp: [],
      credentialIds: [CREDENTIAL_ID]
    };
    const [first, second] = await Promise.all([
      runtime.nativeSessions.prepare({
        runtimeId: installationA.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings
      }),
      runtime.nativeSessions.prepare({
        runtimeId: installationA.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings
      })
    ]);
    expect(spawner.count).toBe(1);
    expect(first.snapshotHash).toBe(second.snapshotHash);
    expect(first.agentId).toContain('owned-');
    expect(first.model.variant).toBe('max');
    expect(first.runtimeId).toBe(installationA.runtimeId);
    expect('port' in first).toBe(false);
    expect('configPath' in first).toBe(false);
    expect('dataDirectory' in first).toBe(false);

    const otherInstallation = await runtime.nativeSessions.prepare({
      runtimeId: installationB.runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: root,
      settings
    });
    expect(spawner.count).toBe(2);
    expect(otherInstallation.runtimeId).toBe(installationB.runtimeId);
    expect(otherInstallation.snapshotHash).not.toBe(first.snapshotHash);
    expect(spawner.commands).toEqual(['/tmp/opencode-a', '/tmp/opencode-b']);

    const configs = findConfigs(root);
    expect(configs).toHaveLength(2);
    expect(configs.every((config) => config.providers)).toBe(true);
    expect(JSON.stringify(configs)).not.toContain(SECRET);
    expect(spawner.env?.WORKBENCH_OPENCODE_MODEL_KEY).toBe(SECRET);
    expect(spawner.env?.UNRELATED_W04A_SECRET).toBeUndefined();

    const session = await runtime.nativeSessions.createSession({
      preparationId: first.preparationId,
      title: 'workbench-w04a-session'
    });
    const secondSession = await runtime.nativeSessions.createSession({
      preparationId: otherInstallation.preparationId,
      title: 'workbench-w04a-session-2'
    });
    expect(secondSession.nativeSessionId).not.toBe(session.nativeSessionId);
    expect(await runtime.nativeSessions.getSession(secondSession.nativeSessionId)).toMatchObject({
      nativeSessionId: secondSession.nativeSessionId
    });
    expect(session.nativeSessionId.startsWith('ses_')).toBe(true);
    expect(session.model.modelId).toBe('deepseek-v4.1-flash');
    expect(await runtime.nativeSessions.getSession(session.nativeSessionId)).toMatchObject({
      nativeSessionId: session.nativeSessionId,
      scopeId: SCOPE_ID
    });

    const movedDirectory = path.join(root, 'moved');
    mkdirSync(movedDirectory, { recursive: true });
    const moved = await runtime.nativeSessions.moveSession(
      session.nativeSessionId,
      movedDirectory
    );
    expect(moved.directory).toBe(realpathSync(movedDirectory));
    await expect(runtime.nativeSessions.getSession('ses_external')).rejects.toMatchObject({
      reasonCode: 'session_not_found'
    });

    const stored = db
      .prepare('SELECT * FROM runtime_sessions WHERE native_session_id = ?')
      .get(session.nativeSessionId) as RuntimeSessionRow;
    expect(stored.state).toBe('ready');
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as { name: string }[];
    for (const table of tables) {
      expect(JSON.stringify(db.prepare(`SELECT * FROM "${table.name}"`).all())).not.toContain(
        SECRET
      );
    }

    await runtime.nativeSessions.dispose();
    expect(spawner.children.every((child) => child.killed)).toBe(true);
    db.close();
  });
});

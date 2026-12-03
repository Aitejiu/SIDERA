import { randomUUID } from 'node:crypto';
import { realpathSync, rmSync } from 'node:fs';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  RuntimeModuleError,
  createRuntimeModule,
  runtimeMigrations,
  type RuntimeAuthorizer,
  type RuntimeDatabase,
  type RuntimeExecutionRequest
} from '../src/index.js';
import {
  projectNativeTurnSnapshot
} from '../src/turn-snapshot.js';
import {
  CREDENTIAL_ID,
  FakeSpawner,
  SCOPE_ID,
  temporaryDirectory
} from './native-fixtures.js';
import {
  createExecutionNativeServer,
  type ExecutionFakeHooks,
  type PromptContext
} from './execution-fixtures.js';

const TEMP: string[] = [];
const MODEL = { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' };

afterEach(() => {
  for (const root of TEMP.splice(0)) rmSync(root, { recursive: true, force: true });
});

function settings(): RuntimeExecutionRequest['settings'] {
  return {
    roleRevision: 1,
    scopeId: SCOPE_ID,
    model: MODEL,
    instructions: [],
    skills: [],
    mcp: [],
    credentialIds: [CREDENTIAL_ID]
  };
}

interface Harness {
  readonly root: string;
  readonly db: Database.Database;
  readonly spawner: FakeSpawner;
  readonly server: ReturnType<typeof createExecutionNativeServer>;
  readonly diffCalls: URL[];
  readonly sessionReads: string[];
  readonly runtime: ReturnType<typeof createRuntimeModule>;
  readonly runtimeId: string;
  readonly executionId: string;
  readonly sessionId: string;
  readonly inputId: string;
  setDiff(value: unknown | Response): void;
  setDiffGate(gate: (() => Promise<void>) | undefined): void;
  setMessageGate(gate: (() => Promise<void>) | undefined): void;
  setInfoGate(gate: (() => Promise<void>) | undefined): void;
  setInfoVersion(version: string): void;
}

async function waitFor<T>(read: () => Promise<T | undefined | false>, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined && value !== false) return value;
    if (Date.now() >= deadline) throw new Error('condition not met');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function makeHarness(
  hooks: ExecutionFakeHooks = {},
  authorizer?: RuntimeAuthorizer,
  lifecycle: 'complete' | 'running' = 'complete',
  registeredVersion = '2.2.7'
): Promise<Harness> {
  const root = temporaryDirectory();
  TEMP.push(root);
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  const spawner = new FakeSpawner();
  const server = createExecutionNativeServer(root, spawner, hooks);
  let diffValue: unknown | Response = [];
  let diffGate: (() => Promise<void>) | undefined;
  let messageGate: (() => Promise<void>) | undefined;
  let infoGate: (() => Promise<void>) | undefined;
  let infoGateUsed = false;
  let infoVersion = registeredVersion;
  const diffCalls: URL[] = [];
  const sessionReads: string[] = [];
  const fetchImpl = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init.method ?? 'GET').toUpperCase();
    if (method === 'GET' && /^\/api\/session\/[^/]+$/.test(url.pathname)) {
      sessionReads.push(url.pathname);
    }
    if (method === 'GET' && /\/message\/[^/]+$/.test(url.pathname)) {
      await messageGate?.();
    }
    if (method === 'GET' && url.pathname.endsWith('/diff')) {
      diffCalls.push(url);
      await diffGate?.();
      return diffValue instanceof Response ? diffValue : Response.json({ data: diffValue });
    }
    if (
      method === 'GET' &&
      url.pathname === '/api/info' &&
      diffCalls.length === 1 &&
      !infoGateUsed
    ) {
      infoGateUsed = true;
      await infoGate?.();
    }
    if (method === 'GET' && url.pathname === '/api/info' && infoVersion !== '2.2.7') {
      const response = await server.fetchImpl(input, init);
      const body = (await response.json()) as Record<string, unknown>;
      return Response.json({ ...body, version: infoVersion });
    }
    return server.fetchImpl(input, init);
  };
  let next = 0;
  const runtime = createRuntimeModule({
    database: db as unknown as RuntimeDatabase,
    dataRoot: root,
    probeVersion: async () => `v${registeredVersion}`,
    secretReader: {
      async read(_context, credentialId) {
        return { credentialId, version: 1, value: 'fixture-secret' };
      }
    },
    authorizer: authorizer ?? new LocalOwnerRuntimeAuthorizer(),
    processSpawner: spawner,
    findFreePort: async () => spawner.nextPort(),
    fetchImpl,
    metadataPollIntervalMs: 1,
    idFactory: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`
  });
  const installation = await runtime.installations.register({
    executablePath: '/tmp/opencode-w12-turn-diff'
  });
  const receipt = await runtime.executions.start({
    operationId: randomUUID(),
    runtimeId: installation.runtimeId,
    workspaceDirectory: root,
    input: { text: 'turn diff fixture' },
    settings: settings()
  });
  if (receipt.executionId === undefined) throw new Error('execution was not accepted');
  if (lifecycle === 'complete') {
    await waitFor(async () => {
      const snapshot = await runtime.executions.observe(receipt.executionId!);
      return snapshot.state === 'succeeded' ? snapshot : undefined;
    });
  } else {
    await waitFor(async () => (server.prompts.length === 1 ? true : undefined));
  }
  sessionReads.length = 0;
  const row = db
    .prepare('SELECT native_session_id, native_input_id FROM runtime_executions WHERE execution_id = ?')
    .get(receipt.executionId) as { native_session_id: string; native_input_id: string };
  return {
    root,
    db,
    spawner,
    server,
    diffCalls,
    sessionReads,
    runtime,
    runtimeId: installation.runtimeId,
    executionId: receipt.executionId,
    sessionId: row.native_session_id,
    inputId: row.native_input_id,
    setDiff(value) {
      diffValue = value;
    },
    setDiffGate(gate) {
      diffGate = gate;
    },
    setMessageGate(gate) {
      messageGate = gate;
    },
    setInfoGate(gate) {
      infoGate = gate;
    },
    setInfoVersion(version) {
      infoVersion = version;
    }
  };
}

const DIFF = [
  {
    file: 'src/a.ts',
    patch: '@@ -1 +1 @@\n-old\n+new\nconst token = "sk-sentinel12345678";',
    additions: 1,
    deletions: 1,
    status: 'modified'
  },
  {
    file: '.env',
    patch: 'PASSWORD=sentinel-password',
    additions: 1,
    deletions: 0,
    status: 'added'
  }
];

describe('W12 native turn snapshot', () => {
  it('reads exactly one turn from the persisted native input and never spawns', async () => {
    const run = await makeHarness();
    run.setDiff(DIFF);
    const result = await run.runtime.executions.executionTurnSnapshot!(run.executionId);
    expect(result).toMatchObject({
      executionId: run.executionId,
      source: 'native-turn-snapshot',
      status: 'ready',
      more: false,
      truncated: false
    });
    if (result.status !== 'ready') throw new Error('expected ready');
    expect(result.files).toHaveLength(2);
    expect(result.files[0]).toMatchObject({
      file: 'src/a.ts',
      status: 'modified',
      additions: 1,
      deletions: 1,
      patchStatus: 'available'
    });
    expect(result.files[0]!.patch).not.toContain('sk-sentinel12345678');
    expect(result.files[0]!.patch).toContain('[REDACTED]');
    expect(result.files[1]).toMatchObject({
      file: '.env',
      patchStatus: 'omitted'
    });
    expect(result.files[1]!.patch).toBeUndefined();
    expect(run.diffCalls).toHaveLength(1);
    expect(run.diffCalls[0]!.searchParams.get('from')).toBe(run.inputId);
    expect([...run.diffCalls[0]!.searchParams.keys()]).toEqual(['from']);
    expect(run.spawner.count).toBe(1);
    expect(run.server.prompts).toHaveLength(1);
    await run.runtime.close();
  });

  it('honors authorization before any native read', async () => {
    let authorizedWorkspace: string | undefined;
    const denied: RuntimeAuthorizer = {
      authorize(action, context) {
        if (action === 'execution.turn-snapshot') {
          authorizedWorkspace = context.workspaceDirectory;
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'not authorized',
            'local_owner_required'
          );
        }
        new LocalOwnerRuntimeAuthorizer().authorize(action, context);
      }
    };
    const run = await makeHarness({}, denied);
    await expect(
      run.runtime.executions.executionTurnSnapshot!(run.executionId)
    ).rejects.toMatchObject({ reasonCode: 'local_owner_required' });
    expect(authorizedWorkspace).toBe(realpathSync(run.root));
    expect(run.diffCalls).toHaveLength(0);
    expect(run.sessionReads).toHaveLength(0);
    await run.runtime.close();
  });

  it('returns pending for a running turn without reading a snapshot', async () => {
    const run = await makeHarness(
      {
        onPrompt: (context) => {
          context.started();
        }
      },
      undefined,
      'running'
    );
    const result = await run.runtime.executions.executionTurnSnapshot!(run.executionId);
    expect(result).toMatchObject({ status: 'pending', reasonCode: 'turn_in_progress' });
    expect(run.diffCalls).toHaveLength(0);
    expect(run.sessionReads).toHaveLength(0);
    await run.runtime.close();
  });

  it('fails closed on missing native input and changed directories', async () => {
    const missing = await makeHarness();
    missing.db
      .prepare('UPDATE runtime_executions SET native_input_id = NULL WHERE execution_id = ?')
      .run(missing.executionId);
    expect(
      await missing.runtime.executions.executionTurnSnapshot!(missing.executionId)
    ).toMatchObject({ status: 'unavailable', reasonCode: 'native_input_missing' });
    expect(missing.diffCalls).toHaveLength(0);
    expect(missing.sessionReads).toHaveLength(0);
    await missing.runtime.close();

    const moved = await makeHarness();
    moved.db
      .prepare('UPDATE runtime_sessions SET directory = ? WHERE native_session_id = ?')
      .run(`${moved.root}-other`, moved.sessionId);
    expect(
      await moved.runtime.executions.executionTurnSnapshot!(moved.executionId)
    ).toMatchObject({ status: 'unavailable', reasonCode: 'directory_changed' });
    expect(moved.diffCalls).toHaveLength(0);
    expect(moved.sessionReads).toHaveLength(0);
    await moved.runtime.close();
  });

  it('returns unsupported for a non-OpenCode adapter before preparing a port', async () => {
    const run = await makeHarness();
    const preparation = run.db
      .prepare('SELECT preparation_id FROM runtime_executions WHERE execution_id = ?')
      .get(run.executionId) as { preparation_id: string };
    run.db
      .prepare('DELETE FROM runtime_preparations WHERE preparation_id = ?')
      .run(preparation.preparation_id);
    run.db
      .prepare('UPDATE runtime_installations SET kind = ? WHERE runtime_id = ?')
      .run('codex', run.runtimeId);
    const result = await run.runtime.executions.executionTurnSnapshot!(run.executionId);
    expect(result).toMatchObject({
      status: 'unsupported',
      reasonCode: 'native_adapter_unsupported'
    });
    expect(run.diffCalls).toHaveLength(0);
    expect(run.sessionReads).toHaveLength(0);
    await run.runtime.close();
  });

  it('stops at /api/info when the native version drifts', async () => {
    const run = await makeHarness();
    run.setInfoVersion('2.2.8');
    const result = await run.runtime.executions.executionTurnSnapshot!(run.executionId);
    expect(result).toMatchObject({
      status: 'unsupported',
      reasonCode: 'native_version_unsupported'
    });
    expect(run.diffCalls).toHaveLength(0);
    expect(run.sessionReads).toHaveLength(0);
    await run.runtime.close();
  });

  it('reads turn snapshots on a registered OpenCode 2.4.3 installation when /api/info matches', async () => {
    const run = await makeHarness({}, undefined, 'complete', '2.4.3');
    run.setDiff([
      {
        file: 'w14a-note.txt',
        status: 'added',
        additions: 1,
        deletions: 0,
        patch: '@@ -0,0 +1 @@\n+w14a-ok\n'
      }
    ]);
    const result = await run.runtime.executions.executionTurnSnapshot!(run.executionId);
    expect(result).toMatchObject({
      executionId: run.executionId,
      source: 'native-turn-snapshot',
      status: 'ready',
      files: [
        {
          file: 'w14a-note.txt',
          status: 'added',
          additions: 1,
          deletions: 0,
          patchStatus: 'available',
          patch: '@@ -0,0 +1 @@\n+w14a-ok\n'
        }
      ]
    });
    expect(run.diffCalls).toHaveLength(1);
    await run.runtime.close();
  });

  it('rejects non-2.x OpenCode versions such as 3.0.0 even when /api/info matches registration', async () => {
    const run = await makeHarness();
    run.db
      .prepare('UPDATE runtime_installations SET version = ? WHERE runtime_id = ?')
      .run('v3.0.0', run.runtimeId);
    run.setInfoVersion('3.0.0');
    const result = await run.runtime.executions.executionTurnSnapshot!(run.executionId);
    expect(result).toMatchObject({
      status: 'unsupported',
      reasonCode: 'native_version_unsupported'
    });
    expect(run.diffCalls).toHaveLength(0);
    expect(run.sessionReads).toHaveLength(0);
    await run.runtime.close();
  });

  it('does not read a diff after the original process is gone', async () => {
    const run = await makeHarness();
    run.spawner.children[0]!.exit(1, null);
    await waitFor(async () => (run.spawner.children[0]!.exited ? true : undefined));
    const result = await run.runtime.executions.executionTurnSnapshot!(run.executionId);
    expect(result).toMatchObject({
      status: 'unavailable',
      reasonCode: 'process_not_available'
    });
    expect(run.diffCalls).toHaveLength(0);
    expect(run.sessionReads).toHaveLength(0);
    await run.runtime.close();
  });

  it('fails closed when native idle is not after the original input', async () => {
    const run = await makeHarness();
    const session = run.server.sessions.get(run.sessionId)!;
    session.time = { created: session.time.created, updated: session.time.updated, idle: 1 };
    const result = await run.runtime.executions.executionTurnSnapshot!(run.executionId);
    expect(result).toMatchObject({
      status: 'unavailable',
      reasonCode: 'native_idle_unverified'
    });
    expect(run.diffCalls).toHaveLength(0);
    await run.runtime.close();
  });

  it('does not send a diff when a new claim arrives during message read', async () => {
    const run = await makeHarness();
    run.setDiff(DIFF);
    let release: (() => void) | undefined;
    run.setMessageGate(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        })
    );
    const pending = run.runtime.executions.executionTurnSnapshot!(run.executionId);
    await waitFor(async () => (release !== undefined ? true : undefined));
    run.db
      .prepare(
        'INSERT INTO runtime_session_claims (native_session_id, claim_id, kind, created_at) VALUES (?, ?, ?, ?)'
      )
      .run(run.sessionId, 'other-execution', 'execution', '2026-11-26T00:00:00.000Z');
    release?.();
    expect(await pending).toMatchObject({
      status: 'unavailable',
      reasonCode: 'session_busy'
    });
    expect(run.diffCalls).toHaveLength(0);
    await run.runtime.close();
  });

  it('discards a result if a later native turn advances idle during the diff', async () => {
    const run = await makeHarness();
    run.setDiff(DIFF);
    let release: (() => void) | undefined;
    run.setDiffGate(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        })
    );
    const pending = run.runtime.executions.executionTurnSnapshot!(run.executionId);
    await waitFor(async () => (run.diffCalls.length === 1 ? true : undefined));
    const session = run.server.sessions.get(run.sessionId)!;
    session.time = {
      ...session.time,
      idle: (session.time.idle ?? 0) + 1,
      updated: (session.time.updated ?? 0) + 1
    };
    release?.();
    expect(await pending).toMatchObject({
      status: 'unavailable',
      reasonCode: 'native_identity_unverified'
    });
    await run.runtime.close();
  });

  it('rejects a same-directory rebind that lands while the final info is in flight', async () => {
    const run = await makeHarness();
    run.setDiff(DIFF);
    let release: (() => void) | undefined;
    run.setInfoGate(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        })
    );
    const pending = run.runtime.executions.executionTurnSnapshot!(run.executionId);
    await waitFor(async () => (release !== undefined ? true : undefined));
    run.db
      .prepare('UPDATE runtime_sessions SET preparation_id = ? WHERE native_session_id = ?')
      .run('00000000-0000-4000-8000-000000000099', run.sessionId);
    release?.();
    expect(await pending).toMatchObject({
      status: 'unavailable',
      reasonCode: 'session_busy'
    });
    await run.runtime.close();
  });

  it('discards a result when the process generation changes during the final info', async () => {
    const run = await makeHarness();
    run.setDiff(DIFF);
    let release: (() => void) | undefined;
    run.setInfoGate(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        })
    );
    const pending = run.runtime.executions.executionTurnSnapshot!(run.executionId);
    await waitFor(async () => (release !== undefined ? true : undefined));
    run.spawner.children[0]!.exit(1, null);
    release?.();
    expect(await pending).toMatchObject({
      status: 'unavailable',
      reasonCode: 'native_identity_unverified'
    });
    await run.runtime.close();
  });

  it('discards a result if the recorded directory changes while the diff is in flight', async () => {
    const run = await makeHarness();
    run.setDiff(DIFF);
    let release: (() => void) | undefined;
    run.setDiffGate(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        })
    );
    const pending = run.runtime.executions.executionTurnSnapshot!(run.executionId);
    await waitFor(async () => (run.diffCalls.length === 1 ? true : undefined));
    run.db
      .prepare('UPDATE runtime_sessions SET directory = ? WHERE native_session_id = ?')
      .run(`${run.root}-late`, run.sessionId);
    release?.();
    expect(await pending).toMatchObject({
      status: 'unavailable',
      reasonCode: 'native_identity_unverified'
    });
    await run.runtime.close();
  });

  it('observes close while the diff is in flight and does not return files', async () => {
    const run = await makeHarness();
    run.setDiff(DIFF);
    let release: (() => void) | undefined;
    run.setDiffGate(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        })
    );
    const pending = run.runtime.executions.executionTurnSnapshot!(run.executionId);
    await waitFor(async () => (run.diffCalls.length === 1 ? true : undefined));
    const closing = run.runtime.close();
    release?.();
    expect(await pending).toMatchObject({
      status: 'unavailable',
      reasonCode: 'runtime_closed'
    });
    await closing;
  });

  it('rejects an oversized native body before parsing it', async () => {
    const run = await makeHarness();
    run.setDiff(new Response('x'.repeat(600 * 1024), { status: 200 }));
    const result = await run.runtime.executions.executionTurnSnapshot!(run.executionId);
    expect(result).toMatchObject({
      status: 'unavailable',
      reasonCode: 'native_response_too_large'
    });
    expect(run.diffCalls).toHaveLength(1);
    await run.runtime.close();
  });
});

describe('W12 turn snapshot projection limits', () => {
  it('caps files at 64 and marks more', () => {
    const data = Array.from({ length: 70 }, (_, index) => ({
      file: `src/file-${index}.ts`,
      patch: '',
      additions: 0,
      deletions: 0,
      status: 'modified'
    }));
    const parsed = projectNativeTurnSnapshot({ data });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.files).toHaveLength(64);
    expect(parsed.value.more).toBe(true);
  });

  it('bounds patches, preserves UTF-8 and redacts secrets before limiting', () => {
    const parsed = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/long.ts',
          patch: 'x'.repeat(40 * 1024),
          additions: 2,
          deletions: 1,
          status: 'modified'
        },
        {
          file: 'src/multi.ts',
          patch: '你'.repeat(20000),
          additions: 1,
          deletions: 0,
          status: 'added'
        },
        {
          file: 'src/token.ts',
          patch: 'const token = "sk-sentinel12345678";',
          additions: 1,
          deletions: 0,
          status: 'modified'
        }
      ]
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.truncated).toBe(true);
    expect(parsed.value.files[0]!.patchStatus).toBe('truncated');
    expect(Buffer.byteLength(parsed.value.files[0]!.patch ?? '', 'utf8')).toBeLessThanOrEqual(32 * 1024);
    expect(parsed.value.files[1]!.patch).not.toContain('\uFFFD');
    expect(parsed.value.files[2]!.patch).toContain('[REDACTED]');
    expect(parsed.value.files[2]!.patch).not.toContain('sk-sentinel12345678');
  });

  it('keeps a per-file native more flag out of the top-level file-list flag', () => {
    const parsed = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/one.ts',
          patch: 'x',
          additions: 1,
          deletions: 0,
          status: 'modified',
          more: true
        }
      ]
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.files[0]!.more).toBe(true);
    expect(parsed.value.more).toBe(false);
    expect(parsed.value.truncated).toBe(false);
  });

  it('stops including patches after the total patch budget', () => {
    const data = Array.from({ length: 10 }, (_, index) => ({
      file: `src/budget-${index}.ts`,
      patch: 'x'.repeat(32 * 1024),
      additions: 1,
      deletions: 0,
      status: 'modified'
    }));
    const parsed = projectNativeTurnSnapshot({ data });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.truncated).toBe(true);
    expect(parsed.value.files.filter((file) => file.patchStatus === 'available').length).toBe(8);
    expect(parsed.value.files.at(-1)!.patchStatus).toBe('omitted');
  });

  it('redacts quoted JSON secret keys, not only separator-style keys', () => {
    const parsed = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/config.ts',
          patch: '{\n  "password": "sentinel-json-password",\n  "token": "sentinel-json-token",\n  "note": "visible"\n}',
          additions: 3,
          deletions: 0,
          status: 'modified'
        }
      ]
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const patch = parsed.value.files[0]!.patch ?? '';
    expect(patch).toContain('[REDACTED]');
    expect(patch).toContain('visible');
    expect(patch).not.toContain('sentinel-json-password');
    expect(patch).not.toContain('sentinel-json-token');
    expect(JSON.stringify(parsed.value)).not.toContain('sentinel-json-password');
    expect(JSON.stringify(parsed.value)).not.toContain('sentinel-json-token');
  });

  it('redacts a quoted JSON secret whose value begins on the next diff line', () => {
    const parsed = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/cross-line.ts',
          patch: '@@ -1,2 +1,3 @@\n-  "password": "old",\n+  "password":\n+  "sentinel-cross-line-password",\n+  "note": "visible"',
          additions: 3,
          deletions: 1,
          status: 'modified'
        }
      ]
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const patch = parsed.value.files[0]!.patch ?? '';
    expect(patch).not.toContain('sentinel-cross-line-password');
    expect(patch).toContain('visible');
    expect(JSON.stringify(parsed.value)).not.toContain('sentinel-cross-line-password');
  });

  it('redacts both old and new values under a context-line sensitive key', () => {
    const parsed = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/context.ts',
          patch: '@@ -1,3 +1,3 @@\n   "password":\n-  "sentinel-old-context-password",\n+  "sentinel-new-context-password",\n   "note": "visible"',
          additions: 1,
          deletions: 1,
          status: 'modified'
        }
      ]
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const file = parsed.value.files[0]!;
    expect(file.patchStatus).toBe('available');
    expect(file.patch).not.toContain('sentinel-old-context-password');
    expect(file.patch).not.toContain('sentinel-new-context-password');
    expect(file.patch).toContain('visible');
    expect(JSON.stringify(parsed.value)).not.toContain('sentinel-old-context-password');
    expect(JSON.stringify(parsed.value)).not.toContain('sentinel-new-context-password');
  });

  it('waits through blank lines before redacting the complete scalar on each side', () => {
    const parsed = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/blank-boundary.ts',
          patch: '@@ -1,3 +1,4 @@\n   "password":\n-  "sentinel-old-main-value-boundary",\n+\n+  "sentinel-new-main-value-boundary",\n   "note": "visible-main-value-boundary"',
          additions: 2,
          deletions: 1,
          status: 'modified'
        }
      ]
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const serialized = JSON.stringify(parsed.value);
    expect(serialized.includes('sentinel-old-main-value-boundary')).toBe(false);
    expect(serialized.includes('sentinel-new-main-value-boundary')).toBe(false);
    expect(serialized.includes('visible-main-value-boundary')).toBe(true);
  });

  it('waits through a blank only on the new side before redacting its value', () => {
    const parsed = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/new-side-blank.ts',
          patch: '@@ -1,1 +1,3 @@\n+  "password":\n+\n+  "sentinel-new-side-blank-value-boundary"',
          additions: 3,
          deletions: 0,
          status: 'modified'
        }
      ]
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const serialized = JSON.stringify(parsed.value);
    expect(serialized.includes('sentinel-new-side-blank-value-boundary')).toBe(false);
  });

  it('omits a patch when a pending value is blank at EOF or starts a non-scalar', () => {
    const blankEof = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/blank-eof.ts',
          patch: '@@ -1,1 +1,2 @@\n   "token":\n+',
          additions: 1,
          deletions: 0,
          status: 'modified'
        }
      ]
    });
    expect(blankEof.ok).toBe(true);
    if (!blankEof.ok) return;
    expect(blankEof.value.files[0]!.patchStatus).toBe('omitted');
    expect(blankEof.value.files[0]!.patch).toBeUndefined();

    const composite = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/composite.ts',
          patch: '@@ -1,2 +1,4 @@\n   "password":\n-  "old",\n+  {\n+    "value": "sentinel-composite-value-boundary"',
          additions: 3,
          deletions: 0,
          status: 'modified'
        }
      ]
    });
    expect(composite.ok).toBe(true);
    if (!composite.ok) return;
    expect(composite.value.files[0]!.patchStatus).toBe('omitted');
    expect(JSON.stringify(composite.value)).not.toContain('sentinel-composite-value-boundary');

    const incomplete = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/incomplete.ts',
          patch: '@@ -1,2 +1,3 @@\n   "token":\n-  "old",\n+  "sentinel-incomplete-value-boundary\n+  tail"',
          additions: 1,
          deletions: 0,
          status: 'modified'
        }
      ]
    });
    expect(incomplete.ok).toBe(true);
    if (!incomplete.ok) return;
    expect(incomplete.value.files[0]!.patchStatus).toBe('omitted');
    expect(JSON.stringify(incomplete.value)).not.toContain('sentinel-incomplete-value-boundary');
  });

  it('redacts sensitive values on body lines that begin with @@ markers', () => {
    const parsed = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/body-header.ts',
          patch: '@@ -1,1 +1,1 @@\n+@@ "password": "sentinel-body-add",\n @@ "password": "sentinel-body-context",\n-@@ "password": "sentinel-body-delete",\n "note": "visible-body-header"',
          additions: 1,
          deletions: 1,
          status: 'modified'
        }
      ]
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const file = parsed.value.files[0]!;
    expect(file.patchStatus).toBe('available');
    expect(file.patch).not.toContain('sentinel-body-add');
    expect(file.patch).not.toContain('sentinel-body-context');
    expect(file.patch).not.toContain('sentinel-body-delete');
    expect(file.patch).toContain('visible-body-header');
  });

  it('omits a real hunk header whose trailing note contains a sensitive key', () => {
    const parsed = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/hunk-tail.ts',
          patch: '@@ -1 +1 @@ "password": "sentinel-hunk-tail"\n "note": "visible-hunk-tail"',
          additions: 1,
          deletions: 0,
          status: 'modified'
        }
      ]
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.files[0]!.patchStatus).toBe('omitted');
    expect(JSON.stringify(parsed.value).includes('sentinel-hunk-tail')).toBe(false);
  });

  it('omits split quoted-key and colon context lines instead of leaking the next value', () => {
    const cases = [
      '@@ -1,3 +1,3 @@\n  "password"\n  :\n  "sentinel-split-context-value"',
      '@@ -1,1 +1,3 @@\n+  "password"\n+  :\n+  "sentinel-split-new-value"'
    ];
    for (const patch of cases) {
      const parsed = projectNativeTurnSnapshot({
        data: [
          {
            file: 'src/split-key.ts',
            patch,
            additions: 2,
            deletions: 1,
            status: 'modified'
          }
        ]
      });
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) continue;
      expect(parsed.value.files[0]!.patchStatus).toBe('omitted');
      expect(parsed.value.files[0]!.patch).toBeUndefined();
      expect(JSON.stringify(parsed.value).includes('sentinel-split-context-value')).toBe(false);
      expect(JSON.stringify(parsed.value).includes('sentinel-split-new-value')).toBe(false);
    }
  });

  it('keeps an ordinary hunk header and safe context line visible', () => {
    const parsed = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/normal-hunk.ts',
          patch: '@@ -1,1 +1,1 @@\n "note": "visible-normal-hunk"',
          additions: 1,
          deletions: 0,
          status: 'modified'
        }
      ]
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.files[0]!.patchStatus).toBe('available');
    expect(parsed.value.files[0]!.patch).toContain('visible-normal-hunk');
  });

  it('confirms compact folded keys after { or , and omits the body', () => {
    const cases = [
      '@@ -1,1 +1,3 @@\n+{"password"\n+  : "sentinel-compact-brace-value"',
      '@@ -1,1 +1,3 @@\n+,"password"\n+  : "sentinel-compact-comma-value"'
    ];
    for (const patch of cases) {
      const parsed = projectNativeTurnSnapshot({
        data: [
          {
            file: 'src/compact-folded.ts',
            patch,
            additions: 2,
            deletions: 0,
            status: 'modified'
          }
        ]
      });
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) continue;
      expect(parsed.value.files[0]!.patchStatus).toBe('omitted');
      expect(parsed.value.files[0]!.patch).toBeUndefined();
      expect(JSON.stringify(parsed.value).includes('sentinel-compact-brace-value')).toBe(false);
      expect(JSON.stringify(parsed.value).includes('sentinel-compact-comma-value')).toBe(false);
    }
  });

  it('does not treat colon on the other side or ordinary quoted text as a folded key', () => {
    const otherSide = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/other-side-colon.ts',
          patch: '@@ -1,2 +1,2 @@\n+  "password"\n-  :\n+  "ordinary-value"',
          additions: 1,
          deletions: 1,
          status: 'modified'
        }
      ]
    });
    expect(otherSide.ok).toBe(true);
    if (!otherSide.ok) return;
    expect(otherSide.value.files[0]!.patchStatus).toBe('available');
    expect(otherSide.value.files[0]!.patch).toContain('ordinary-value');

    const assignment = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/assignment.ts',
          patch: '@@ -1,2 +1,2 @@\n const x = "password"\n const note = "visible-assignment"',
          additions: 1,
          deletions: 1,
          status: 'modified'
        }
      ]
    });
    expect(assignment.ok).toBe(true);
    if (!assignment.ok) return;
    expect(assignment.value.files[0]!.patchStatus).toBe('available');
    expect(assignment.value.files[0]!.patch).toContain('visible-assignment');

    const listLast = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/list-last.ts',
          patch: '@@ -1,2 +1,2 @@\n   "password"\n   "note": "visible-list-last"',
          additions: 1,
          deletions: 1,
          status: 'modified'
        }
      ]
    });
    expect(listLast.ok).toBe(true);
    if (!listLast.ok) return;
    expect(listLast.value.files[0]!.patchStatus).toBe('available');
    expect(listLast.value.files[0]!.patch).toContain('visible-list-last');
  });

  it('handles old-only and interleaved folded key candidates', () => {
    const oldOnly = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/old-only-folded.ts',
          patch: '@@ -1,3 +1,1 @@\n-  "password"\n+  "ordinary"\n  :\n-  "sentinel-old-only-folded"',
          additions: 1,
          deletions: 2,
          status: 'modified'
        }
      ]
    });
    expect(oldOnly.ok).toBe(true);
    if (!oldOnly.ok) return;
    expect(oldOnly.value.files[0]!.patchStatus).toBe('omitted');
    expect(JSON.stringify(oldOnly.value).includes('sentinel-old-only-folded')).toBe(false);
  });

  it('omits a shared-line old value when the new side folds a sensitive key', () => {
    const parsed = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/shared-old-value-new-key.json',
          patch:
            '@@ -1,4 +1,4 @@\n {\n-  "password":\n   "token"\n+  : "sentinel-shared-key-new"\n }',
          additions: 1,
          deletions: 1,
          status: 'modified'
        }
      ]
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.files[0]!.patchStatus).toBe('omitted');
    expect(parsed.value.files[0]!.patch).toBeUndefined();
    expect(JSON.stringify(parsed.value).includes('sentinel-shared-key-new')).toBe(false);
  });

  it('omits a shared-line new value when the old side folds a sensitive key', () => {
    const parsed = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/shared-new-value-old-key.json',
          patch:
            '@@ -1,4 +1,4 @@\n {\n+  "password":\n   "token"\n-  : "sentinel-shared-key-old"\n }',
          additions: 1,
          deletions: 1,
          status: 'modified'
        }
      ]
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.files[0]!.patchStatus).toBe('omitted');
    expect(parsed.value.files[0]!.patch).toBeUndefined();
    expect(JSON.stringify(parsed.value).includes('sentinel-shared-key-old')).toBe(false);
  });

  it('keeps a shared-line scalar redacted when the other side has no colon', () => {
    const parsed = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/shared-line-safe.json',
          patch:
            '@@ -1,4 +1,4 @@\n {\n-  "password":\n   "token"\n+  "note": "visible-shared-safe"\n }',
          additions: 1,
          deletions: 1,
          status: 'modified'
        }
      ]
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const file = parsed.value.files[0]!;
    expect(file.patchStatus).toBe('available');
    expect(file.patch).toContain('[REDACTED]');
    expect(file.patch).toContain('visible-shared-safe');
    expect(file.patch).not.toContain('"token"');
  });

  it('redacts a shared-line scalar observed by both sides and keeps the safe line', () => {
    const parsed = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/shared-both-scalar.json',
          patch:
            '@@ -1,2 +1,2 @@\n   "password": "sentinel-shared-both-scalar",\n   "note": "visible-shared-both"',
          additions: 1,
          deletions: 1,
          status: 'modified'
        }
      ]
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const file = parsed.value.files[0]!;
    expect(file.patchStatus).toBe('available');
    expect(file.patch).toContain('[REDACTED]');
    expect(file.patch).toContain('visible-shared-both');
    expect(JSON.stringify(parsed.value).includes('sentinel-shared-both-scalar')).toBe(false);
  });

  it('omits an object start on a sensitive key line', () => {
    const parsed = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/object-key-line.ts',
          patch: '@@ -1,1 +1,3 @@\n+  "password": {\n+    "value": "sentinel-object-key-line"',
          additions: 2,
          deletions: 0,
          status: 'modified'
        }
      ]
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.files[0]!.patchStatus).toBe('omitted');
    expect(JSON.stringify(parsed.value).includes('sentinel-object-key-line')).toBe(false);
  });

  it('omits an array start on a sensitive key line', () => {
    const parsed = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/array-key-line.ts',
          patch: '@@ -1,1 +1,3 @@\n+  "password": [\n+    "sentinel-array-key-line"',
          additions: 2,
          deletions: 0,
          status: 'modified'
        }
      ]
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.files[0]!.patchStatus).toBe('omitted');
    expect(JSON.stringify(parsed.value).includes('sentinel-array-key-line')).toBe(false);
  });

  it('omits a single-line composite value on a sensitive key line', () => {
    const parsed = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/inline-object-key-line.ts',
          patch: '@@ -1,1 +1,2 @@\n+  "password": {"value": "sentinel-inline-object-key-line"}',
          additions: 1,
          deletions: 0,
          status: 'modified'
        }
      ]
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.files[0]!.patchStatus).toBe('omitted');
    expect(JSON.stringify(parsed.value).includes('sentinel-inline-object-key-line')).toBe(false);
  });

  it('omits an incomplete scalar on a sensitive key line', () => {
    const parsed = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/incomplete-key-line.ts',
          patch: '@@ -1,1 +1,2 @@\n+  "password": "sentinel-unterminated-key-line',
          additions: 1,
          deletions: 0,
          status: 'modified'
        }
      ]
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.files[0]!.patchStatus).toBe('omitted');
    expect(JSON.stringify(parsed.value).includes('sentinel-unterminated-key-line')).toBe(false);
  });

  it('redacts a complete escaped same-line scalar and keeps a safe line', () => {
    const parsed = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/escaped-scalar.ts',
          patch: '@@ -1,2 +1,2 @@\n   "password": "sentinel-escaped\\"scalar",\n   "note": "visible-escaped-scalar"',
          additions: 1,
          deletions: 1,
          status: 'modified'
        }
      ]
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const file = parsed.value.files[0]!;
    expect(file.patchStatus).toBe('available');
    expect(file.patch).toContain('[REDACTED]');
    expect(file.patch).not.toContain('sentinel-escaped');
    expect(file.patch).toContain('visible-escaped-scalar');
  });

  it('omits a cross-line composite value without exposing its inner value', () => {
    const parsed = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/composite-only.ts',
          patch: '@@ -1,2 +1,4 @@\n   "password":\n-  "old",\n+  {\n+    "value": "sentinel-composite-only-value-boundary"',
          additions: 3,
          deletions: 0,
          status: 'modified'
        }
      ]
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.files[0]!.patchStatus).toBe('omitted');
    expect(JSON.stringify(parsed.value).includes('sentinel-composite-only-value-boundary')).toBe(false);
  });

  it('omits an incomplete cross-line scalar instead of clearing its pending side', () => {
    const parsed = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/incomplete-only.ts',
          patch: '@@ -1,2 +1,3 @@\n   "token":\n-  "old",\n+  "sentinel-incomplete-only-value-boundary\n+  tail"',
          additions: 1,
          deletions: 0,
          status: 'modified'
        }
      ]
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.files[0]!.patchStatus).toBe('omitted');
    expect(JSON.stringify(parsed.value).includes('sentinel-incomplete-only-value-boundary')).toBe(false);
  });

  it('keeps context-line old/new sentinels out of projected JSON as booleans', () => {
    const parsed = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/context-boolean.ts',
          patch: '@@ -1,3 +1,3 @@\n   "password":\n-  "sentinel-old-main-post-r3",\n+  "sentinel-new-main-post-r3",\n   "note": "visible-main-post-r3"',
          additions: 1,
          deletions: 1,
          status: 'modified'
        }
      ]
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const serialized = JSON.stringify(parsed.value);
    expect(serialized.includes('sentinel-old-main-post-r3')).toBe(false);
    expect(serialized.includes('sentinel-new-main-post-r3')).toBe(false);
    expect(serialized.includes('visible-main-post-r3')).toBe(true);
  });

  it('omits the whole patch when a pending cross-line value crosses a hunk or EOF', () => {
    const crossHunk = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/ambiguous.ts',
          patch: '@@ -1,2 +1,2 @@\n   "password":\n@@ -10,2 +10,2 @@\n+  "sentinel-cross-hunk",\n+  "note": "visible"',
          additions: 2,
          deletions: 0,
          status: 'modified'
        }
      ]
    });
    expect(crossHunk.ok).toBe(true);
    if (!crossHunk.ok) return;
    expect(crossHunk.value.files[0]!.patchStatus).toBe('omitted');
    expect(crossHunk.value.files[0]!.patch).toBeUndefined();
    expect(JSON.stringify(crossHunk.value)).not.toContain('sentinel-cross-hunk');

    const eof = projectNativeTurnSnapshot({
      data: [
        {
          file: 'src/eof.ts',
          patch: '@@ -1,1 +1,1 @@\n   "token":',
          additions: 0,
          deletions: 0,
          status: 'modified'
        }
      ]
    });
    expect(eof.ok).toBe(true);
    if (!eof.ok) return;
    expect(eof.value.files[0]!.patchStatus).toBe('omitted');
    expect(eof.value.files[0]!.patch).toBeUndefined();
  });

  it('rejects traversal/absolute paths and invalid counts instead of filling zero', () => {
    const parsed = projectNativeTurnSnapshot({
      data: [
        { file: '../secret.ts', patch: 'x', additions: 0, deletions: 0, status: 'modified' },
        { file: '/abs.ts', patch: 'x', additions: 0, deletions: 0, status: 'modified' },
        { file: 'src/bad.ts', patch: 'x', additions: -1, deletions: 0, status: 'modified' }
      ]
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.files).toHaveLength(0);
    expect(parsed.value.truncated).toBe(true);
  });
});

describe('OAR1-R3-01 post-downgrade live-process interrupt and reconcile reachability', () => {
  it('reaches the still-live original OpenCode process for interrupt and reconcile after installation downgrade while still rejecting new starts', async () => {
    const root = temporaryDirectory();
    TEMP.push(root);
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }

    const spawner = new FakeSpawner();
    let currentVersion = 'v2.2.7';
    let promptContext: PromptContext | undefined;
    let interruptRequests = 0;

    const server = createExecutionNativeServer(root, spawner, {
      onPrompt(context) {
        promptContext = context;
        context.started();
      },
      onInterrupt() {
        interruptRequests += 1;
        return true;
      }
    });

    let next = 0;
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: root,
      probeVersion: async () => currentVersion,
      secretReader: {
        async read(_context, credentialId) {
          return { credentialId, version: 1, value: 'fixture-secret' };
        }
      },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      processSpawner: spawner,
      findFreePort: async () => spawner.nextPort(),
      fetchImpl: server.fetchImpl,
      metadataPollIntervalMs: 1,
      idFactory: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`
    });

    try {
      const executablePath = '/tmp/opencode-oar1-r3-01';
      const installation = await runtime.installations.register({ executablePath });
      expect(installation.capabilities.execution).toMatchObject({ status: 'supported' });

      const started = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: installation.runtimeId,
        workspaceDirectory: root,
        input: { text: 'stay running across stream disconnect' },
        settings: settings()
      });
      expect(started.status).toBe('accepted');
      const executionId = started.executionId!;

      await waitFor(async () => {
        const snapshot = await runtime.executions.observe(executionId);
        return snapshot.state === 'running' ? snapshot : undefined;
      });
      expect(promptContext).toBeDefined();
      const spawnsBefore = spawner.count;
      expect(spawnsBefore).toBe(1);

      // Disconnect event stream before native execution finishes -> execution transitions to
      // unknown and evicts the cached active port, while the original managed process stays alive.
      server.closeSubscribers();
      await waitFor(async () => {
        const snapshot = await runtime.executions.observe(executionId);
        return snapshot.state === 'unknown' ? snapshot : undefined;
      });
      expect(spawner.children[0]?.exited).toBe(false);

      // Re-register the same executable path with a downgraded unsupported version.
      currentVersion = 'v1.17.0';
      const downgraded = await runtime.installations.register({ executablePath });
      expect(downgraded.runtimeId).toBe(installation.runtimeId);
      expect(downgraded.capabilities.execution).toMatchObject({
        status: 'unsupported',
        reasonCode: 'opencode_version_unsupported'
      });

      // 1) Public interrupt() must still reach the live original process with zero new spawns.
      const stopReceipt = await runtime.executions.interrupt(executionId, randomUUID());
      expect(stopReceipt.status).toBe('accepted');
      expect(interruptRequests).toBe(1);
      expect(spawner.count).toBe(spawnsBefore);

      // 2) Explicit read-only reconcile() must read terminal state from the live original process
      //    with zero new spawns.
      promptContext!.complete('interrupted');
      const reconciled = await runtime.executions.reconcile(executionId);
      expect(reconciled.state).toBe('interrupted');
      expect(spawner.count).toBe(spawnsBefore);

      // 3) New executions.start() on the downgraded installation must remain strictly rejected.
      const rejected = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: installation.runtimeId,
        workspaceDirectory: root,
        input: { text: 'must not start on downgraded runtime' },
        settings: settings()
      });
      expect(rejected).toMatchObject({
        status: 'rejected',
        reasonCode: 'opencode_version_unsupported'
      });
      expect(spawner.count).toBe(spawnsBefore);
    } finally {
      await runtime.close();
      db.close();
    }
  });
});

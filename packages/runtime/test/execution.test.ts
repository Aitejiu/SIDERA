import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  RuntimeModuleError,
  WORKBENCH_CONTRACT_VERSION,
  createRuntimeModule,
  runtimeMigrations,
  type RuntimeAuthorizer,
  type RuntimeDatabase,
  type RuntimeExecutionRequest,
  type RuntimeSecretReader
} from '../src/index.js';
import {
  CREDENTIAL_ID,
  FakeSpawner,
  SCOPE_ID,
  SECRET,
  temporaryDirectory,
  type FakeNativeHooks
} from './native-fixtures.js';
import {
  createExecutionNativeServer,
  type ExecutionFakeHooks
} from './execution-fixtures.js';
import { hash as nativeHash } from '../src/native-service.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const MODEL = { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' };

function database(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

function settings(overrides: Record<string, unknown> = {}) {
  return {
    roleRevision: 1,
    scopeId: SCOPE_ID,
    model: MODEL,
    instructions: ['Do the named test work.'],
    skills: [],
    mcp: [],
    credentialIds: [CREDENTIAL_ID],
    ...overrides
  } as RuntimeExecutionRequest['settings'];
}

interface Harness {
  readonly root: string;
  readonly db: Database.Database;
  readonly spawner: FakeSpawner;
  readonly server: ReturnType<typeof createExecutionNativeServer>;
  readonly runtime: ReturnType<typeof createRuntimeModule>;
  readonly secretReads: { count: number };
}

function harness(
  root: string,
  options: {
    readonly hooks?: FakeNativeHooks & ExecutionFakeHooks;
    readonly authorizer?: RuntimeAuthorizer;
    readonly maxActiveExecutions?: number;
    readonly streamReadyTimeoutMs?: number;
    readonly recoveryTimeoutMs?: number;
    readonly moveConfirmTimeoutMs?: number;
    readonly fetchImpl?: (input: string | URL, init?: RequestInit) => Promise<Response>;
    readonly probeVersion?: () => Promise<string>;
    readonly nativeVersion?: string;
    readonly nativeDataDirectory?: string;
  } = {}
): Harness {
  const db = database();
  const spawner = new FakeSpawner();
  const server = createExecutionNativeServer(root, spawner, options.hooks ?? {});
  const secretReads = { count: 0 };
  const secretReader: RuntimeSecretReader = {
    async read(_context, credentialId) {
      secretReads.count += 1;
      return { credentialId, version: 7, value: SECRET };
    }
  };
  const baseFetch = server.fetchImpl;
  const fetchImpl =
    options.fetchImpl ??
    (options.nativeVersion === undefined
      ? baseFetch
      : async (input: string | URL, init: RequestInit = {}) => {
          const response = await baseFetch(input, init);
          if (new URL(String(input)).pathname === '/api/info' && response.ok) {
            const info = (await response.clone().json()) as Record<string, unknown>;
            return Response.json({ ...info, version: options.nativeVersion });
          }
          return response;
        });
  let next = 0;
  const runtime = createRuntimeModule({
    database: db as unknown as RuntimeDatabase,
    dataRoot: root,
    probeVersion: options.probeVersion ?? (async () => 'v2.2.7'),
    secretReader,
    authorizer: options.authorizer ?? new LocalOwnerRuntimeAuthorizer(),
    processSpawner: spawner,
    findFreePort: async () => spawner.nextPort(),
    fetchImpl,
    metadataPollIntervalMs: 1,
    moveConfirmIntervalMs: 1,
    idFactory: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`,
    ...(options.maxActiveExecutions === undefined
      ? {}
      : { maxActiveExecutions: options.maxActiveExecutions }),
    ...(options.streamReadyTimeoutMs === undefined
      ? {}
      : { streamReadyTimeoutMs: options.streamReadyTimeoutMs }),
    ...(options.recoveryTimeoutMs === undefined
      ? {}
      : { recoveryTimeoutMs: options.recoveryTimeoutMs }),
    ...(options.moveConfirmTimeoutMs === undefined
      ? {}
      : { moveConfirmTimeoutMs: options.moveConfirmTimeoutMs }),
    ...(options.nativeDataDirectory === undefined
      ? {}
      : { nativeDataDirectory: options.nativeDataDirectory })
  });
  return { root, db, spawner, server, runtime, secretReads };
}

async function registered(run: Harness): Promise<string> {
  const installation = await run.runtime.installations.register({
    executablePath: '/tmp/opencode-w04b-exec'
  });
  return installation.runtimeId;
}

async function waitFor<T>(
  read: () => Promise<T | undefined | false>,
  timeoutMs = 4000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined && value !== false) return value;
    if (Date.now() >= deadline) throw new Error('condition not met before timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function operationId(): string {
  return randomUUID();
}

function exactSessionNotFound(sessionID: string, message: unknown = 'Session not found'): Response {
  return new Response(JSON.stringify({ _tag: 'SessionNotFoundError', sessionID, message }), {
    status: 404,
    headers: { 'content-type': 'application/json' }
  });
}

function secondRuntime(
  firstRun: Harness,
  root: string,
  options: {
    readonly recoveryTimeoutMs?: number;
    readonly authorizer?: RuntimeAuthorizer;
    readonly fetchImpl?: (input: string | URL, init?: RequestInit) => Promise<Response>;
  } = {}
) {
  let next = 0;
  return createRuntimeModule({
    database: firstRun.db as unknown as RuntimeDatabase,
    dataRoot: root,
    probeVersion: async () => 'v2.2.7',
    secretReader: {
      async read(_context, credentialId) {
        return { credentialId, version: 7, value: SECRET };
      }
    } satisfies RuntimeSecretReader,
    authorizer: options.authorizer ?? new LocalOwnerRuntimeAuthorizer(),
    processSpawner: firstRun.spawner,
    findFreePort: async () => firstRun.spawner.nextPort(),
    fetchImpl: options.fetchImpl ?? firstRun.server.fetchImpl,
    metadataPollIntervalMs: 1,
    moveConfirmIntervalMs: 1,
    recoveryTimeoutMs: options.recoveryTimeoutMs ?? 2000,
    idFactory: () => `00000000-0000-4000-a000-${String(++next).padStart(12, '0')}`
  });
}

function sessionReadBarrier(
  baseFetch: (input: string | URL, init?: RequestInit) => Promise<Response>,
  targetRead: number,
  failure?: Response
): {
  readonly fetchImpl: (input: string | URL, init?: RequestInit) => Promise<Response>;
  readonly reached: Promise<void>;
  readonly release: () => void;
} {
  let reads = 0;
  let reachedResolve: () => void = () => undefined;
  let releaseResolve: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => {
    reachedResolve = resolve;
  });
  const released = new Promise<void>((resolve) => {
    releaseResolve = resolve;
  });
  return {
    fetchImpl: async (input, init = {}) => {
      const url = new URL(String(input));
      const parts = url.pathname.split('/').filter(Boolean);
      const method = (init.method ?? 'GET').toUpperCase();
      if (
        method === 'GET' &&
        parts.length === 3 &&
        parts[0] === 'api' &&
        parts[1] === 'session'
      ) {
        reads += 1;
        if (reads === targetRead) {
          reachedResolve();
          await released;
          if (failure !== undefined) return failure;
        }
      }
      return baseFetch(input, init);
    },
    reached,
    release: releaseResolve
  };
}

function requestBarrier(
  baseFetch: (input: string | URL, init?: RequestInit) => Promise<Response>,
  match: (url: URL, method: string) => boolean,
  failure?: Response
): {
  readonly fetchImpl: (input: string | URL, init?: RequestInit) => Promise<Response>;
  readonly reached: Promise<void>;
  readonly release: () => void;
} {
  let blocked = false;
  let reachedResolve: () => void = () => undefined;
  let releaseResolve: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => {
    reachedResolve = resolve;
  });
  const released = new Promise<void>((resolve) => {
    releaseResolve = resolve;
  });
  return {
    fetchImpl: async (input, init = {}) => {
      const url = new URL(String(input));
      const method = (init.method ?? 'GET').toUpperCase();
      if (!blocked && match(url, method)) {
        blocked = true;
        reachedResolve();
        await released;
        if (failure !== undefined) return failure;
      }
      return baseFetch(input, init);
    },
    reached,
    release: releaseResolve
  };
}

async function start(
  run: Harness,
  runtimeId: string,
  input: RuntimeExecutionRequest['input'] = { text: 'hello' },
  extra: Partial<RuntimeExecutionRequest> = {}
) {
  return run.runtime.executions.start({
    operationId: operationId(),
    runtimeId,
    workspaceDirectory: run.root,
    input,
    settings: settings(),
    ...extra
  });
}

async function allEvents(run: Harness, executionId: string) {
  const events: Awaited<ReturnType<typeof run.runtime.executions.events>>['events'][number][] = [];
  let after = 0;
  for (;;) {
    const page = await run.runtime.executions.events(executionId, after, 100);
    events.push(...page.events);
    after = page.nextSequence;
    if (!page.hasMore) return events;
  }
}

describe('W04B persistent execution gateway', () => {
  it('returns operation_conflict before an image capability rejection for a reused id', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root);
    const runtimeId = await registered(run);
    const operationIdValue = operationId();
    const request = {
      operationId: operationIdValue,
      runtimeId,
      workspaceDirectory: run.root,
      input: { text: 'plain text first' },
      settings: settings()
    };
    await run.runtime.executions.start(request);
    const png = Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      Buffer.from('conflict')
    ]);
    const conflict = await run.runtime.executions.start({
      ...request,
      input: { text: '', images: [{ mimeType: 'image/png', data: png }] }
    });
    expect(conflict.status).toBe('rejected');
    expect(conflict.reasonCode).toBe('operation_conflict');
    expect(run.server.prompts).toHaveLength(1);
    await run.runtime.close();
  });

  it('rejects images for a non-Pi adapter before any Native prompt', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root);
    const runtimeId = await registered(run);
    const png = Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      Buffer.from('synthetic')
    ]);
    const receipt = await start(run, runtimeId, {
      text: '',
      images: [{ mimeType: 'image/png', data: png }]
    });
    expect(receipt.status).toBe('rejected');
    expect(receipt.reasonCode).toBe('image_input_unsupported');
    expect(run.server.prompts).toHaveLength(0);
    await run.runtime.close();
  });

  it('settles a non-Pi image rejection on an idle reused session and releases its claim', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root);
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'prime the session' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const promptsBefore = run.server.prompts.length;
    const png = Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      Buffer.from('idle-session')
    ]);
    const imageRequest: RuntimeExecutionRequest = {
      operationId: operationId(),
      runtimeId,
      workspaceDirectory: run.root,
      input: { text: '', images: [{ mimeType: 'image/png', data: png }] },
      settings: settings(),
      nativeSessionRef: first.nativeSessionRef!
    };
    const rejection = await run.runtime.executions.start(imageRequest);
    expect(rejection.status).toBe('rejected');
    expect(rejection.reasonCode).toBe('image_input_unsupported');
    expect(run.server.prompts).toHaveLength(promptsBefore);
    expect(run.spawner.count).toBe(1);
    const sessionId = first.nativeSessionRef!.sessionId;
    const claim = run.db
      .prepare('SELECT COUNT(*) AS count FROM runtime_session_claims WHERE native_session_id = ?')
      .get(sessionId) as { count: number };
    expect(claim.count).toBe(0);
    const replay = await run.runtime.executions.start(imageRequest);
    expect(replay).toEqual(rejection);
    expect(run.server.prompts).toHaveLength(promptsBefore);

    const next = await start(
      run,
      runtimeId,
      { text: 'text after rejection' },
      { nativeSessionRef: first.nativeSessionRef! }
    );
    expect(next.status).toBe('accepted');
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(next.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    expect(run.server.prompts).toHaveLength(promptsBefore + 1);
    expect(run.server.prompts.at(-1)?.body.text).toContain('text after rejection');
    await run.runtime.close();
  });

  it('uses ascending msg_ input ids, queue delivery and verifies Inbox identity', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root);
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'first ordered turn' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const second = await start(run, runtimeId, { text: 'second ordered turn' }, {
      nativeSessionRef: first.nativeSessionRef!
    });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(second.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    expect(run.server.prompts).toHaveLength(2);
    expect(run.server.prompts[0]?.body.id).toMatch(/^msg_[0-9A-Za-z]{26}$/);
    expect(run.server.prompts[1]?.body.id).toMatch(/^msg_[0-9A-Za-z]{26}$/);
    expect(String(run.server.prompts[1]?.body.id) > String(run.server.prompts[0]?.body.id)).toBe(true);
    expect(run.server.prompts.every((prompt) => prompt.body.delivery === 'queue')).toBe(true);
    expect(run.server.promptRejections).toEqual([]);
    await run.runtime.close();
  });

  it('keeps the original input intent when the Inbox response id differs', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        promptResponseId: () => `msg_${'Z'.repeat(26)}`
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'identity conflict' });
    expect(receipt.status).toBe('unknown');
    expect(receipt.reasonCode).toBe('prompt_identity_mismatch');
    const snapshot = await run.runtime.executions.observe(receipt.executionId!);
    expect(snapshot.state).toBe('unknown');
    expect(run.server.prompts).toHaveLength(1);
    const stored = run.db
      .prepare('SELECT native_input_id FROM runtime_executions WHERE execution_id = ?')
      .get(receipt.executionId!) as { native_input_id: string };
    expect(stored.native_input_id).toBe(run.server.prompts[0]?.body.id);
    expect(stored.native_input_id).not.toBe(`msg_${'Z'.repeat(26)}`);
    await run.runtime.close();
  });

  it('does not treat a completed tool-calls response as the turn terminal', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        onPrompt(context) {
          const message = context.assistantMessage({ finish: 'tool-calls' });
          context.addMessage(message);
          context.started();
          context.emit({
            type: 'session.text.started',
            data: { assistantMessageID: message.id, ordinal: 0 }
          });
          context.emit({
            type: 'session.text.ended',
            data: { assistantMessageID: message.id, ordinal: 0, text: 'intermediate' }
          });
        }
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'tool calls in flight' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'running' ? value : undefined;
    });
    const reconciled = await run.runtime.executions.reconcile(receipt.executionId!);
    expect(reconciled.state).toBe('running');
    expect(reconciled.reasonCode).toBe('tool_calls_in_progress');
    const sessionId = receipt.nativeSessionRef!.sessionId;
    run.server.emit(sessionId, {
      type: 'session.execution.succeeded',
      data: {},
      durable: { aggregateID: `session:${sessionId}`, seq: 2, version: 1 }
    });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    await run.runtime.close();
  });

  it('finds the original input beyond the first page and validates the latest assistant', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        }
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'pagination input' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'unknown' ? value : undefined;
    });
    const sessionId = receipt.nativeSessionRef!.sessionId;
    const session = run.server.sessions.get(sessionId)!;
    const base = Date.now() + 1;
    for (let index = 0; index < 120; index += 1) {
      const wrong = index === 119;
      run.server.seedMessage(sessionId, {
        id: `msg_paged_${index}`,
        type: 'assistant',
        time: { created: base + index, completed: base + index },
        agent: session.agent,
        model: wrong
          ? { ...session.model, variant: 'wrong-variant' }
          : session.model,
        content: [{ type: 'text', text: `page ${index}` }],
        finish: 'stop'
      });
    }
    session.time = { created: session.time?.created ?? 1, updated: Date.now(), idle: Date.now() };
    const reconciled = await run.runtime.executions.reconcile(receipt.executionId!);
    expect(reconciled.state).toBe('failed');
    expect(reconciled.reasonCode).toBe('route_mismatch');
    expect(run.server.prompts).toHaveLength(1);
    await run.runtime.close();
  });

  it('uses the verified idle interrupted outcome instead of a tool-calls response', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        }
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'interrupted later' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'unknown' ? value : undefined;
    });
    const sessionId = receipt.nativeSessionRef!.sessionId;
    const session = run.server.sessions.get(sessionId)!;
    run.server.seedMessage(sessionId, {
      id: 'msg_tool_calls_interrupted',
      type: 'assistant',
      time: { created: Date.now() + 1, completed: Date.now() + 1 },
      agent: session.agent,
      model: session.model,
      content: [{ type: 'tool', id: 'tc_interrupted' }],
      finish: 'tool-calls'
    });
    session.time = { created: session.time?.created ?? 1, updated: Date.now(), idle: Date.now() };
    session.outcome = 'interrupted';
    const reconciled = await run.runtime.executions.reconcile(receipt.executionId!);
    expect(reconciled.state).toBe('interrupted');
    expect(reconciled.reasonCode).toBe('reconciled_interrupted');
    await run.runtime.close();
  });

  it('rejects a later assistant route deviation without a second prompt', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        onPrompt(context) {
          const first = context.assistantMessage();
          context.addMessage(first);
          context.started();
          context.emit({
            type: 'session.text.started',
            data: { assistantMessageID: first.id, ordinal: 0 }
          });
          const second = context.assistantMessage({
            id: 'msg_wrong_second',
            model: { ...context.session.model, variant: 'wrong-variant' }
          });
          context.addMessage(second);
          context.emit({
            type: 'session.text.started',
            data: { assistantMessageID: second.id, ordinal: 0 }
          });
          context.complete('succeeded');
        }
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'route deviation' });
    const snapshot = await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'failed' ? value : undefined;
    });
    expect(snapshot.reasonCode).toBe('route_mismatch');
    expect(run.server.prompts).toHaveLength(1);
    await expect(
      run.runtime.executions.start({
        operationId: operationId(),
        runtimeId,
        workspaceDirectory: root,
        input: { text: 'blocked after mismatch' },
        settings: settings(),
        nativeSessionRef: receipt.nativeSessionRef!
      })
    ).rejects.toMatchObject({ reasonCode: 'session_route_mismatch' });
    await run.runtime.close();
  });

  it('rejects a wrong variant in reconcile after a matching assistant', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        }
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'reconcile routes' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'unknown' ? value : undefined;
    });
    const sessionId = receipt.nativeSessionRef!.sessionId;
    const session = run.server.sessions.get(sessionId)!;
    run.server.seedMessage(sessionId, {
      id: 'msg_route_ok',
      type: 'assistant',
      time: { created: Date.now() + 1, completed: Date.now() + 1 },
      agent: session.agent,
      model: session.model,
      content: [{ type: 'text', text: 'ok' }],
      finish: 'stop'
    });
    run.server.seedMessage(sessionId, {
      id: 'msg_route_bad',
      type: 'assistant',
      time: { created: Date.now() + 2, completed: Date.now() + 2 },
      agent: session.agent,
      model: { ...session.model, variant: 'wrong-variant' },
      content: [{ type: 'text', text: 'bad' }],
      finish: 'stop'
    });
    session.time = { created: session.time?.created ?? 1, updated: Date.now(), idle: Date.now() };
    const reconciled = await run.runtime.executions.reconcile(receipt.executionId!);
    expect(reconciled.state).toBe('failed');
    expect(reconciled.reasonCode).toBe('route_mismatch');
    await run.runtime.close();
  });

  it('rejects a first assistant with the wrong provider or model before any success', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        onPrompt(context) {
          const message = context.assistantMessage({
            model: {
              ...context.session.model,
              id: 'not-the-requested-model'
            }
          });
          context.addMessage(message);
          context.started();
          context.emit({
            type: 'session.text.started',
            data: { assistantMessageID: message.id, ordinal: 0 }
          });
          context.complete('succeeded');
        }
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'wrong first route' });
    const snapshot = await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'failed' ? value : undefined;
    });
    expect(snapshot.reasonCode).toBe('route_mismatch');
    expect(snapshot.reportedModel).toBeUndefined();
    expect(run.server.prompts).toHaveLength(1);
    await run.runtime.close();
  });

  it('treats a verified idle failed outcome as failed even with a tool-calls response', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        }
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'failed later' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'unknown' ? value : undefined;
    });
    const sessionId = receipt.nativeSessionRef!.sessionId;
    const session = run.server.sessions.get(sessionId)!;
    run.server.seedMessage(sessionId, {
      id: 'msg_tool_calls_failed',
      type: 'assistant',
      time: { created: Date.now() + 1, completed: Date.now() + 1 },
      agent: session.agent,
      model: session.model,
      content: [{ type: 'tool', id: 'tc_failed' }],
      finish: 'tool-calls'
    });
    session.time = { created: session.time?.created ?? 1, updated: Date.now(), idle: Date.now() };
    session.outcome = 'failed';
    const reconciled = await run.runtime.executions.reconcile(receipt.executionId!);
    expect(reconciled.state).toBe('failed');
    expect(reconciled.reasonCode).toBe('reconciled_failed');
    await run.runtime.close();
  });


  it('projects nested tool and approval secrets while preserving safe identity and status', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        onPrompt(context) {
          const message = context.assistantMessage();
          context.addMessage(message);
          context.started();
          context.emit({
            type: 'session.tool.called',
            data: {
              assistantMessageID: message.id,
              id: 'tc_redaction_1',
              input: {
                apiKey: 'sk-test-SENTINEL123456',
                accessToken: 'SENTINEL_ACCESS_TOKEN',
                refreshToken: 'SENTINEL_REFRESH_TOKEN',
                db_password: 'SENTINEL_DB_PASSWORD',
                request_headers: 'SENTINEL_REQUEST_HEADERS',
                nested: { authorization: 'Bearer SENTINEL_TOKEN' },
                safe: 'visible'
              },
              executed: true
            }
          });
          context.emit({
            type: 'session.tool.progress',
            data: {
              assistantMessageID: message.id,
              id: 'tc_redaction_1',
              metadata: { password: 'SENTINEL_PASSWORD', safe: 'visible' }
            }
          });
          context.emit({
            type: 'session.tool.success',
            data: {
              assistantMessageID: message.id,
              id: 'tc_redaction_1',
              content: [{ type: 'text', text: 'token=SENTINEL_TOKEN' }],
              metadata: { headers: { authorization: 'Bearer SENTINEL_TOKEN' } }
            }
          });
          const permission = {
            id: 'perm_redaction_1',
            sessionID: context.session.id,
            action: 'file.write',
            resources: ['notes.txt', 'token=SENTINEL_TOKEN'],
            message: 'password=SENTINEL_PASSWORD'
          };
          context.addPermission(permission);
          context.emit({ type: 'permission.asked', data: permission });
          context.complete('succeeded');
        }
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'redaction test' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const events = await allEvents(run, receipt.executionId!);
    const serialized = JSON.stringify(events);
    for (const sentinel of [
      'sk-test-SENTINEL123456',
      'SENTINEL_ACCESS_TOKEN',
      'SENTINEL_REFRESH_TOKEN',
      'SENTINEL_DB_PASSWORD',
      'SENTINEL_REQUEST_HEADERS',
      'SENTINEL_TOKEN',
      'SENTINEL_PASSWORD'
    ]) {
      expect(serialized).not.toContain(sentinel);
    }
    expect(serialized).toContain('tc_redaction_1');
    expect(serialized).toContain('"ok":true');
    expect(serialized).toContain('visible');
    expect(serialized).toContain('perm_redaction_1');
    const stored = run.db
      .prepare('SELECT data_json FROM runtime_execution_events WHERE execution_id = ?')
      .all(receipt.executionId!) as Array<{ data_json: string }>;
    for (const row of stored) {
      for (const sentinel of [
        'sk-test-SENTINEL123456',
        'SENTINEL_ACCESS_TOKEN',
        'SENTINEL_REFRESH_TOKEN',
        'SENTINEL_DB_PASSWORD',
        'SENTINEL_REQUEST_HEADERS',
        'SENTINEL_TOKEN',
        'SENTINEL_PASSWORD'
      ]) {
        expect(row.data_json).not.toContain(sentinel);
      }
    }
    await run.runtime.close();
  });

  it('does not prompt until a parsed server.connected event arrives', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      streamReadyTimeoutMs: 50,
      hooks: { suppressConnected: true }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'no connected' });
    expect(receipt.status).toBe('unknown');
    expect(receipt.reasonCode).toBe('event_stream_not_ready');
    expect(run.server.prompts).toHaveLength(0);
    const snapshot = await run.runtime.executions.observe(receipt.executionId!);
    expect(snapshot.state).toBe('unknown');
    expect(snapshot.reasonCode).toBe('event_stream_not_ready');
    await run.runtime.close();
  });

  it('ignores a same-millisecond old terminal and keeps the current turn event', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        onPrompt(context) {
          context.emit({
            type: 'session.execution.succeeded',
            created: Date.now(),
            data: {},
            durable: {
              aggregateID: `session:${context.session.id}`,
              seq: 1,
              version: 1
            }
          });
          context.started();
          context.emit({
            id: 'evt_current_delta',
            type: 'session.text.delta',
            data: { assistantMessageID: 'msg_current', ordinal: 0, delta: 'current' }
          });
          context.complete('succeeded');
        }
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'old terminal' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const events = await allEvents(run, receipt.executionId!);
    expect(events.filter((event) => event.kind === 'terminal')).toHaveLength(1);
    expect(events.some((event) => event.data.delta === 'current')).toBe(true);
    await run.runtime.close();
  });

  it('rejects terminal events without the current session identity or durable boundary', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        onPrompt(context) {
          context.started();
        }
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'foreign terminal' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'running' ? value : undefined;
    });
    run.server.emitRaw({
      type: 'session.execution.succeeded',
      data: {},
      durable: { aggregateID: `session:${receipt.nativeSessionRef!.sessionId}`, seq: 2, version: 1 }
    });
    run.server.emit('another-session', {
      type: 'session.execution.succeeded',
      data: {},
      durable: { aggregateID: 'session:another', seq: 2, version: 1 }
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await run.runtime.executions.observe(receipt.executionId!)).state).toBe('running');
    run.server.emit(receipt.nativeSessionRef!.sessionId, {
      type: 'session.execution.succeeded',
      data: {},
      durable: {
        aggregateID: `session:${receipt.nativeSessionRef!.sessionId}`,
        seq: 2,
        version: 1
      }
    });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    await run.runtime.close();
  });

  it('keeps start pending until Inbox acceptance and only starts running on native started', async () => {
    let releasePrompt: (() => void) | undefined;
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        beforePrompt(session, body) {
          return new Promise((resolve) => {
            releasePrompt = () =>
              resolve(
                Response.json({
                  data: {
                    id: body.id,
                    sessionID: session.id,
                    time: { created: Date.now() },
                    type: 'user',
                    payload: { text: body.text },
                    delivery: 'queue'
                  }
                })
              );
          });
        }
      }
    });
    const runtimeId = await registered(run);
    const operation = operationId();
    const starting = run.runtime.executions.start({
      operationId: operation,
      runtimeId,
      workspaceDirectory: root,
      input: { text: 'accepted then started' },
      settings: settings()
    });
    await waitFor(async () => (run.server.prompts.length === 1 ? true : undefined));
    const pending = await run.runtime.executions.getOperation(operation);
    expect(pending.status).toBe('unknown');
    const executionId = pending.executionId!;
    releasePrompt?.();
    const receipt = await starting;
    expect(receipt.status).toBe('accepted');
    const waiting = await run.runtime.executions.observe(executionId);
    expect(waiting.state).toBe('waiting');
    expect(waiting.reasonCode).toBe('native_inbox_accepted');
    run.server.emit(receipt.nativeSessionRef!.sessionId, {
      type: 'session.execution.started',
      data: {},
      durable: {
        aggregateID: `session:${receipt.nativeSessionRef!.sessionId}`,
        seq: 1,
        version: 1
      }
    });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(executionId);
      return value.state === 'running' ? value : undefined;
    });
    await run.runtime.close();
  });

  it('accepts a matching Claude model report without an echoed effort', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        onPrompt(context) {
          const session = context.session;
          context.addMessage({
            id: 'msg_claude_effort_missing',
            sessionID: session.id,
            type: 'assistant',
            time: { created: Date.now(), completed: Date.now() },
            agent: session.agent,
            model: { providerID: session.model.providerID, id: session.model.id },
            content: [{ type: 'text', text: 'claude effort omitted' }],
            finish: 'stop'
          });
          context.started();
          context.complete('succeeded');
        }
      }
    });
    const runtimeId = await registered(run);
    await run.runtime.nativeSessions.prepare({
      runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: run.root,
      settings: settings()
    });
    run.db
      .prepare("UPDATE runtime_installations SET kind = 'claude' WHERE runtime_id = ?")
      .run(runtimeId);
    const receipt = await start(run, runtimeId, { text: 'claude route' });
    const snapshot = await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    expect(snapshot.reasonCode).toBe('native_succeeded');
    expect(snapshot.reportedModel).toEqual({
      providerId: MODEL.providerId,
      modelId: MODEL.modelId
    });
    await run.runtime.close();
  });

  it('keeps configured model evidence out of reportedModel when Native reports no model', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        onPrompt(context) {
          const message = context.assistantMessage({ modelSource: 'configured' });
          context.addMessage(message);
          context.started();
          context.emit({
            type: 'session.text.started',
            data: { assistantMessageID: message.id, ordinal: 0 }
          });
          context.complete('succeeded');
        }
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'configured evidence only' });
    const snapshot = await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    expect(snapshot.requestedModel).toEqual(MODEL);
    expect(snapshot.reportedModel).toBeUndefined();
    await run.runtime.close();
  });

  it('persists the operation, native input and events, then reports the real model', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root);
    const runtimeId = await registered(run);

    const receipt = await start(run, runtimeId);
    expect(receipt.status).toBe('accepted');
    expect(receipt.executionId).toBeDefined();
    expect(receipt.nativeSessionRef?.sessionId.startsWith('ses_')).toBe(true);

    const snapshot = await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    expect(snapshot.requestedModel).toEqual(MODEL);
    expect(snapshot.reportedModel).toEqual(MODEL);
    expect(snapshot.nativeSessionRef).toEqual(receipt.nativeSessionRef);
    expect(snapshot.reasonCode).toBe('native_succeeded');

    const stored = run.db
      .prepare('SELECT * FROM runtime_executions WHERE execution_id = ?')
      .get(receipt.executionId!) as Record<string, unknown>;
    expect(stored.native_input_id).toBe(run.server.prompts[0]?.body.id);
    expect(stored.preparation_id).toBeTruthy();
    expect(stored.operation_id).toBe(receipt.operationId);
    expect(
      (run.db.prepare('SELECT * FROM runtime_operations WHERE operation_id = ?').get(receipt.operationId) as Record<string, unknown>)
        .receipt_json
    ).toContain('"accepted"');

    expect(run.server.prompts).toHaveLength(1);
    expect(run.secretReads.count).toBe(1);

    const events = await allEvents(run, receipt.executionId!);
    expect(events.map((event) => event.sequence)).toEqual(
      Array.from({ length: events.length }, (_, index) => index + 1)
    );
    expect(events.some((event) => event.kind === 'reply.delta')).toBe(true);
    const terminal = events.filter((event) => event.kind === 'terminal');
    expect(terminal).toHaveLength(1);
    expect(terminal[0]?.data.outcome).toBe('succeeded');
    expect(snapshot.lastEventSequence).toBe(events[events.length - 1]?.sequence);

    expect(await run.runtime.executions.getOperation(receipt.operationId)).toEqual(receipt);
  });

  it('returns the original receipt for an identical operation and rejects a changed payload', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root);
    const runtimeId = await registered(run);
    const operation = operationId();
    const request = {
      operationId: operation,
      runtimeId,
      workspaceDirectory: root,
      input: { text: 'same' },
      settings: settings()
    };
    const first = await run.runtime.executions.start(request);
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const second = await run.runtime.executions.start(request);
    expect(second).toEqual(first);
    expect(run.server.prompts).toHaveLength(1);

    const changed = await run.runtime.executions.start({
      ...request,
      input: { text: 'different' }
    });
    expect(changed.status).toBe('rejected');
    expect(changed.reasonCode).toBe('operation_conflict');
    expect(changed.executionId).toBeUndefined();
    expect(run.server.prompts).toHaveLength(1);
  });

  it('rejects a second turn on the same Session and enforces installation capacity', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      maxActiveExecutions: 1,
      hooks: {
        onPrompt(context) {
          const permission = {
            id: 'perm_waiting',
            sessionID: context.session.id,
            action: 'file.write',
            resources: ['notes.txt']
          };
          context.addPermission(permission);
          context.emit({ type: 'permission.asked', data: permission });
        }
      }
    });
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId);
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'waiting' || value.state === 'running' ? value : undefined;
    });

    const sameSession = await start(run, runtimeId, { text: 'second turn' }, {
      nativeSessionRef: first.nativeSessionRef!
    });
    expect(sameSession.status).toBe('busy');
    expect(sameSession.reasonCode).toBe('session_busy');

    const otherSession = await start(run, runtimeId, { text: 'parallel' });
    expect(otherSession.status).toBe('busy');
    expect(otherSession.reasonCode).toBe('runtime_capacity');
    expect(run.server.prompts).toHaveLength(1);
    await run.runtime.close();
    await run.runtime.close();
    const closed = run.db
      .prepare('SELECT state, reason_code FROM runtime_executions WHERE execution_id = ?')
      .get(first.executionId!) as { state: string; reason_code: string };
    expect(closed).toEqual({ state: 'unknown', reason_code: 'runtime_closed' });
  });

  it('keeps an unknown prompt outcome and reconciles it without re-prompting', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        beforePrompt(_session, _body) {
          return 'throw';
        }
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'lost response' });
    expect(receipt.status).toBe('unknown');
    expect(receipt.nativeSessionRef).toBeDefined();
    const unknown = await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'unknown' ? value : undefined;
    });
    expect(unknown.reasonCode).toBe('prompt_dispatch_unknown');
    expect(run.server.prompts).toHaveLength(1);
    expect(await run.runtime.executions.getOperation(receipt.operationId)).toEqual(receipt);
    const busy = await start(run, runtimeId, { text: 'must wait for reconcile' }, {
      nativeSessionRef: receipt.nativeSessionRef!
    });
    expect(busy.status).toBe('busy');
    expect(busy.reasonCode).toBe('session_busy');

    const sessionId = receipt.nativeSessionRef!.sessionId;
    const session = run.server.sessions.get(sessionId)!;
    run.server.seedMessage(sessionId, {
      id: 'msg_reconciled_assistant',
      type: 'assistant',
      time: { created: Date.now(), completed: Date.now() },
      agent: session.agent,
      model: session.model,
      content: [{ type: 'text', text: 'observed later' }],
      finish: 'stop'
    });
    session.time = { created: session.time?.created ?? 1, updated: Date.now(), idle: Date.now() };
    const reconciled = await run.runtime.executions.reconcile(receipt.executionId!);
    expect(reconciled.state).toBe('succeeded');
    expect(reconciled.reportedModel).toEqual(MODEL);
    expect(run.server.prompts).toHaveLength(1);
    await run.runtime.close();
  });

  it('ignores old terminal events and deduplicates native event ids', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        onPrompt(context) {
          context.emit({
            id: 'evt_old_terminal',
            type: 'session.execution.succeeded',
            created: Date.now() - 60_000,
            data: {}
          });
          context.emit({
            id: 'evt_duplicate',
            type: 'session.text.delta',
            data: { assistantMessageID: 'msg_dup', ordinal: 0, delta: 'only once' }
          });
          context.emit({
            id: 'evt_duplicate',
            type: 'session.text.delta',
            data: { assistantMessageID: 'msg_dup', ordinal: 0, delta: 'only once' }
          });
          context.complete('succeeded');
        }
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId);
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const events = await allEvents(run, receipt.executionId!);
    expect(events.filter((event) => event.kind === 'reply.delta')).toHaveLength(1);
    expect(events.filter((event) => event.kind === 'terminal')).toHaveLength(1);
    expect(events.some((event) => event.data.delta === 'only once')).toBe(true);
    expect(events.some((event) => event.kind === 'reply.delta' && event.data.assistantMessageId === 'msg_dup')).toBe(true);
    await run.runtime.close();
  });

  it('continues an owned Session and rebinds the route after resolved settings change', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root);
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'first turn' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const second = await start(run, runtimeId, { text: 'second turn' }, {
      nativeSessionRef: first.nativeSessionRef!
    });
    expect(second.status).toBe('accepted');
    expect(second.nativeSessionRef).toEqual(first.nativeSessionRef);
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(second.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    expect(run.server.prompts).toHaveLength(2);
    expect(run.spawner.count).toBe(1);

    const changedSettings = settings({
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.2-pro', variant: 'max' },
      instructions: ['Use the revised role instructions.']
    });
    const third = await run.runtime.executions.start({
      operationId: operationId(),
      runtimeId,
      workspaceDirectory: root,
      input: { text: 'third turn' },
      settings: changedSettings,
      nativeSessionRef: first.nativeSessionRef!
    });
    expect(third.status).toBe('accepted');
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(third.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    expect(run.server.prompts).toHaveLength(3);
    const session = run.server.sessions.get(first.nativeSessionRef!.sessionId)!;
    expect(session.model).toMatchObject({ id: 'deepseek-v4.2-pro', variant: 'max' });
    const stored = run.db
      .prepare('SELECT * FROM runtime_sessions WHERE native_session_id = ?')
      .get(first.nativeSessionRef!.sessionId) as Record<string, unknown>;
    expect(JSON.parse(String(stored.model_json))).toMatchObject({
      modelId: 'deepseek-v4.2-pro',
      variant: 'max'
    });
    await run.runtime.close();
  });

  it('rebinds a native_current owned Session with the real providerId after moving directories', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const subA = path.join(root, 'sub-a');
    const nativeDataDir = path.join(root, 'native-data');
    mkdirSync(subA, { recursive: true });
    mkdirSync(path.join(nativeDataDir, 'opencode'), { recursive: true });
    writeFileSync(path.join(nativeDataDir, 'opencode', 'opencode.db'), '');

    const switchedModels: Array<Record<string, unknown>> = [];
    const nativeModelEntry = {
      providerID: 'opencode-go',
      id: 'deepseek-v4.1-flash',
      modelID: 'deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash',
      status: 'active',
      enabled: true,
      variants: []
    };
    const run = harness(root, {
      nativeDataDirectory: nativeDataDir,
      probeVersion: async () => 'v2.4.3',
      nativeVersion: '2.4.3',
      hooks: {
        providers: () => [
          {
            id: 'opencode-go',
            canonical: 'opencode-go',
            name: 'OpenCode Go',
            activation: 'enabled'
          }
        ],
        models: () => [nativeModelEntry],
        defaultModel: () => nativeModelEntry
      }
    });
    const baseFetch = run.server.fetchImpl;
    const runtimeWithSpy = createRuntimeModule({
      database: run.db as unknown as RuntimeDatabase,
      dataRoot: root,
      nativeDataDirectory: nativeDataDir,
      probeVersion: async () => 'v2.4.3',
      secretReader: {
        async read() {
          run.secretReads.count += 1;
          throw new Error('native_current must not read Workbench credentials');
        }
      },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      processSpawner: run.spawner,
      findFreePort: async () => run.spawner.nextPort(),
      fetchImpl: async (input, init = {}) => {
        const url = new URL(String(input));
        const method = (init.method ?? 'GET').toUpperCase();
        const portIndex = Number(url.port) - run.spawner.portBase;
        const envForPort = run.spawner.envs[portIndex];
        const configPath = envForPort?.XDG_CONFIG_HOME
          ? path.join(envForPort.XDG_CONFIG_HOME, 'opencode', 'opencode.jsonc')
          : undefined;
        if (method === 'GET' && url.pathname === '/api/config' && configPath !== undefined) {
          const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
          return Response.json([{ type: 'document', path: configPath, info: config }]);
        }
        if (method === 'GET' && url.pathname === '/api/agent' && configPath !== undefined) {
          const config = JSON.parse(readFileSync(configPath, 'utf8')) as {
            agents?: Record<string, { mode?: string; system?: string; model?: { providerID: string; model: string; variant?: string } }>;
          };
          const agentId = Object.keys(config.agents ?? {})[0]!;
          const agent = config.agents![agentId]!;
          return Response.json({
            location: { directory: url.searchParams.get('directory') ?? root },
            data: [
              {
                id: agentId,
                name: agentId,
                mode: agent.mode,
                system: agent.system,
                ...(agent.model === undefined
                  ? {}
                  : {
                      model: {
                        providerID: agent.model.providerID,
                        id: agent.model.model,
                        ...(agent.model.variant === undefined ? {} : { variant: agent.model.variant })
                      }
                    }),
                hidden: false
              }
            ]
          });
        }
        if (method === 'POST' && /^\/api\/session\/[^/]+\/model$/.test(url.pathname)) {
          const parsed = JSON.parse(String(init.body ?? '{}')) as { model?: Record<string, unknown> };
          if (parsed.model) switchedModels.push(parsed.model);
        }
        const response = await baseFetch(input, init);
        if (url.pathname === '/api/info' && response.ok) {
          const info = (await response.clone().json()) as Record<string, unknown>;
          return Response.json({ ...info, version: '2.4.3' });
        }
        return response;
      },
      metadataPollIntervalMs: 1,
      moveConfirmIntervalMs: 1
    });
    await run.runtime.close();

    const installation = await runtimeWithSpy.installations.register({
      executablePath: '/tmp/opencode-w14a-native-rebind'
    });
    const nativeSettings = settings({
      authSource: 'native_current',
      credentialIds: [],
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' }
    });
    const first = await runtimeWithSpy.executions.start({
      operationId: operationId(),
      runtimeId: installation.runtimeId,
      workspaceDirectory: root,
      input: { text: 'turn 1 in root' },
      settings: nativeSettings
    });
    expect(first.status).toBe('accepted');
    await waitFor(async () => {
      const value = await runtimeWithSpy.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });

    await runtimeWithSpy.executions.moveSession(first.nativeSessionRef!, subA);

    const second = await runtimeWithSpy.executions.start({
      operationId: operationId(),
      runtimeId: installation.runtimeId,
      workspaceDirectory: subA,
      input: { text: 'turn 2 in sub-a' },
      settings: settings({
        authSource: 'native_current',
        credentialIds: [],
        roleRevision: 2,
        instructions: ['Updated native_current instructions in sub-a.'],
        model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' }
      }),
      nativeSessionRef: first.nativeSessionRef!
    });
    expect(second.status).toBe('accepted');
    const secondFinal = await waitFor(async () => {
      const value = await runtimeWithSpy.executions.observe(second.executionId!);
      return value.state === 'succeeded' || value.state === 'failed' || value.state === 'unknown'
        ? value
        : undefined;
    });
    expect(secondFinal.state).toBe('succeeded');
    expect(switchedModels).toHaveLength(1);
    expect(switchedModels[0]).toMatchObject({
      providerID: 'opencode-go',
      id: 'deepseek-v4.1-flash'
    });
    expect(String(switchedModels[0]?.providerID ?? '')).not.toMatch(/^wb-/);
    expect(run.secretReads.count).toBe(0);
    expect(run.server.prompts).toHaveLength(2);
    const session = run.server.sessions.get(first.nativeSessionRef!.sessionId)!;
    expect(session.model).toMatchObject({
      providerID: 'opencode-go',
      id: 'deepseek-v4.1-flash'
    });
    await runtimeWithSpy.close();
  });

  it('classifies an exact pre-prompt SessionNotFoundError as session_resume_not_found', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let missing = false;
    let targetSessionId = '';
    let sessionGets = 0;
    const run = harness(root, {
      hooks: {
        beforeSessionGet(session) {
          if (missing && session?.id === targetSessionId) {
            sessionGets += 1;
            return exactSessionNotFound(targetSessionId);
          }
          return undefined;
        }
      }
    });
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'first turn' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const oldSession = run.db
      .prepare('SELECT * FROM runtime_sessions WHERE native_session_id = ?')
      .get(first.nativeSessionRef!.sessionId);
    const oldEvents = await allEvents(run, first.executionId!);
    const oldPrompts = run.server.prompts.length;
    const oldPosts = run.server.posts;
    const oldMoves = run.server.moves;
    const oldSpawns = run.spawner.count;
    const oldRequestCount = run.server.requests.length;

    missing = true;
    targetSessionId = first.nativeSessionRef!.sessionId;
    run.db
      .prepare(
        `INSERT INTO runtime_session_claims
         (native_session_id, claim_id, kind, created_at) VALUES (?, ?, 'execution', ?)`
      )
      .run('ses_foreign_claim', 'foreign-execution', new Date().toISOString());
    const operation = operationId();
    const request = {
      operationId: operation,
      runtimeId,
      workspaceDirectory: root,
      input: { text: 'second turn must not be sent' },
      settings: settings(),
      nativeSessionRef: first.nativeSessionRef!
    };
    const failed = await run.runtime.executions.start(request);

    expect(sessionGets).toBe(1);
    expect(run.server.prompts).toHaveLength(oldPrompts);
    expect(run.server.posts).toBe(oldPosts);
    expect(run.server.moves).toBe(oldMoves);
    expect(run.spawner.count).toBe(oldSpawns);
    const newRequests = run.server.requests.slice(oldRequestCount);
    expect(newRequests.filter((request) => request.includes('/api/session/'))).toEqual([
      `GET /api/session/${targetSessionId}`
    ]);
    expect(
      newRequests.filter(
        (request) =>
          /^(?:POST|PATCH) \/api\/session(?:\/|$)/.test(request) ||
          /\/inbox$/.test(request) ||
          /\/prompt$/.test(request)
      )
    ).toEqual([]);

    expect(failed).toMatchObject({
      status: 'rejected',
      reasonCode: 'session_resume_not_found',
      executionId: expect.any(String),
      nativeSessionRef: first.nativeSessionRef
    });
    expect(failed.executionId).not.toBe(first.executionId);
    expect(
      run.db
        .prepare(
          `SELECT state, reason_code, claim_active, native_input_id
           FROM runtime_executions WHERE execution_id = ?`
        )
        .get(failed.executionId!)
    ).toMatchObject({
      state: 'failed',
      reason_code: 'session_resume_not_found',
      claim_active: 0,
      native_input_id: null
    });
    expect(
      run.db
        .prepare('SELECT * FROM runtime_sessions WHERE native_session_id = ?')
        .get(first.nativeSessionRef!.sessionId)
    ).toEqual(oldSession);
    expect(await allEvents(run, first.executionId!)).toEqual(oldEvents);
    expect(
      run.db
        .prepare('SELECT * FROM runtime_session_claims WHERE native_session_id = ?')
        .get(first.nativeSessionRef!.sessionId)
    ).toBeUndefined();
    expect(
      run.db
        .prepare('SELECT claim_id, kind FROM runtime_session_claims WHERE native_session_id = ?')
        .get('ses_foreign_claim')
    ).toMatchObject({ claim_id: 'foreign-execution', kind: 'execution' });
    expect(await run.runtime.executions.getOperation(operation)).toEqual(failed);

    const replay = await run.runtime.executions.start(request);
    expect(replay).toEqual(failed);
    expect(sessionGets).toBe(1);
    expect(run.server.prompts).toHaveLength(oldPrompts);

    await run.runtime.close();
    const reopened = secondRuntime(run, root);
    try {
      expect(await reopened.executions.getOperation(operation)).toEqual(failed);
      expect(await reopened.executions.start(request)).toEqual(failed);
      expect(sessionGets).toBe(1);
      expect(run.server.prompts).toHaveLength(oldPrompts);
    } finally {
      await reopened.close();
    }
  });

  it('does not classify exact 404 from a different native storage root as missing', async () => {
    const root = temporaryDirectory();
    const otherRoot = temporaryDirectory();
    temporaryDirectories.push(root, otherRoot);
    let targetSessionId = '';
    let missing = false;
    let sessionGets = 0;
    const run = harness(root, {
      hooks: {
        beforeSessionGet(session) {
          if (missing && session?.id === targetSessionId) {
            sessionGets += 1;
            return exactSessionNotFound(targetSessionId);
          }
          return undefined;
        }
      }
    });
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'first storage-root turn' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    targetSessionId = first.nativeSessionRef!.sessionId;
    missing = true;
    await run.runtime.close();
    const other = secondRuntime(run, otherRoot);
    try {
      const prompts = run.server.prompts.length;
      const failed = await other.executions.start({
        operationId: operationId(),
        runtimeId,
        workspaceDirectory: root,
        input: { text: 'must not cross storage roots' },
        settings: settings(),
        nativeSessionRef: first.nativeSessionRef!
      });
      expect(sessionGets).toBe(1);
      expect(run.server.prompts).toHaveLength(prompts);
      expect(failed.status).toBe('unknown');
      expect(failed.reasonCode).toBe('session_reconcile_not_found');
      expect(failed.reasonCode).not.toBe('session_resume_not_found');
      expect(
        run.db
          .prepare(
            `SELECT state, claim_active FROM runtime_executions WHERE execution_id = ?`
          )
          .get(failed.executionId!)
      ).toMatchObject({ state: 'unknown', claim_active: 1 });
    } finally {
      await other.close();
    }
  });

  it('does not classify exact 404 when the responding process is not 2.2.7', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let targetSessionId = '';
    let missing = false;
    let infoVersion = '2.2.7';
    let baseFetch:
      | ((input: string | URL, init?: RequestInit) => Promise<Response>)
      | undefined;
    const run = harness(root, {
      fetchImpl: async (input, init = {}) => {
        const response = await baseFetch!(input, init);
        if (new URL(String(input)).pathname === '/api/info' && response.ok) {
          const info = (await response.clone().json()) as Record<string, unknown>;
          return Response.json({ ...info, version: infoVersion });
        }
        return response;
      },
      hooks: {
        beforeSessionGet(session) {
          if (missing && session?.id === targetSessionId) {
            return exactSessionNotFound(targetSessionId);
          }
          return undefined;
        }
      }
    });
    baseFetch = run.server.fetchImpl;
    try {
      const runtimeId = await registered(run);
      const first = await start(run, runtimeId, { text: 'first actual-version turn' });
      await waitFor(async () => {
        const value = await run.runtime.executions.observe(first.executionId!);
        return value.state === 'succeeded' ? value : undefined;
      });
      targetSessionId = first.nativeSessionRef!.sessionId;
      missing = true;
      infoVersion = '2.3.2';
      const failed = await run.runtime.executions.start({
        operationId: operationId(),
        runtimeId,
        workspaceDirectory: root,
        input: { text: 'must not use mutable registration version' },
        settings: settings(),
        nativeSessionRef: first.nativeSessionRef!
      });
      expect(failed.status).toBe('unknown');
      expect(failed.reasonCode).toBe('session_reconcile_not_found');
      expect(failed.reasonCode).not.toBe('session_resume_not_found');
      expect(
        run.db
          .prepare(
            `SELECT state, claim_active FROM runtime_executions WHERE execution_id = ?`
          )
          .get(failed.executionId!)
      ).toMatchObject({ state: 'unknown', claim_active: 1 });
    } finally {
      await run.runtime.close();
    }
  });

  it('does not settle exact 404 when the captured Session binding changes in flight', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let targetSessionId = '';
    let blockNextGet = false;
    let blocked = false;
    let baseFetch:
      | ((input: string | URL, init?: RequestInit) => Promise<Response>)
      | undefined;
    let reachedResolve: () => void = () => undefined;
    let releaseResolve: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      reachedResolve = resolve;
    });
    const released = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    const run = harness(root, {
      fetchImpl: async (input, init = {}) => {
        const url = new URL(String(input));
        const parts = url.pathname.split('/').filter(Boolean);
        if (
          blockNextGet &&
          !blocked &&
          (init.method ?? 'GET').toUpperCase() === 'GET' &&
          parts.length === 3 &&
          parts[0] === 'api' &&
          parts[1] === 'session' &&
          decodeURIComponent(parts[2]!) === targetSessionId
        ) {
          blocked = true;
          reachedResolve();
          await released;
          return exactSessionNotFound(targetSessionId);
        }
        return baseFetch!(input, init);
      }
    });
    baseFetch = run.server.fetchImpl;
    try {
      const runtimeId = await registered(run);
      const first = await start(run, runtimeId, { text: 'first binding-race turn' });
      await waitFor(async () => {
        const value = await run.runtime.executions.observe(first.executionId!);
        return value.state === 'succeeded' ? value : undefined;
      });
      targetSessionId = first.nativeSessionRef!.sessionId;
      blockNextGet = true;
      const startPromise = run.runtime.executions.start({
        operationId: operationId(),
        runtimeId,
        workspaceDirectory: root,
        input: { text: 'binding must stay captured' },
        settings: settings(),
        nativeSessionRef: first.nativeSessionRef!
      });
      await reached;
      run.db
        .prepare(
          `UPDATE runtime_sessions
           SET preparation_id = 'different-preparation', snapshot_hash = 'different-snapshot'
           WHERE native_session_id = ?`
        )
        .run(targetSessionId);
      releaseResolve();
      const failed = await startPromise;
      expect(failed.status).toBe('unknown');
      expect(failed.reasonCode).toBe('session_reconcile_not_found');
      expect(failed.reasonCode).not.toBe('session_resume_not_found');
      expect(
        run.db
          .prepare(
            `SELECT state, claim_active FROM runtime_executions WHERE execution_id = ?`
          )
          .get(failed.executionId!)
      ).toMatchObject({ state: 'unknown', claim_active: 1 });
    } finally {
      releaseResolve();
      await run.runtime.close();
    }
  });

  it('returns a concurrent winner receipt instead of overwriting it after exact CAS fails', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let targetSessionId = '';
    let blockNextGet = false;
    let blocked = false;
    let baseFetch:
      | ((input: string | URL, init?: RequestInit) => Promise<Response>)
      | undefined;
    let reachedResolve: () => void = () => undefined;
    let releaseResolve: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      reachedResolve = resolve;
    });
    const released = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    const run = harness(root, {
      fetchImpl: async (input, init = {}) => {
        const url = new URL(String(input));
        const parts = url.pathname.split('/').filter(Boolean);
        if (
          blockNextGet &&
          !blocked &&
          (init.method ?? 'GET').toUpperCase() === 'GET' &&
          parts.length === 3 &&
          parts[0] === 'api' &&
          parts[1] === 'session' &&
          decodeURIComponent(parts[2]!) === targetSessionId
        ) {
          blocked = true;
          reachedResolve();
          await released;
          return exactSessionNotFound(targetSessionId);
        }
        return baseFetch!(input, init);
      }
    });
    baseFetch = run.server.fetchImpl;
    try {
      const runtimeId = await registered(run);
      const first = await start(run, runtimeId, { text: 'first winner-race turn' });
      await waitFor(async () => {
        const value = await run.runtime.executions.observe(first.executionId!);
        return value.state === 'succeeded' ? value : undefined;
      });
      targetSessionId = first.nativeSessionRef!.sessionId;
      blockNextGet = true;
      const operation = operationId();
      const startPromise = run.runtime.executions.start({
        operationId: operation,
        runtimeId,
        workspaceDirectory: root,
        input: { text: 'winner must survive' },
        settings: settings(),
        nativeSessionRef: first.nativeSessionRef!
      });
      await reached;
      const row = run.db
        .prepare('SELECT execution_id FROM runtime_executions WHERE operation_id = ?')
        .get(operation) as { execution_id: string };
      const winner = {
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        operationId: operation,
        status: 'rejected' as const,
        executionId: row.execution_id,
        reasonCode: 'concurrent_winner',
        nativeSessionRef: first.nativeSessionRef!
      };
      run.db
        .prepare(
          `UPDATE runtime_operations SET status = 'failed', receipt_json = ? WHERE operation_id = ?`
        )
        .run(JSON.stringify(winner), operation);
      run.db
        .prepare(
          `UPDATE runtime_executions SET state = 'failed', reason_code = 'concurrent_winner', claim_active = 0
           WHERE execution_id = ?`
        )
        .run(row.execution_id);
      run.db
        .prepare('DELETE FROM runtime_session_claims WHERE native_session_id = ? AND claim_id = ?')
        .run(targetSessionId, row.execution_id);
      releaseResolve();
      const failed = await startPromise;

      expect(failed).toEqual(winner);
      expect(await run.runtime.executions.getOperation(operation)).toEqual(winner);
      expect(failed.reasonCode).not.toBe('session_resume_not_found');
      expect(
        run.db
          .prepare('SELECT state, claim_active FROM runtime_executions WHERE execution_id = ?')
          .get(row.execution_id)
      ).toMatchObject({ state: 'failed', claim_active: 0 });
    } finally {
      releaseResolve();
      await run.runtime.close();
    }
  });

  it('does not treat an upstream same-name preparation error as a committed missing result', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let failPrepare = false;
    const owner = new LocalOwnerRuntimeAuthorizer();
    const authorizer: RuntimeAuthorizer = {
      authorize(action, context) {
        if (failPrepare && action === 'prepare') {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'fixture preparation denial',
            'session_resume_not_found'
          );
        }
        owner.authorize(action, context);
      }
    };
    const run = harness(root, { authorizer });
    try {
      const runtimeId = await registered(run);
      const first = await start(run, runtimeId, { text: 'first authority turn' });
      await waitFor(async () => {
        const value = await run.runtime.executions.observe(first.executionId!);
        return value.state === 'succeeded' ? value : undefined;
      });
      failPrepare = true;
      const requestsBefore = run.server.requests.length;
      const operation = operationId();
      const failed = await run.runtime.executions.start({
        operationId: operation,
        runtimeId,
        workspaceDirectory: root,
        input: { text: 'must not synthesize a missing receipt' },
        settings: settings(),
        nativeSessionRef: first.nativeSessionRef!
      });

      expect(failed.status).toBe('unknown');
      expect(failed.reasonCode).toBe('execution_preparation_failed');
      expect(failed.reasonCode).not.toBe('session_resume_not_found');
      expect(
        run.server.requests.slice(requestsBefore).filter((request) =>
          request.includes('/api/session/')
        )
      ).toEqual([]);
      expect(
        run.db
          .prepare('SELECT state, claim_active FROM runtime_executions WHERE execution_id = ?')
          .get(failed.executionId!)
      ).toMatchObject({ state: 'unknown', claim_active: 1 });
      expect(await run.runtime.executions.getOperation(operation)).toEqual(failed);
    } finally {
      await run.runtime.close();
    }
  });

  it('does not classify the exact shape from a non-2.2.7 installation as missing', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let targetSessionId = '';
    let missing = false;
    const run = harness(root, {
      probeVersion: async () => 'v2.3.2',
      nativeVersion: '2.3.2',
      hooks: {
        beforeSessionGet(session) {
          if (missing && session?.id === targetSessionId) {
            return exactSessionNotFound(targetSessionId);
          }
          return undefined;
        }
      }
    });
    try {
      const runtimeId = await registered(run);
      const first = await start(run, runtimeId, { text: 'first non-2.2.7 turn' });
      await waitFor(async () => {
        const value = await run.runtime.executions.observe(first.executionId!);
        return value.state === 'succeeded' ? value : undefined;
      });
      targetSessionId = first.nativeSessionRef!.sessionId;
      missing = true;
      const failed = await run.runtime.executions.start({
        operationId: operationId(),
        runtimeId,
        workspaceDirectory: root,
        input: { text: 'must not be sent' },
        settings: settings(),
        nativeSessionRef: first.nativeSessionRef!
      });
      expect(failed.status).toBe('unknown');
      expect(failed.reasonCode).toBe('session_reconcile_not_found');
      expect(failed.reasonCode).not.toBe('session_resume_not_found');
      expect(
        run.db
          .prepare(
            `SELECT state, claim_active FROM runtime_executions WHERE execution_id = ?`
          )
          .get(failed.executionId!)
      ).toMatchObject({ state: 'unknown', claim_active: 1 });
    } finally {
      await run.runtime.close();
    }
  });

  it('does not widen generic, wrong-id or failed session reads into missing', async () => {
    const scenarios: Array<{
      readonly name: string;
      readonly response: () => Response;
      readonly reasonCode: string;
    }> = [
      {
        name: 'generic 404',
        response: () =>
          new Response(JSON.stringify({ message: 'not found' }), {
            status: 404,
            headers: { 'content-type': 'application/json' }
          }),
        reasonCode: 'session_reconcile_not_found'
      },
      {
        name: 'wrong session id',
        response: () => exactSessionNotFound('ses_wrong'),
        reasonCode: 'session_reconcile_not_found'
      },
      {
        name: 'non-json 404',
        response: () =>
          new Response('<html>not found</html>', {
            status: 404,
            headers: { 'content-type': 'text/html' }
          }),
        reasonCode: 'session_reconcile_not_found'
      },
      {
        name: 'server failure',
        response: () =>
          new Response(JSON.stringify({ message: 'server failed' }), {
            status: 500,
            headers: { 'content-type': 'application/json' }
          }),
        reasonCode: 'session_reconcile_failed'
      },
      {
        name: 'transport failure',
        response: () => {
          throw new TypeError('socket closed');
        },
        reasonCode: 'session_reconcile_failed'
      },
      {
        name: 'timeout',
        response: () => {
          throw new DOMException('The operation timed out.', 'TimeoutError');
        },
        reasonCode: 'session_reconcile_failed'
      }
    ];
    for (const scenario of scenarios) {
      const root = temporaryDirectory();
      temporaryDirectories.push(root);
      let targetSessionId = '';
      let response: (() => Response) | undefined;
      let sessionGets = 0;
      const run = harness(root, {
        hooks: {
          beforeSessionGet(session) {
            if (
              response !== undefined &&
              targetSessionId !== '' &&
              session?.id === targetSessionId
            ) {
              const current = response;
              response = undefined;
              sessionGets += 1;
              return current();
            }
            return undefined;
          }
        }
      });
      try {
        const runtimeId = await registered(run);
        const first = await start(run, runtimeId, { text: `first ${scenario.name}` });
        await waitFor(async () => {
          const value = await run.runtime.executions.observe(first.executionId!);
          return value.state === 'succeeded' ? value : undefined;
        });
        targetSessionId = first.nativeSessionRef!.sessionId;
        response = scenario.response;
        const operation = operationId();
        const request = {
          operationId: operation,
          runtimeId,
          workspaceDirectory: root,
          input: { text: 'must not be sent' },
          settings: settings(),
          nativeSessionRef: first.nativeSessionRef!
        };
        const prompts = run.server.prompts.length;
        const failed = await run.runtime.executions.start(request);

        expect(sessionGets, scenario.name).toBe(1);
        expect(run.server.prompts, scenario.name).toHaveLength(prompts);
        expect(failed.status, scenario.name).toBe('unknown');
        expect(failed.reasonCode, scenario.name).toBe(scenario.reasonCode);
        expect(failed.nativeSessionRef, scenario.name).toEqual(first.nativeSessionRef);
        expect(
          run.db
            .prepare(
              `SELECT state, claim_active, native_input_id
               FROM runtime_executions WHERE execution_id = ?`
            )
            .get(failed.executionId!),
          scenario.name
        ).toMatchObject({ state: 'unknown', claim_active: 1, native_input_id: null });
        expect(await run.runtime.executions.getOperation(operation), scenario.name).toEqual(
          failed
        );
        expect(await run.runtime.executions.start(request), scenario.name).toEqual(failed);
        expect(sessionGets, scenario.name).toBe(1);
      } finally {
        await run.runtime.close();
      }
    }
  });

  it('keeps a 404 after a dispatched rebind unknown and does not emit missing', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let targetSessionId = '';
    let reads = 0;
    const run = harness(root, {
      hooks: {
        beforeSessionGet(session) {
          if (targetSessionId !== '' && session?.id === targetSessionId) {
            reads += 1;
            if (reads === 2) return exactSessionNotFound(targetSessionId);
          }
          return undefined;
        }
      }
    });
    try {
      const runtimeId = await registered(run);
      const first = await start(run, runtimeId, { text: 'first rebind turn' });
      await waitFor(async () => {
        const value = await run.runtime.executions.observe(first.executionId!);
        return value.state === 'succeeded' ? value : undefined;
      });
      targetSessionId = first.nativeSessionRef!.sessionId;
      const prompts = run.server.prompts.length;
      const failed = await run.runtime.executions.start({
        operationId: operationId(),
        runtimeId,
        workspaceDirectory: root,
        input: { text: 'rebind readback must fail' },
        settings: settings({
          model: { providerId: 'opencode-go', modelId: 'deepseek-v4.2-pro', variant: 'max' }
        }),
        nativeSessionRef: first.nativeSessionRef!
      });

      expect(reads).toBe(2);
      expect(run.server.prompts).toHaveLength(prompts);
      expect(failed.status).toBe('unknown');
      expect(failed.reasonCode).toBe('session_rebind_unconfirmed');
      expect(failed.reasonCode).not.toBe('session_resume_not_found');
      expect(failed.nativeSessionRef).toEqual(first.nativeSessionRef);
      expect(
        run.db
          .prepare(
            `SELECT state, claim_active, native_input_id
             FROM runtime_executions WHERE execution_id = ?`
          )
          .get(failed.executionId!)
      ).toMatchObject({ state: 'unknown', claim_active: 1, native_input_id: null });
    } finally {
      await run.runtime.close();
    }
  });

  it('does not settle exact missing after a stop request while the session read is in flight', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let targetSessionId = '';
    let baseFetch:
      | ((input: string | URL, init?: RequestInit) => Promise<Response>)
      | undefined;
    let blocked = false;
    let reachedResolve: () => void = () => undefined;
    let releaseResolve: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      reachedResolve = resolve;
    });
    const released = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    const run = harness(root, {
      fetchImpl: async (input, init = {}) => {
        const url = new URL(String(input));
        const parts = url.pathname.split('/').filter(Boolean);
        if (
          targetSessionId !== '' &&
          !blocked &&
          (init.method ?? 'GET').toUpperCase() === 'GET' &&
          parts.length === 3 &&
          parts[0] === 'api' &&
          parts[1] === 'session' &&
          decodeURIComponent(parts[2]!) === targetSessionId
        ) {
          blocked = true;
          reachedResolve();
          await released;
          return exactSessionNotFound(targetSessionId);
        }
        return baseFetch!(input, init);
      }
    });
    baseFetch = run.server.fetchImpl;
    try {
      const runtimeId = await registered(run);
      const first = await start(run, runtimeId, { text: 'first in-flight turn' });
      await waitFor(async () => {
        const value = await run.runtime.executions.observe(first.executionId!);
        return value.state === 'succeeded' ? value : undefined;
      });
      targetSessionId = first.nativeSessionRef!.sessionId;
      const operation = operationId();
      const startPromise = run.runtime.executions.start({
        operationId: operation,
        runtimeId,
        workspaceDirectory: root,
        input: { text: 'stop must win over missing' },
        settings: settings(),
        nativeSessionRef: first.nativeSessionRef!
      });
      await reached;
      const row = run.db
        .prepare('SELECT execution_id FROM runtime_executions WHERE operation_id = ?')
        .get(operation) as { execution_id: string };
      const stop = await run.runtime.executions.interrupt(row.execution_id, operationId());
      expect(stop.status).toBe('accepted');
      releaseResolve();
      const failed = await startPromise;

      expect(failed.status).toBe('unknown');
      expect(failed.reasonCode).toBe('session_reconcile_not_found');
      expect(failed.reasonCode).not.toBe('session_resume_not_found');
      expect(
        run.db
          .prepare(
            `SELECT state, claim_active, interrupt_status
             FROM runtime_executions WHERE execution_id = ?`
          )
          .get(failed.executionId!)
      ).toMatchObject({ state: 'unknown', claim_active: 1, interrupt_status: 'requested' });
    } finally {
      releaseResolve();
      await run.runtime.close();
    }
  });

  it('does not settle exact missing after close while the session read is in flight', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let targetSessionId = '';
    let baseFetch:
      | ((input: string | URL, init?: RequestInit) => Promise<Response>)
      | undefined;
    let blocked = false;
    let reachedResolve: () => void = () => undefined;
    let releaseResolve: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      reachedResolve = resolve;
    });
    const released = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    const run = harness(root, {
      fetchImpl: async (input, init = {}) => {
        const url = new URL(String(input));
        const parts = url.pathname.split('/').filter(Boolean);
        if (
          targetSessionId !== '' &&
          !blocked &&
          (init.method ?? 'GET').toUpperCase() === 'GET' &&
          parts.length === 3 &&
          parts[0] === 'api' &&
          parts[1] === 'session' &&
          decodeURIComponent(parts[2]!) === targetSessionId
        ) {
          blocked = true;
          reachedResolve();
          await released;
          return exactSessionNotFound(targetSessionId);
        }
        return baseFetch!(input, init);
      }
    });
    baseFetch = run.server.fetchImpl;
    try {
      const runtimeId = await registered(run);
      const first = await start(run, runtimeId, { text: 'first close-race turn' });
      await waitFor(async () => {
        const value = await run.runtime.executions.observe(first.executionId!);
        return value.state === 'succeeded' ? value : undefined;
      });
      targetSessionId = first.nativeSessionRef!.sessionId;
      const startPromise = run.runtime.executions.start({
        operationId: operationId(),
        runtimeId,
        workspaceDirectory: root,
        input: { text: 'close must win over missing' },
        settings: settings(),
        nativeSessionRef: first.nativeSessionRef!
      });
      await reached;
      const closing = run.runtime.close();
      releaseResolve();
      const failed = await startPromise;
      await closing;

      expect(failed.reasonCode).not.toBe('session_resume_not_found');
      expect(failed.status).toBe('unknown');
      expect(
        run.db
          .prepare(
            `SELECT state, claim_active
             FROM runtime_executions WHERE execution_id = ?`
          )
          .get(failed.executionId!)
      ).toMatchObject({ state: 'unknown', claim_active: 1 });
    } finally {
      releaseResolve();
      await run.runtime.close().catch(() => undefined);
    }
  });

  it('settles exact missing after a busy retry of the same operation', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let targetSessionId = '';
    let missing = false;
    const run = harness(root, {
      hooks: {
        beforeSessionGet(session) {
          if (missing && session?.id === targetSessionId) {
            return exactSessionNotFound(targetSessionId);
          }
          return undefined;
        }
      }
    });
    try {
      const runtimeId = await registered(run);
      const first = await start(run, runtimeId, { text: 'create busy retry session' });
      await waitFor(async () => {
        const value = await run.runtime.executions.observe(first.executionId!);
        return value.state === 'succeeded' ? value : undefined;
      });
      targetSessionId = first.nativeSessionRef!.sessionId;
      const session = run.server.sessions.get(targetSessionId)!;
      session.time = { created: 1, updated: 2, busy: 100, idle: 50 };
      const operation = operationId();
      const request = {
        operationId: operation,
        runtimeId,
        workspaceDirectory: root,
        input: { text: 'retry after busy' },
        settings: settings(),
        nativeSessionRef: first.nativeSessionRef!
      };
      const busy = await run.runtime.executions.start(request);
      expect(busy.status).toBe('busy');
      expect(busy.reasonCode).toBe('session_busy');
      expect(run.server.prompts).toHaveLength(1);

      session.time = { created: 1, updated: 3 };
      missing = true;
      const failed = await run.runtime.executions.start(request);
      expect(failed.status).toBe('rejected');
      expect(failed.reasonCode).toBe('session_resume_not_found');
      expect(failed.executionId).toBe(busy.executionId);
      expect(run.server.prompts).toHaveLength(1);
      expect(await run.runtime.executions.getOperation(operation)).toEqual(failed);
      expect(
        run.db
          .prepare('SELECT state, reason_code, claim_active FROM runtime_executions WHERE execution_id = ?')
          .get(failed.executionId!)
      ).toMatchObject({
        state: 'failed',
        reason_code: 'session_resume_not_found',
        claim_active: 0
      });
      expect(await run.runtime.executions.start(request)).toEqual(failed);
    } finally {
      await run.runtime.close();
    }
  });

  it('retries a busy owned Session after it becomes idle under the same operation', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root);
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'create session' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const session = run.server.sessions.get(first.nativeSessionRef!.sessionId)!;
    session.time = { created: 1, updated: 2, busy: 100, idle: 50 };

    const operation = operationId();
    const request = {
      operationId: operation,
      runtimeId,
      workspaceDirectory: root,
      input: { text: 'resent after busy' },
      settings: settings(),
      nativeSessionRef: first.nativeSessionRef!
    };
    const busy = await run.runtime.executions.start(request);
    expect(busy.status).toBe('busy');
    expect(busy.reasonCode).toBe('session_busy');

    session.time = { created: 1, updated: 3 };
    const retried = await run.runtime.executions.start(request);
    expect(retried.status).toBe('accepted');
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(retried.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    expect(run.server.prompts).toHaveLength(2);
    await run.runtime.close();
  });

  it('rejects unknown approvals and makes a matching reply idempotent', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        onPrompt(context) {
          const permission = {
            id: 'perm_1',
            sessionID: context.session.id,
            action: 'file.write',
            resources: ['notes.txt']
          };
          context.addPermission(permission);
          context.emit({ type: 'permission.asked', data: permission });
        },
        onPermissionReply(context) {
          context.complete('succeeded');
        }
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId);
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'waiting' ? value : undefined;
    });
    await expect(
      run.runtime.executions.replyApproval(receipt.executionId!, {
        operationId: operationId(),
        requestId: 'perm_missing',
        decision: 'once'
      })
    ).rejects.toMatchObject({ reasonCode: 'approval_not_found' });

    const replyOperation = operationId();
    await Promise.all([
      run.runtime.executions.replyApproval(receipt.executionId!, {
        operationId: replyOperation,
        requestId: 'perm_1',
        decision: 'once'
      }),
      run.runtime.executions.replyApproval(receipt.executionId!, {
        operationId: replyOperation,
        requestId: 'perm_1',
        decision: 'once'
      })
    ]);
    await run.runtime.executions.replyApproval(receipt.executionId!, {
      operationId: replyOperation,
      requestId: 'perm_1',
      decision: 'once'
    });
    expect(run.server.replies).toHaveLength(1);
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    await expect(
      run.runtime.executions.replyApproval(receipt.executionId!, {
        operationId: operationId(),
        requestId: 'perm_1',
        decision: 'reject'
      })
    ).rejects.toMatchObject({ reasonCode: 'approval_reply_conflict' });
    await run.runtime.close();
  });

  it('stops before dispatch without creating a Session or prompt', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root);
    const runtimeId = await registered(run);
    const operation = operationId();
    const starting = run.runtime.executions.start({
      operationId: operation,
      runtimeId,
      workspaceDirectory: root,
      input: { text: 'never sent' },
      settings: settings()
    });
    const executionId = await waitFor(async () => {
      const row = run.db
        .prepare('SELECT execution_id FROM runtime_executions WHERE operation_id = ?')
        .get(operation) as { execution_id?: string } | undefined;
      return row?.execution_id;
    });
    const stopped = await run.runtime.executions.interrupt(executionId, operationId());
    expect(stopped.status).toBe('stopped');
    const receipt = await starting;
    expect(receipt.status).toBe('rejected');
    expect(receipt.reasonCode).toBe('interrupted_before_dispatch');
    const snapshot = await run.runtime.executions.observe(executionId);
    expect(snapshot.state).toBe('interrupted');
    expect(run.server.prompts).toHaveLength(0);
    expect(
      run.db.prepare('SELECT COUNT(*) AS count FROM runtime_sessions').get()
    ).toMatchObject({ count: 0 });
    await run.runtime.close();
  });

  it('accepts a stop while the prompt request is in flight, then interrupts after dispatch', async () => {
    let releasePrompt: (() => void) | undefined;
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        beforePrompt(session, body) {
          return new Promise((resolve) => {
            releasePrompt = () =>
              resolve(
                Response.json({
                  data: {
                    id: body.id,
                    sessionID: session.id,
                    time: { created: Date.now() },
                    type: 'user',
                    payload: { text: body.text },
                    delivery: 'queue'
                  }
                })
              );
          });
        }
      }
    });
    const runtimeId = await registered(run);
    const operation = operationId();
    const starting = run.runtime.executions.start({
      operationId: operation,
      runtimeId,
      workspaceDirectory: root,
      input: { text: 'stop race' },
      settings: settings()
    });
    await waitFor(async () => (run.server.prompts.length === 1 ? true : undefined));
    const pending = await run.runtime.executions.getOperation(operation);
    expect(pending.status).toBe('unknown');
    const executionId = pending.executionId!;
    const stop = await run.runtime.executions.interrupt(executionId, operationId());
    expect(stop.status).toBe('accepted');
    expect(stop.reasonCode).toBe('interrupt_pending_dispatch');
    releasePrompt?.();
    const receipt = await starting;
    expect(receipt.status).toBe('accepted');
    const snapshot = await waitFor(async () => {
      const value = await run.runtime.executions.observe(executionId);
      return value.state === 'interrupted' ? value : undefined;
    });
    expect(snapshot.reasonCode).toBe('native_interrupted');
    expect(run.server.prompts).toHaveLength(1);
    await run.runtime.close();
  });

  it('denies start before any secret read or native spawn', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const authorizer: RuntimeAuthorizer = {
      authorize(action) {
        if (action === 'execution.start') {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'execution start denied',
            'runtime_preparation_denied'
          );
        }
      }
    };
    const run = harness(root, { authorizer });
    const runtimeId = await registered(run);
    await expect(start(run, runtimeId)).rejects.toMatchObject({
      reasonCode: 'runtime_preparation_denied'
    });
    expect(run.secretReads.count).toBe(0);
    expect(run.spawner.count).toBe(0);
    expect(run.db.prepare('SELECT COUNT(*) AS count FROM runtime_executions').get()).toMatchObject({
      count: 0
    });
  });

  it('persists the real native tool name from tool input started', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        onPrompt(context) {
          const message = context.assistantMessage();
          context.addMessage(message);
          context.started();
          context.emit({
            type: 'session.tool.input.started',
            data: { assistantMessageID: message.id, id: 'tc_named_read', name: 'read' }
          });
          context.emit({
            type: 'session.tool.called',
            data: { assistantMessageID: message.id, id: 'tc_named_read', input: { path: '/tmp/fixture' }, executed: false }
          });
          context.complete('succeeded');
        }
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId);
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const events = await allEvents(run, receipt.executionId!);
    expect(
      events.some(
        (event) =>
          event.kind === 'tool.start' &&
          event.data.toolCallId === 'tc_named_read' &&
          event.data.name === 'read'
      )
    ).toBe(true);
    await run.runtime.close();
  });

  it('uses thinking variant as the effective requested model', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root);
    const runtimeId = await registered(run);
    const effective = settings({
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
      thinking: { variant: 'max' }
    });
    const receipt = await start(run, runtimeId, { text: 'effective max' }, { settings: effective });
    const snapshot = await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    expect(snapshot.requestedModel).toEqual(MODEL);
    expect(snapshot.reportedModel).toEqual(MODEL);
    await run.runtime.close();
  });

  it('does not fail an input whose message is absent but whose Inbox is unverified', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        }
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'inbox pending' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'unknown' ? value : undefined;
    });
    const sessionId = receipt.nativeSessionRef!.sessionId;
    run.server.messages.set(sessionId, []);
    const session = run.server.sessions.get(sessionId)!;
    session.time = { created: session.time?.created ?? 1, updated: Date.now(), idle: Date.now() };
    const reconciled = await run.runtime.executions.reconcile(receipt.executionId!);
    expect(reconciled.state).toBe('unknown');
    expect(reconciled.reasonCode).toBe('native_input_unverified');
    await run.runtime.close();
  });

  it('reconciles safe final text, tools and usage with an explicit stream gap', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        }
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'final snapshot' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'unknown' ? value : undefined;
    });
    const sessionId = receipt.nativeSessionRef!.sessionId;
    const session = run.server.sessions.get(sessionId)!;
    run.server.seedMessage(sessionId, {
      id: 'msg_final_snapshot',
      type: 'assistant',
      time: { created: Date.now() + 1, completed: Date.now() + 1 },
      agent: session.agent,
      model: session.model,
      content: [
        { type: 'text', text: 'final safe text' },
        { type: 'tool', id: 'tc_final', name: 'read', executed: true, state: { status: 'completed' } }
      ],
      tokens: { input: 10, output: 4 },
      cost: 0.01,
      finish: 'stop'
    });
    session.time = { created: session.time?.created ?? 1, updated: Date.now(), idle: Date.now() };
    const reconciled = await run.runtime.executions.reconcile(receipt.executionId!);
    expect(reconciled.state).toBe('succeeded');
    const events = await allEvents(run, receipt.executionId!);
    const final = events.find((event) => event.data.reconciled === true && typeof event.data.finalText === 'string');
    expect(final?.data.finalText).toContain('final safe text');
    expect(final?.data.gap).toBe('stream_gap');
    expect((final?.data.toolCalls as Array<Record<string, unknown>>)[0]?.name).toBe('read');
    expect((final?.data.usage as Record<string, unknown>).tokens).toBeDefined();
    await run.runtime.close();
  });

  it('waits for a delayed prompt and rejects start as closed before accepting', async () => {
    let release: (() => void) | undefined;
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        beforePrompt(session, body) {
          return new Promise((resolve) => {
            release = () =>
              resolve(
                Response.json({
                  data: {
                    id: body.id,
                    sessionID: session.id,
                    time: { created: Date.now() },
                    type: 'user',
                    payload: { text: body.text },
                    delivery: 'queue'
                  }
                })
              );
          });
        }
      }
    });
    const runtimeId = await registered(run);
    const starting = start(run, runtimeId, { text: 'close while prompt pending' });
    await waitFor(async () => (run.server.prompts.length === 1 ? true : undefined));
    const closing = run.runtime.close();
    setTimeout(() => release?.(), 30);
    const receipt = await starting;
    await closing;
    expect(receipt.status).toBe('rejected');
    expect(receipt.reasonCode).toBe('runtime_closed');
  });

  it('ignores an old started event as well as an old terminal at the same boundary', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let turn = 0;
    const run = harness(root, {
      hooks: {
        onPrompt(context) {
          if (turn === 0) {
            const message = context.assistantMessage();
            context.addMessage(message);
            context.started();
            context.emit({
              type: 'session.text.delta',
              data: { assistantMessageID: message.id, ordinal: 0, delta: 'first' }
            });
            context.complete('succeeded');
          } else {
            context.emit({
              type: 'session.execution.started',
              created: Date.now(),
              data: {},
              durable: { aggregateID: `session:${context.session.id}`, seq: 1, version: 1 }
            });
            context.emit({
              type: 'session.execution.succeeded',
              created: Date.now(),
              data: {},
              durable: { aggregateID: `session:${context.session.id}`, seq: 2, version: 1 }
            });
            context.started();
            context.emit({
              type: 'session.text.delta',
              data: { assistantMessageID: 'msg_current_second', ordinal: 0, delta: 'second' }
            });
            context.complete('succeeded');
          }
          turn += 1;
        }
      }
    });
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'old boundary first' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const second = await start(run, runtimeId, { text: 'old boundary second' }, {
      nativeSessionRef: first.nativeSessionRef!
    });
    const snapshot = await waitFor(async () => {
      const value = await run.runtime.executions.observe(second.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    expect(snapshot.state).toBe('succeeded');
    const events = await allEvents(run, second.executionId!);
    expect(events.filter((event) => event.kind === 'terminal')).toHaveLength(1);
    expect(events.some((event) => event.data.delta === 'second')).toBe(true);
    await run.runtime.close();
  });

  it('does not overwrite a terminal state with a later prompt failure', async () => {
    let run: Harness | undefined;
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    run = harness(root, {
      hooks: {
        beforePrompt(session, body) {
          const assistantId = 'msg_terminal_first_assistant';
          run!.server.messages.get(session.id)!.push({
            id: assistantId,
            type: 'assistant',
            time: { created: Date.now(), completed: Date.now() },
            agent: session.agent,
            model: session.model,
            content: [{ type: 'text', text: 'terminal first' }],
            finish: 'stop'
          });
          run!.server.emit(session.id, {
            type: 'session.execution.started',
            data: {},
            durable: { aggregateID: `session:${session.id}`, seq: 1, version: 1 }
          });
          run!.server.emit(session.id, {
            type: 'session.execution.succeeded',
            data: {},
            durable: { aggregateID: `session:${session.id}`, seq: 2, version: 1 }
          });
          return new Promise((_resolve, reject) => {
            setTimeout(() => reject(new TypeError('fixture lost prompt response after terminal')), 50);
          });
        }
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'terminal first' });
    const snapshot = await waitFor(async () => {
      const value = await run!.runtime.executions.observe(receipt.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    expect(snapshot.state).toBe('succeeded');
    const events = await allEvents(run, receipt.executionId!);
    expect(events.filter((event) => event.kind === 'terminal')).toHaveLength(1);
    await run.runtime.close();
  });

  it('does not reconcile an in-flight prompt as interrupted before Inbox returns', async () => {
    let release: (() => void) | undefined;
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        beforePrompt(session, body) {
          return new Promise((resolve) => {
            release = () =>
              resolve(
                Response.json({
                  data: {
                    id: body.id,
                    sessionID: session.id,
                    time: { created: Date.now() },
                    type: 'user',
                    payload: { text: body.text },
                    delivery: 'queue'
                  }
                })
              );
          });
        }
      }
    });
    const runtimeId = await registered(run);
    const operation = operationId();
    const starting = run.runtime.executions.start({
      operationId: operation,
      runtimeId,
      workspaceDirectory: root,
      input: { text: 'reconcile in flight' },
      settings: settings()
    });
    await waitFor(async () => (run.server.prompts.length === 1 ? true : undefined));
    const pending = await run.runtime.executions.getOperation(operation);
    const executionId = pending.executionId!;
    const stop = await run.runtime.executions.interrupt(executionId, operationId());
    expect(stop.status).toBe('accepted');
    const during = await run.runtime.executions.reconcile(executionId);
    expect(during.state).not.toBe('interrupted');
    release?.();
    const receipt = await starting;
    expect(receipt.status).toBe('accepted');
    const terminal = await waitFor(async () => {
      const value = await run.runtime.executions.observe(executionId);
      return value.state === 'interrupted' ? value : undefined;
    });
    expect(terminal.state).toBe('interrupted');
    await run.runtime.close();
  });

  it('rechecks capacity when retrying a busy operation', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let promptCalls = 0;
    const run = harness(root, {
      maxActiveExecutions: 1,
      hooks: {
        onPrompt(context) {
          promptCalls += 1;
          if (promptCalls === 1) {
            context.started();
            context.complete('succeeded');
            return;
          }
          const permission = {
            id: 'perm_capacity',
            sessionID: context.session.id,
            action: 'file.write',
            resources: ['notes.txt']
          };
          context.addPermission(permission);
          context.emit({ type: 'permission.asked', data: permission });
        }
      }
    });
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'create session' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const session = run.server.sessions.get(first.nativeSessionRef!.sessionId)!;
    session.time = { created: 1, updated: 2, busy: 100, idle: 50 };
    const operation = operationId();
    const request = {
      operationId: operation,
      runtimeId,
      workspaceDirectory: root,
      input: { text: 'busy first' },
      settings: settings(),
      nativeSessionRef: first.nativeSessionRef!
    };
    const busy = await run.runtime.executions.start(request);
    expect(busy.status).toBe('busy');
    expect(busy.reasonCode).toBe('session_busy');

    const active = await start(run, runtimeId, { text: 'occupy capacity' });
    expect(active.status).toBe('accepted');
    const retried = await run.runtime.executions.start(request);
    expect(retried.status).toBe('busy');
    expect(retried.reasonCode).toBe('runtime_capacity');
    await run.runtime.close();
  });

  it('reads, applies and reads back an ordered owned-Session permission policy', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root);
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'permission base' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const reference = first.nativeSessionRef!;
    const initial = await run.runtime.nativeSessions.getPermissions(reference);
    expect(initial.rules).toBeNull();
    expect(initial.nativeSessionRef).toEqual(reference);
    expect(initial.revision).toMatch(/^perm_sha256:/);

    const rules = [
      { action: 'read', resource: 'w04b-approval-nonce.txt', effect: 'ask' },
      { action: 'read', resource: 'other.txt', effect: 'deny' }
    ] as const;
    const operation = operationId();
    const applied = await run.runtime.nativeSessions.updatePermissions(reference, {
      operationId: operation,
      expectedRevision: initial.revision,
      rules
    });
    expect(applied.status).toBe('applied');
    expect(applied.policy?.rules).toEqual(rules);
    expect(run.server.sessionPatches).toHaveLength(1);
    expect(run.server.sessionPatches[0]!.body).toEqual({ permissions: rules });

    const readback = await run.runtime.nativeSessions.getPermissions(reference);
    expect(readback.rules).toEqual(rules);
    expect(readback.revision).toBe(applied.policy?.revision);
    expect(readback.revision).not.toBe(initial.revision);

    expect(
      await run.runtime.nativeSessions.updatePermissions(reference, {
        operationId: operation,
        expectedRevision: initial.revision,
        rules
      })
    ).toEqual(applied);
    expect(run.server.sessionPatches).toHaveLength(1);

    const conflict = await run.runtime.nativeSessions.updatePermissions(reference, {
      operationId: operation,
      expectedRevision: initial.revision,
      rules: [{ action: 'read', resource: 'changed.txt', effect: 'ask' }]
    });
    expect(conflict.status).toBe('rejected');
    expect(conflict.reasonCode).toBe('operation_conflict');
    expect(run.server.sessionPatches).toHaveLength(1);
    await run.runtime.close();
  });

  it('rejects a new null clear but applies and reads back an explicit empty ruleset', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root);
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'permission empty' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const reference = first.nativeSessionRef!;
    const initial = await run.runtime.nativeSessions.getPermissions(reference);
    const empty = await run.runtime.nativeSessions.updatePermissions(reference, {
      operationId: operationId(),
      expectedRevision: initial.revision,
      rules: []
    });
    expect(empty.status).toBe('applied');
    expect(empty.policy?.rules).toEqual([]);
    const emptyRead = await run.runtime.nativeSessions.getPermissions(reference);
    expect(emptyRead.rules).toEqual([]);

    const stale = await run.runtime.nativeSessions.updatePermissions(reference, {
      operationId: operationId(),
      expectedRevision: initial.revision,
      rules: []
    });
    expect(stale.status).toBe('rejected');
    expect(stale.reasonCode).toBe('permission_revision_conflict');
    expect(run.server.sessionPatches).toHaveLength(1);

    const nullClear = await run.runtime.nativeSessions.updatePermissions(reference, {
      operationId: operationId(),
      expectedRevision: emptyRead.revision,
      rules: null
    });
    expect(nullClear.status).toBe('rejected');
    expect(nullClear.reasonCode).toBe('permission_clear_unsupported');
    expect(run.server.sessionPatches).toHaveLength(1);
    const stillEmpty = await run.runtime.nativeSessions.getPermissions(reference);
    expect(stillEmpty.rules).toEqual([]);
    expect(stillEmpty.revision).toBe(emptyRead.revision);
    await run.runtime.close();
  });

  it('serializes concurrent permission updates and validates bounded rules', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root);
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'permission concurrency' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const reference = first.nativeSessionRef!;
    const initial = await run.runtime.nativeSessions.getPermissions(reference);
    const operation = operationId();
    const request = {
      operationId: operation,
      expectedRevision: initial.revision,
      rules: [{ action: 'read', resource: 'concurrent.txt', effect: 'ask' }] as const
    };
    const receipts = await Promise.all([
      run.runtime.nativeSessions.updatePermissions(reference, request),
      run.runtime.nativeSessions.updatePermissions(reference, request)
    ]);
    expect(receipts.some((receipt) => receipt.status === 'applied')).toBe(true);
    expect(run.server.sessionPatches).toHaveLength(1);

    const invalid = [
      { rules: [{ action: 'read', resource: 'x', effect: 'always' }] },
      { rules: [{ action: 'read', resource: 'x', effect: 'ask', extra: true }] },
      { rules: [{ action: 'read', resource: 'x\u0000y', effect: 'ask' }] },
      { rules: Array.from({ length: 65 }, (_, index) => ({ action: 'read', resource: `r${index}`, effect: 'ask' })) }
    ];
    for (const candidate of invalid) {
      await expect(
        run.runtime.nativeSessions.updatePermissions(reference, {
          operationId: operationId(),
          expectedRevision: (await run.runtime.nativeSessions.getPermissions(reference)).revision,
          rules: candidate.rules as never
        })
      ).rejects.toMatchObject({ reasonCode: 'invalid_permissions' });
    }
    expect(run.server.sessionPatches).toHaveLength(1);
    await run.runtime.close();
  });

  it('does not treat a 2xx without matching readback as applied and keeps the claim', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        beforeSessionPatch() {
          return new Response(null, { status: 204 });
        }
      }
    });
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'permission readback' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const reference = first.nativeSessionRef!;
    const initial = await run.runtime.nativeSessions.getPermissions(reference);
    const operation = operationId();
    const receipt = await run.runtime.nativeSessions.updatePermissions(reference, {
      operationId: operation,
      expectedRevision: initial.revision,
      rules: [{ action: 'read', resource: 'never-applied.txt', effect: 'ask' }]
    });
    expect(receipt.status).toBe('unknown');
    expect(receipt.reasonCode).toBe('permission_readback_mismatch');
    expect(run.server.sessionPatches).toHaveLength(1);

    const replay = await run.runtime.nativeSessions.updatePermissions(reference, {
      operationId: operation,
      expectedRevision: initial.revision,
      rules: [{ action: 'read', resource: 'never-applied.txt', effect: 'ask' }]
    });
    expect(replay.status).toBe('unknown');
    expect(run.server.sessionPatches).toHaveLength(1);

    const blocked = await run.runtime.nativeSessions.updatePermissions(reference, {
      operationId: operationId(),
      expectedRevision: initial.revision,
      rules: []
    });
    expect(blocked.status).toBe('busy');
    expect(blocked.reasonCode).toBe('session_busy');
    expect(run.server.sessionPatches).toHaveLength(1);
    await run.runtime.close();
  });

  it('keeps an unknown lost permission response and refuses a Session already in use', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let calls = 0;
    const run = harness(root, {
      hooks: {
        beforeSessionPatch() {
          return 'throw';
        },
        onPrompt(context) {
          calls += 1;
          if (calls > 1) {
            const permission = {
              id: 'perm_permission_busy',
              sessionID: context.session.id,
              action: 'file.write',
              resources: ['notes.txt']
            };
            context.addPermission(permission);
            context.emit({ type: 'permission.asked', data: permission });
            return;
          }
          context.started();
          context.complete('succeeded');
        }
      }
    });
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'permission lost' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const reference = first.nativeSessionRef!;
    const initial = await run.runtime.nativeSessions.getPermissions(reference);
    const lost = await run.runtime.nativeSessions.updatePermissions(reference, {
      operationId: operationId(),
      expectedRevision: initial.revision,
      rules: [{ action: 'read', resource: 'lost.txt', effect: 'ask' }]
    });
    expect(lost.status).toBe('unknown');
    expect(lost.reasonCode).toBe('permission_update_unknown');

    const sameSession = await start(run, runtimeId, { text: 'blocked by unknown claim' }, {
      nativeSessionRef: reference
    });
    expect(sameSession.status).toBe('busy');
    expect(sameSession.reasonCode).toBe('session_busy');

    const active = await start(run, runtimeId, { text: 'occupy a second Session' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(active.executionId!);
      return value.state === 'waiting' ? value : undefined;
    });
    const activePermissions = await run.runtime.nativeSessions.getPermissions(
      active.nativeSessionRef!
    );
    const busy = await run.runtime.nativeSessions.updatePermissions(active.nativeSessionRef!, {
      operationId: operationId(),
      expectedRevision: activePermissions.revision,
      rules: []
    });
    expect(busy.status).toBe('busy');
    expect(busy.reasonCode).toBe('session_busy');
    expect(run.server.sessionPatches).toHaveLength(1);
    await run.runtime.close();
  });

  it('denies permission access before any native read or write', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const authorizer: RuntimeAuthorizer = {
      authorize(action) {
        if (action === 'session.permissions.get' || action === 'session.permissions.update') {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'permission policy denied',
            'runtime_preparation_denied'
          );
        }
      }
    };
    const run = harness(root, { authorizer });
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'permission denied' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const reference = first.nativeSessionRef!;
    await expect(run.runtime.nativeSessions.getPermissions(reference)).rejects.toMatchObject({
      reasonCode: 'runtime_preparation_denied'
    });
    await expect(
      run.runtime.nativeSessions.updatePermissions(reference, {
        operationId: operationId(),
        expectedRevision: 'perm_sha256:unknown',
        rules: [{ action: 'read', resource: 'denied.txt', effect: 'ask' }]
      })
    ).rejects.toMatchObject({ reasonCode: 'runtime_preparation_denied' });
    expect(run.server.sessionPatches).toHaveLength(0);
    expect(
      run.db.prepare('SELECT COUNT(*) AS count FROM runtime_permission_operations').get()
    ).toMatchObject({ count: 0 });
    await run.runtime.close();
  });

  it('uses a matching live managed context to read the original owned Session', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const firstRun = harness(root);
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'context fallback' });
    await waitFor(async () => {
      const value = await firstRun.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const reference = first.nativeSessionRef!;
    await firstRun.runtime.close();

    let next = 0;
    const secondSpawner = firstRun.spawner;
    const second = createRuntimeModule({
      database: firstRun.db as unknown as RuntimeDatabase,
      dataRoot: root,
      probeVersion: async () => 'v2.2.7',
      secretReader: {
        async read(_context, credentialId) {
          return { credentialId, version: 7, value: SECRET };
        }
      } satisfies RuntimeSecretReader,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      processSpawner: secondSpawner,
      findFreePort: async () => secondSpawner.nextPort(),
      fetchImpl: firstRun.server.fetchImpl,
      metadataPollIntervalMs: 1,
      moveConfirmIntervalMs: 1,
      idFactory: () => `00000000-0000-4000-9000-${String(++next).padStart(12, '0')}`
    });
    try {
      const preparation = await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      expect(preparation.runtimeId).toBe(runtimeId);
      const policy = await second.nativeSessions.getPermissions(reference);
      expect(policy.nativeSessionRef).toEqual(reference);
      expect(policy.rules).toBeNull();
      const applied = await second.nativeSessions.updatePermissions(reference, {
        operationId: operationId(),
        expectedRevision: policy.revision,
        rules: [{ action: 'read', resource: 'fallback.txt', effect: 'ask' }]
      });
      expect(applied.status).toBe('applied');
      expect(applied.policy?.rules).toEqual([
        { action: 'read', resource: 'fallback.txt', effect: 'ask' }
      ]);
    } finally {
      await second.close();
    }
  });

  it('does not release a dispatch-unknown permission operation even when the target is observed', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let patches = 0;
    const run = harness(root, {
      hooks: {
        beforeSessionPatch(session, body) {
          patches += 1;
          if (patches === 1) {
            session.permissions = body.permissions;
            return 'throw';
          }
          return undefined;
        }
      }
    });
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'permission converge' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const reference = first.nativeSessionRef!;
    const initial = await run.runtime.nativeSessions.getPermissions(reference);
    const operation = operationId();
    const target = [{ action: 'read', resource: 'converge.txt', effect: 'ask' }];
    const lost = await run.runtime.nativeSessions.updatePermissions(reference, {
      operationId: operation,
      expectedRevision: initial.revision,
      rules: target
    });
    expect(lost.status).toBe('unknown');
    expect(run.server.sessionPatches).toHaveLength(1);

    const replayed = await run.runtime.nativeSessions.updatePermissions(reference, {
      operationId: operation,
      expectedRevision: initial.revision,
      rules: target
    });
    expect(replayed.status).toBe('unknown');
    expect(replayed.reasonCode).toBe('permission_update_unknown');
    expect(run.server.sessionPatches).toHaveLength(1);

    const blocked = await run.runtime.nativeSessions.updatePermissions(reference, {
      operationId: operationId(),
      expectedRevision: initial.revision,
      rules: []
    });
    expect(blocked.status).toBe('busy');
    expect(blocked.reasonCode).toBe('session_busy');
    expect(run.server.sessionPatches).toHaveLength(1);
    await run.runtime.close();
  });

  it('reconciles an unknown execution through a matching live context without prompting again', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let losePrompt = false;
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return losePrompt ? 'throw' : undefined;
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'fallback base' });
    await waitFor(async () => {
      const value = await firstRun.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    losePrompt = true;
    const second = await start(firstRun, runtimeId, { text: 'fallback unknown' }, {
      nativeSessionRef: first.nativeSessionRef!
    });
    expect(second.status).toBe('unknown');
    expect(firstRun.server.prompts).toHaveLength(2);
    await firstRun.runtime.close();

    let next = 0;
    const secondRun = createRuntimeModule({
      database: firstRun.db as unknown as RuntimeDatabase,
      dataRoot: root,
      probeVersion: async () => 'v2.2.7',
      secretReader: {
        async read(_context, credentialId) {
          return { credentialId, version: 7, value: SECRET };
        }
      } satisfies RuntimeSecretReader,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      processSpawner: firstRun.spawner,
      findFreePort: async () => firstRun.spawner.nextPort(),
      fetchImpl: firstRun.server.fetchImpl,
      metadataPollIntervalMs: 1,
      moveConfirmIntervalMs: 1,
      idFactory: () => `00000000-0000-4000-a000-${String(++next).padStart(12, '0')}`
    });
    try {
      await secondRun.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const reconciled = await secondRun.executions.reconcile(second.executionId!);
      expect(reconciled.state).toBe('unknown');
      expect(firstRun.server.prompts).toHaveLength(2);
    } finally {
      await secondRun.close();
    }
  });

  it('converges an acknowledged permission readback mismatch when the target appears', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let patches = 0;
    const run = harness(root, {
      hooks: {
        beforeSessionPatch() {
          patches += 1;
          // First response is 2xx but does not apply. The later observation is
          // used only for the same operation's acknowledged query.
          return patches === 1 ? new Response(null, { status: 204 }) : undefined;
        }
      }
    });
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'permission acknowledged convergence' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const reference = first.nativeSessionRef!;
    const initial = await run.runtime.nativeSessions.getPermissions(reference);
    const target = [{ action: 'read', resource: 'acknowledged.txt', effect: 'ask' }];
    const operation = operationId();
    const mismatch = await run.runtime.nativeSessions.updatePermissions(reference, {
      operationId: operation,
      expectedRevision: initial.revision,
      rules: target
    });
    expect(mismatch.status).toBe('unknown');
    expect(mismatch.reasonCode).toBe('permission_readback_mismatch');
    expect(run.server.sessionPatches).toHaveLength(1);

    const session = run.server.sessions.get(reference.sessionId)!;
    session.permissions = target;
    const converged = await run.runtime.nativeSessions.updatePermissions(reference, {
      operationId: operation,
      expectedRevision: initial.revision,
      rules: target
    });
    expect(converged.status).toBe('applied');
    expect(converged.policy?.rules).toEqual(target);
    expect(run.server.sessionPatches).toHaveLength(1);

    const next = await run.runtime.nativeSessions.updatePermissions(reference, {
      operationId: operationId(),
      expectedRevision: converged.policy!.revision,
      rules: []
    });
    expect(next.status).toBe('applied');
    expect(run.server.sessionPatches).toHaveLength(2);
    expect(patches).toBe(2);
    await run.runtime.close();
  });

  it('converges only an acknowledged legacy null no-op with closed old senders', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root);
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'legacy null base' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const reference = first.nativeSessionRef!;
    const initial = await run.runtime.nativeSessions.getPermissions(reference);
    const applied = await run.runtime.nativeSessions.updatePermissions(reference, {
      operationId: operationId(),
      expectedRevision: initial.revision,
      rules: [{ action: 'read', resource: 'legacy-null.txt', effect: 'ask' }]
    });
    expect(applied.status).toBe('applied');
    const policy = await run.runtime.nativeSessions.getPermissions(reference);

    const insertLegacy = (operation: string, createdAt: string) => {
      const requestHash = nativeHash({
        session: reference.sessionId,
        expectedRevision: policy.revision,
        rules: null
      });
      const receipt = JSON.stringify({
        contractVersion: WORKBENCH_CONTRACT_VERSION,
        operationId: operation,
        nativeSessionRef: reference,
        status: 'unknown',
        reasonCode: 'permission_readback_mismatch'
      });
      run.db.prepare(
        `INSERT INTO runtime_permission_operations
         (operation_id, native_session_id, runtime_id, expected_revision, request_hash,
          status, receipt_json, phase, sender_process_id, target_rules_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'unknown', ?, 'acknowledged', NULL, 'null', ?, ?)`
      ).run(operation, reference.sessionId, reference.runtimeId, policy.revision, requestHash, receipt, createdAt, createdAt);
      run.db.prepare(
        `INSERT INTO runtime_session_claims
         (native_session_id, claim_id, kind, created_at) VALUES (?, ?, 'permission', ?)`
      ).run(reference.sessionId, operation, createdAt);
    };

    run.db.prepare(
      `INSERT INTO runtime_processes
       (process_id, runtime_id, scope_id, snapshot_hash, pid, port, config_dir, data_dir,
        state_dir, cache_dir, state, created_at, last_used_at)
       VALUES ('legacy-closed-process', ?, ?, ?, 99999, 1, '/c', '/d', '/s', '/k',
               'closed', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z')`
    ).run(
      reference.runtimeId,
      (run.db.prepare('SELECT scope_id FROM runtime_sessions WHERE native_session_id = ?').get(reference.sessionId) as { scope_id: string }).scope_id,
      (run.db.prepare('SELECT snapshot_hash FROM runtime_sessions WHERE native_session_id = ?').get(reference.sessionId) as { snapshot_hash: string }).snapshot_hash
    );

    const legacyOperation = operationId();
    insertLegacy(legacyOperation, '2001-01-01T00:00:00.000Z');
    const converged = await run.runtime.nativeSessions.updatePermissions(reference, {
      operationId: legacyOperation,
      expectedRevision: policy.revision,
      rules: null
    });
    expect(converged.status).toBe('rejected');
    expect(converged.reasonCode).toBe('permission_clear_unsupported');
    expect(
      run.db.prepare('SELECT status FROM runtime_permission_operations WHERE operation_id = ?').get(legacyOperation)
    ).toMatchObject({ status: 'rejected' });
    expect(
      run.db.prepare('SELECT COUNT(*) AS count FROM runtime_session_claims WHERE claim_id = ?').get(legacyOperation)
    ).toMatchObject({ count: 0 });

    const unprovenOperation = operationId();
    insertLegacy(unprovenOperation, '1900-01-01T00:00:00.000Z');
    const unproven = await run.runtime.nativeSessions.updatePermissions(reference, {
      operationId: unprovenOperation,
      expectedRevision: policy.revision,
      rules: null
    });
    expect(unproven.status).toBe('unknown');
    expect(
      run.db.prepare('SELECT COUNT(*) AS count FROM runtime_session_claims WHERE claim_id = ?').get(unprovenOperation)
    ).toMatchObject({ count: 1 });
    expect(run.server.sessionPatches).toHaveLength(1);
    await run.runtime.close();
  });

  it('recovers a confirmed original input once and records a real interrupted terminal', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onRecoveryWake(context) {
          setTimeout(() => context.started(), 5);
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'original accepted recovery input' });
    expect(first.status).toBe('unknown');
    const executionId = first.executionId!;
    const inputId = firstRun.server.prompts[0]!.body.id as string;
    const sessionId = first.nativeSessionRef!.sessionId;
    const usersBefore = firstRun.server.messages
      .get(sessionId)!
      .filter((message) => message.type === 'user').length;
    await firstRun.runtime.close();

    const second = secondRuntime(firstRun, root);
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const recoveryOperation = operationId();
      const receipt = await second.executions.recoverExecution(executionId, {
        operationId: recoveryOperation,
        intent: 'cancel'
      });
      expect(receipt.status).toBe('resolved');
      expect(receipt.snapshot).toMatchObject({
        state: 'interrupted',
        reasonCode: 'recovery_cancelled'
      });
      const recoveryPrompts = firstRun.server.prompts.filter(
        (prompt) => prompt.body.resume === true
      );
      expect(recoveryPrompts).toHaveLength(1);
      expect(recoveryPrompts[0]!.body).toMatchObject({
        id: inputId,
        delivery: 'queue',
        resume: true
      });
      const usersAfter = firstRun.server.messages
        .get(sessionId)!
        .filter((message) => message.type === 'user');
      expect(usersAfter).toHaveLength(usersBefore);
      expect(usersAfter.filter((message) => message.id === inputId)).toHaveLength(1);
      expect(firstRun.server.sessions.size).toBe(1);

      const replay = await second.executions.recoverExecution(executionId, {
        operationId: recoveryOperation,
        intent: 'cancel'
      });
      expect(replay).toEqual(receipt);
      expect(
        firstRun.server.prompts.filter((prompt) => prompt.body.resume === true)
      ).toHaveLength(1);
      const conflict = await second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      expect(conflict.status).toBe('rejected');
      expect(conflict.reasonCode).toBe('recovery_operation_conflict');

      const events = await second.executions.events(executionId, 0, 200);
      expect(
        events.events.some(
          (event) =>
            event.kind === 'terminal' &&
            event.data.outcome === 'interrupted' &&
            event.data.recovery === true
        )
      ).toBe(true);
    } finally {
      await second.close();
    }
  });

  it('recovers even when the wake response is lost after admission and started', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        recoveryPromptResponse: 'throw',
        onRecoveryWake(context) {
          setTimeout(() => context.started(), 5);
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'lost recovery ack base' });
    const executionId = first.executionId!;
    await firstRun.runtime.close();
    const second = secondRuntime(firstRun, root);
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const receipt = await second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      expect(receipt.status).toBe('resolved');
      expect(receipt.snapshot?.state).toBe('interrupted');
      expect(
        firstRun.server.prompts.filter((prompt) => prompt.body.resume === true)
      ).toHaveLength(1);
    } finally {
      await second.close();
    }
  });

  it('denies recovery before any Native read or wake', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const authorizer: RuntimeAuthorizer = {
      authorize(action) {
        if (action === 'execution.recover') {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'recovery denied',
            'runtime_preparation_denied'
          );
        }
      }
    };
    const run = harness(root, { authorizer });
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'deny recovery' });
    await run.runtime.close();
    const second = secondRuntime(run, root, { authorizer });
    try {
      await expect(
        second.executions.recoverExecution(first.executionId!, {
          operationId: operationId(),
          intent: 'cancel'
        })
      ).rejects.toMatchObject({ reasonCode: 'runtime_preparation_denied' });
      expect(run.server.prompts).toHaveLength(1);
    } finally {
      await second.close();
    }
  });

  it('rejects recovery with a newer user input, pending inbox or pending approval', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'strict recovery base' });
    const executionId = first.executionId!;
    const sessionId = first.nativeSessionRef!.sessionId;
    const inputId = firstRun.server.prompts[0]!.body.id as string;
    await firstRun.runtime.close();
    const second = secondRuntime(firstRun, root);
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const promptsBefore = firstRun.server.prompts.length;
      firstRun.server.messages.get(sessionId)!.push({
        id: 'msg_newer_user_recovery',
        sessionID: sessionId,
        type: 'user',
        time: { created: Date.now() + 1000 },
        payload: { text: 'newer input' },
        delivery: 'queue'
      });
      const newer = await second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      expect(newer).toMatchObject({ status: 'rejected', reasonCode: 'recovery_newer_input' });
      expect(firstRun.server.prompts).toHaveLength(promptsBefore);

      firstRun.server.messages.set(
        sessionId,
        firstRun.server.messages.get(sessionId)!.filter((message) => message.id !== 'msg_newer_user_recovery')
      );
      firstRun.server.seedInbox(sessionId, {
        id: inputId,
        sessionID: sessionId,
        type: 'user',
        timeCreated: Date.now()
      });
      const inbox = await second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      expect(inbox).toMatchObject({ status: 'rejected', reasonCode: 'recovery_inbox_pending' });
      firstRun.server.inbox.get(sessionId)!.splice(0);

      firstRun.server.seedPermission(sessionId, {
        id: 'perm_recovery_pending',
        sessionID: sessionId,
        action: 'read',
        resources: ['pending.txt']
      });
      const approval = await second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      expect(approval).toMatchObject({
        status: 'rejected',
        reasonCode: 'recovery_approval_pending'
      });
      expect(firstRun.server.prompts).toHaveLength(promptsBefore);
    } finally {
      await second.close();
    }
  });

  it('keeps one wake and an unknown claim when no real terminal arrives', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onRecoveryWake() {
          // Admission returns the original user but no started/terminal.
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'recovery timeout base' });
    const executionId = first.executionId!;
    await firstRun.runtime.close();
    const second = secondRuntime(firstRun, root, { recoveryTimeoutMs: 100 });
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const operation = operationId();
      const unknown = await second.executions.recoverExecution(executionId, {
        operationId: operation,
        intent: 'cancel'
      });
      expect(unknown.status).toBe('unknown');
      expect(unknown.reasonCode).toBe('recovery_terminal_not_observed');
      expect(
        firstRun.server.prompts.filter((prompt) => prompt.body.resume === true)
      ).toHaveLength(1);
      const replay = await second.executions.recoverExecution(executionId, {
        operationId: operation,
        intent: 'cancel'
      });
      expect(replay.status).toBe('unknown');
      expect(
        firstRun.server.prompts.filter((prompt) => prompt.body.resume === true)
      ).toHaveLength(1);
      const blocked = await second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      expect(blocked).toMatchObject({
        status: 'rejected',
        reasonCode: 'recovery_operation_conflict'
      });
      const snapshot = await second.executions.observe(executionId);
      expect(snapshot.state).toBe('unknown');
      expect(
        firstRun.db
          .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
          .get(executionId)
      ).toMatchObject({ claim_active: 1 });
    } finally {
      await second.close();
    }
  });

  it('classifies an already-ended recovered input from real messages without a wake', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'already ended recovery' });
    const executionId = first.executionId!;
    const sessionId = first.nativeSessionRef!.sessionId;
    const session = firstRun.server.sessions.get(sessionId)!;
    firstRun.server.messages.get(sessionId)!.push({
      id: 'msg_already_ended_assistant',
      sessionID: sessionId,
      type: 'assistant',
      time: { created: Date.now(), completed: Date.now() },
      agent: session.agent,
      model: session.model,
      content: [{ type: 'text', text: 'already finished' }],
      finish: 'stop'
    });
    session.time = {
      created: session.time?.created ?? 1,
      updated: Date.now(),
      busy: Date.now() - 100,
      idle: Date.now()
    };
    await firstRun.runtime.close();
    const second = secondRuntime(firstRun, root);
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const receipt = await second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      expect(receipt).toMatchObject({
        status: 'resolved',
        reasonCode: 'recovery_native_succeeded',
        snapshot: { state: 'succeeded' }
      });
      expect(
        firstRun.server.prompts.filter((prompt) => prompt.body.resume === true)
      ).toHaveLength(0);
    } finally {
      await second.close();
    }
  });

  it('classifies an aborted final assistant as failed even after a native success terminal', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onInterrupt() {
          return false;
        },
        onRecoveryWake(context) {
          setTimeout(() => context.complete('succeeded'), 5);
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'aborted recovery base' });
    const executionId = first.executionId!;
    const sessionId = first.nativeSessionRef!.sessionId;
    const session = firstRun.server.sessions.get(sessionId)!;
    firstRun.server.messages.get(sessionId)!.push({
      id: 'msg_aborted_recovery_assistant',
      sessionID: sessionId,
      type: 'assistant',
      time: { created: Date.now(), completed: Date.now() },
      agent: session.agent,
      model: session.model,
      content: [],
      finish: 'error',
      error: { type: 'aborted', message: 'Step interrupted' }
    });
    await firstRun.runtime.close();
    const second = secondRuntime(firstRun, root);
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const receipt = await second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      expect(receipt).toMatchObject({
        status: 'resolved',
        reasonCode: 'recovery_native_aborted',
        snapshot: { state: 'failed' }
      });
      const events = await second.executions.events(executionId, 0, 200);
      const terminal = events.events.find((event) => event.kind === 'terminal');
      expect(terminal?.data).toMatchObject({
        outcome: 'failed',
        recovery: true,
        nativeTerminal: 'succeeded'
      });
    } finally {
      await second.close();
    }
  });

  it('does not end a turn from a late terminal before the current started boundary', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let turn = 0;
    const run = harness(root, {
      hooks: {
        onPrompt(context) {
          turn += 1;
          if (turn === 1) {
            context.started();
            context.complete('succeeded');
            return;
          }
          const aggregate = `session:${context.session.id}`;
          context.emit({
            type: 'session.execution.interrupted',
            data: {},
            durable: { aggregateID: aggregate, seq: 10, version: 1 }
          });
          context.started();
          context.emit({
            type: 'session.text.delta',
            data: { assistantMessageID: 'msg_current_started_turn', ordinal: 0, delta: 'current' }
          });
          context.complete('succeeded');
        }
      }
    });
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'first started boundary' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const second = await start(run, runtimeId, { text: 'second started boundary' }, {
      nativeSessionRef: first.nativeSessionRef!
    });
    const snapshot = await waitFor(async () => {
      const value = await run.runtime.executions.observe(second.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    expect(snapshot.state).toBe('succeeded');
    const events = await allEvents(run, second.executionId!);
    expect(events.filter((event) => event.kind === 'terminal')).toHaveLength(1);
    expect(events.some((event) => event.data.delta === 'current')).toBe(true);
    await run.runtime.close();
  });

  it('issues a deferred interrupt after an ACK when reconcile already marked the input unknown', async () => {
    let release: (() => void) | undefined;
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        beforePrompt(session, body) {
          return new Promise((resolve) => {
            release = () =>
              resolve(
                Response.json({
                  data: {
                    id: body.id,
                    sessionID: session.id,
                    time: { created: Date.now() },
                    type: 'user',
                    payload: { text: body.text },
                    delivery: 'queue'
                  }
                })
              );
          });
        }
      }
    });
    const runtimeId = await registered(run);
    const operation = operationId();
    const starting = run.runtime.executions.start({
      operationId: operation,
      runtimeId,
      workspaceDirectory: root,
      input: { text: 'deferred interrupt after ack' },
      settings: settings()
    });
    await waitFor(async () => (run.server.prompts.length === 1 ? true : undefined));
    const pending = await run.runtime.executions.getOperation(operation);
    const executionId = pending.executionId!;
    await run.runtime.executions.interrupt(executionId, operationId());
    run.db.prepare(
      `UPDATE runtime_executions SET state = 'unknown', reason_code = 'native_input_unverified'
       WHERE execution_id = ?`
    ).run(executionId);
    release?.();
    await starting;
    const terminal = await waitFor(async () => {
      const value = await run.runtime.executions.observe(executionId);
      return value.state === 'interrupted' ? value : undefined;
    });
    expect(terminal.state).toBe('interrupted');
    await run.runtime.close();
  });

  it('does not finish a turn when the final route is unverified', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        onPrompt(context) {
          const message = context.assistantMessage({ model: undefined });
          context.addMessage(message);
          context.started();
          context.emit({
            type: 'session.text.delta',
            data: { assistantMessageID: message.id, ordinal: 0, delta: 'unverified route' }
          });
          context.complete('succeeded');
        }
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'unverified final route' });
    const snapshot = await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'unknown' ? value : undefined;
    });
    expect(snapshot.reasonCode).toBe('route_unverified');
    const reconciled = await run.runtime.executions.reconcile(receipt.executionId!);
    expect(reconciled.state).toBe('unknown');
    expect(reconciled.reasonCode).toBe('route_unverified');
    expect(
      run.db
        .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
        .get(receipt.executionId!)
    ).toMatchObject({ claim_active: 1 });
    await run.runtime.close();
  });

  it('delivers earlier tool calls and usage in a reconcile final snapshot', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        }
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'multi-assistant reconcile snapshot' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'unknown' ? value : undefined;
    });
    const sessionId = receipt.nativeSessionRef!.sessionId;
    const session = run.server.sessions.get(sessionId)!;
    run.server.seedMessage(sessionId, {
      id: 'msg_tool_snapshot_earlier',
      type: 'assistant',
      time: { created: Date.now() + 1, completed: Date.now() + 1 },
      agent: session.agent,
      model: session.model,
      content: [
        { type: 'tool', id: 'tc_snapshot_tool', name: 'read', executed: true, state: { status: 'completed' } }
      ],
      tokens: { input: 3, output: 1, reasoning: 0, cache: { read: 2, write: 0 } },
      cost: 0.01,
      finish: 'tool-calls'
    });
    run.server.seedMessage(sessionId, {
      id: 'msg_text_snapshot_final',
      type: 'assistant',
      time: { created: Date.now() + 2, completed: Date.now() + 2 },
      agent: session.agent,
      model: session.model,
      content: [{ type: 'text', text: 'final text after tool' }],
      tokens: { input: 4, output: 2, reasoning: 1, cache: { read: 0, write: 1 } },
      cost: 0.02,
      finish: 'stop'
    });
    session.time = { created: session.time?.created ?? 1, updated: Date.now(), idle: Date.now() };
    const reconciled = await run.runtime.executions.reconcile(receipt.executionId!);
    expect(reconciled.state).toBe('succeeded');
    const events = await allEvents(run, receipt.executionId!);
    const final = events.find(
      (event) => event.data.reconciled === true && typeof event.data.finalText === 'string'
    );
    expect(final?.data.assistantMessageIds).toEqual([
      'msg_tool_snapshot_earlier',
      'msg_text_snapshot_final'
    ]);
    expect((final?.data.toolCalls as Array<Record<string, unknown>>)[0]?.name).toBe('read');
    expect((final?.data.usage as Record<string, unknown>).tokens).toMatchObject({
      input: 7,
      output: 3,
      reasoning: 1,
      cacheRead: 2,
      cacheWrite: 1
    });
    await run.runtime.close();
  });

  it('runs only one control for concurrent repeats of the same recovery operation', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onRecoveryWake(context) {
          setTimeout(() => context.started(), 5);
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'concurrent recovery base' });
    const executionId = first.executionId!;
    await firstRun.runtime.close();
    const second = secondRuntime(firstRun, root);
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const operation = operationId();
      const receipts = await Promise.all([
        second.executions.recoverExecution(executionId, { operationId: operation, intent: 'cancel' }),
        second.executions.recoverExecution(executionId, { operationId: operation, intent: 'cancel' })
      ]);
      expect(receipts.filter((receipt) => receipt.status === 'resolved')).toHaveLength(1);
      expect(
        firstRun.server.prompts.filter((prompt) => prompt.body.resume === true)
      ).toHaveLength(1);
    } finally {
      await second.close();
    }
  });

  it('keeps recovery unknown when a terminal arrives without a new idle', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onInterrupt() {
          return false;
        },
        onRecoveryWake(context) {
          const aggregate = `session:${context.session.id}`;
          context.emit({
            type: 'session.execution.started',
            created: 100,
            data: {},
            durable: { aggregateID: aggregate, seq: 998, version: 1 }
          });
          context.emit({
            type: 'session.execution.succeeded',
            created: 120,
            data: {},
            durable: { aggregateID: aggregate, seq: 999, version: 1 }
          });
          // Simulate a missing public projection: keep the current started busy,
          // but omit the terminal idle.
          const session = context.session;
          session.outcome = 'succeeded';
          session.time = {
            created: session.time?.created ?? 1,
            updated: Date.now(),
            busy: 100
          };
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'no idle recovery base' });
    const executionId = first.executionId!;
    await firstRun.runtime.close();
    const second = secondRuntime(firstRun, root, { recoveryTimeoutMs: 100 });
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const receipt = await second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      expect(receipt.status).toBe('unknown');
      expect(receipt.reasonCode).toBe('recovery_idle_not_observed');
    } finally {
      await second.close();
    }
  });

  it('does not treat a completed tool-calls assistant as an already-ended success', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'tool calls already ended base' });
    const executionId = first.executionId!;
    const sessionId = first.nativeSessionRef!.sessionId;
    const session = firstRun.server.sessions.get(sessionId)!;
    firstRun.server.messages.get(sessionId)!.push({
      id: 'msg_tool_calls_already_ended',
      sessionID: sessionId,
      type: 'assistant',
      time: { created: Date.now(), completed: Date.now() },
      agent: session.agent,
      model: session.model,
      content: [{ type: 'tool', id: 'tc_already', name: 'read', executed: true }],
      finish: 'tool-calls'
    });
    session.time = { created: 1, updated: Date.now(), busy: 1, idle: Date.now() };
    await firstRun.runtime.close();
    const second = secondRuntime(firstRun, root);
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const receipt = await second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      expect(receipt).toMatchObject({
        status: 'rejected',
        reasonCode: 'recovery_native_outcome_unverified'
      });
      expect(
        firstRun.server.prompts.filter((prompt) => prompt.body.resume === true)
      ).toHaveLength(0);
    } finally {
      await second.close();
    }
  });

  it('registers and closes recovery admission before any wake or recovery write', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let runRef: Harness;
    let releaseInbox: (() => void) | undefined;
    let inboxStarted = false;
    const fetchImpl = async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/inbox') && init?.method !== 'POST') {
        inboxStarted = true;
        await new Promise<void>((resolve) => { releaseInbox = resolve; });
      }
      return runRef.server.fetchImpl(input, init);
    };
    const firstRun = harness(root, {
      fetchImpl,
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onRecoveryWake(context) {
          setTimeout(() => context.started(), 5);
        }
      }
    });
    runRef = firstRun;
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'close admission recovery base' });
    const executionId = first.executionId!;
    await firstRun.runtime.close();
    const second = secondRuntime(firstRun, root, { fetchImpl });
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const operation = operationId();
      const recovery = second.executions.recoverExecution(executionId, {
        operationId: operation,
        intent: 'cancel'
      });
      while (!inboxStarted) await new Promise((resolve) => setTimeout(resolve, 5));
      const closing = second.close();
      releaseInbox?.();
      const receipt = await recovery;
      await closing;
      expect(receipt.status).toBe('rejected');
      expect(receipt.reasonCode).toBe('runtime_closed');
      expect(
        firstRun.db.prepare('SELECT COUNT(*) AS count FROM runtime_execution_recoveries WHERE recovery_operation_id = ?').get(operation)
      ).toMatchObject({ count: 0 });
      expect(
        firstRun.server.prompts.filter((prompt) => prompt.body.resume === true)
      ).toHaveLength(0);
    } finally {
      await second.close();
    }
  });

  it('retains unresolved execution ownership and Session claim on close', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        onPrompt(context) {
          const permission = {
            id: 'perm_close_owner',
            sessionID: context.session.id,
            action: 'file.write',
            resources: ['close.txt']
          };
          context.addPermission(permission);
          context.emit({ type: 'permission.asked', data: permission });
        }
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'close ownership' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'waiting' ? value : undefined;
    });
    await run.runtime.close();
    expect(
      run.db
        .prepare('SELECT state, reason_code, claim_active FROM runtime_executions WHERE execution_id = ?')
        .get(receipt.executionId!)
    ).toMatchObject({
      state: 'unknown',
      reason_code: 'runtime_closed',
      claim_active: 1
    });
    expect(
      run.db
        .prepare('SELECT native_session_id, claim_id, kind FROM runtime_session_claims')
        .get()
    ).toMatchObject({
      native_session_id: receipt.nativeSessionRef!.sessionId,
      claim_id: receipt.executionId,
      kind: 'execution'
    });
  });

  it('replays approval_not_found instead of turning a missing request into success', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        onPrompt(context) {
          const permission = {
            id: 'perm_present_for_missing_test',
            sessionID: context.session.id,
            action: 'file.write',
            resources: ['present.txt']
          };
          context.addPermission(permission);
          context.emit({ type: 'permission.asked', data: permission });
        }
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'missing approval replay' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'waiting' ? value : undefined;
    });
    const reply = {
      operationId: operationId(),
      requestId: 'perm_does_not_exist',
      decision: 'once' as const
    };
    await expect(
      run.runtime.executions.replyApproval(receipt.executionId!, reply)
    ).rejects.toMatchObject({ reasonCode: 'approval_not_found' });
    await expect(
      run.runtime.executions.replyApproval(receipt.executionId!, reply)
    ).rejects.toMatchObject({ reasonCode: 'approval_not_found' });
    const pending = run.server.permissions.get(receipt.nativeSessionRef!.sessionId)!;
    expect(pending.some((permission) => permission.id === 'perm_present_for_missing_test')).toBe(true);
    await run.runtime.close();
  });

  it('does not allow a direct native move while an execution owns the Session', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const target = temporaryDirectory();
    temporaryDirectories.push(target);
    const run = harness(root, {
      hooks: {
        onPrompt(context) {
          const permission = {
            id: 'perm_move_owner',
            sessionID: context.session.id,
            action: 'file.write',
            resources: ['move.txt']
          };
          context.addPermission(permission);
          context.emit({ type: 'permission.asked', data: permission });
        }
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'direct move ownership' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'waiting' ? value : undefined;
    });
    await expect(
      run.runtime.nativeSessions.moveSession(receipt.nativeSessionRef!.sessionId, target)
    ).rejects.toMatchObject({ reasonCode: 'session_busy' });
    await run.runtime.close();
  });

  it('replays the original busy permission receipt for the same operation', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        onPrompt(context) {
          const permission = {
            id: 'perm_busy_replay',
            sessionID: context.session.id,
            action: 'file.write',
            resources: ['busy.txt']
          };
          context.addPermission(permission);
          context.emit({ type: 'permission.asked', data: permission });
        }
      }
    });
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'busy permission replay' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'waiting' ? value : undefined;
    });
    const reference = receipt.nativeSessionRef!;
    const policy = await run.runtime.nativeSessions.getPermissions(reference);
    const operation = operationId();
    const request = {
      operationId: operation,
      expectedRevision: policy.revision,
      rules: [{ action: 'read', resource: 'busy.txt', effect: 'ask' }] as const
    };
    const first = await run.runtime.nativeSessions.updatePermissions(reference, request);
    expect(first).toMatchObject({ status: 'busy', reasonCode: 'session_busy' });
    const replay = await run.runtime.nativeSessions.updatePermissions(reference, request);
    expect(replay).toEqual(first);
    expect(run.server.sessionPatches).toHaveLength(0);
    await run.runtime.close();
  });

  it('blocks old unknown controls after a new turn owns the Session claim', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let promptCalls = 0;
    let interrupts = 0;
    const run = harness(root, {
      hooks: {
        onInterrupt() {
          interrupts += 1;
          return true;
        },
        onPrompt(context) {
          promptCalls += 1;
          if (promptCalls === 1) return 'throw';
          const permission = {
            id: 'perm_new_turn_owner',
            sessionID: context.session.id,
            action: 'file.write',
            resources: ['new-owner.txt']
          };
          context.addPermission(permission);
          context.emit({ type: 'permission.asked', data: permission });
        }
      }
    });
    const runtimeId = await registered(run);
    const old = await start(run, runtimeId, { text: 'old unknown owner' });
    const oldExecutionId = old.executionId!;
    const sessionId = old.nativeSessionRef!.sessionId;
    run.db.prepare(
      `UPDATE runtime_executions SET claim_active = 0 WHERE execution_id = ?`
    ).run(oldExecutionId);
    run.db.prepare('DELETE FROM runtime_session_claims WHERE native_session_id = ?').run(sessionId);
    const session = run.server.sessions.get(sessionId)!;
    session.time = { created: 1, updated: 2, busy: 1, idle: 2 };
    const newTurn = await start(run, runtimeId, { text: 'new turn owner' }, {
      nativeSessionRef: old.nativeSessionRef!
    });
    expect(newTurn.status).toBe('accepted');
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(newTurn.executionId!);
      return value.state === 'waiting' ? value : undefined;
    });
    const oldInterrupt = await run.runtime.executions.interrupt(oldExecutionId, operationId());
    expect(oldInterrupt).toMatchObject({
      status: 'unknown',
      reasonCode: 'execution_not_owned'
    });
    expect(interrupts).toBe(0);
    await expect(
      run.runtime.executions.replyApproval(oldExecutionId, {
        operationId: operationId(),
        requestId: 'perm_new_turn_owner',
        decision: 'once'
      })
    ).rejects.toMatchObject({ reasonCode: 'approval_ownership_changed' });
    expect(run.server.replies).toHaveLength(0);
    expect((await run.runtime.executions.observe(newTurn.executionId!)).state).toBe('waiting');
    await run.runtime.close();
  });

  it('releases the move reservation claim on normal success', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const firstTarget = temporaryDirectory();
    temporaryDirectories.push(firstTarget);
    const secondTarget = temporaryDirectory();
    temporaryDirectories.push(secondTarget);
    const run = harness(root);
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'move claim release' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const reference = first.nativeSessionRef!;
    const moved = await run.runtime.executions.moveSession(reference, firstTarget);
    expect(moved).toMatchObject(reference);
    expect(moved.directory).toBe(realpathSync(firstTarget));
    const movedAgain = await run.runtime.executions.moveSession(reference, secondTarget);
    expect(movedAgain).toMatchObject(reference);
    expect(movedAgain.directory).toBe(realpathSync(secondTarget));
    await run.runtime.close();
  });

  it('verifies only the original move attempt, with authorization and no second POST', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const target = temporaryDirectory();
    temporaryDirectories.push(target);
    let nativeSession: import('../src/adapters/opencode/protocol.js').NativeSessionInfo | undefined;
    let denyRead = false;
    const run = harness(root, {
      hooks: {
        beforeSessionMove(session) {
          nativeSession = session;
          return new Response(null, { status: 204 });
        }
      },
      moveConfirmTimeoutMs: 50,
      authorizer: {
        authorize(action) {
          if (action === 'session.get' && denyRead) {
            throw new RuntimeModuleError(
              'runtime_forbidden',
              'Session read denied.',
              'session_read_denied'
            );
          }
        }
      }
    });
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'verify move attempt' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const reference = first.nativeSessionRef!;
    const fromDirectory = realpathSync(root);
    const targetDirectory = realpathSync(target);
    const attemptA = operationId();
    const attemptB = operationId();
    await expect(
      run.runtime.executions.moveSessionForAttempt(reference, targetDirectory, attemptA)
    ).resolves.toMatchObject({
      status: 'unresolved',
      reasonCode: 'session_move_unconfirmed'
    });
    expect(run.server.moves).toBe(1);
    await expect(
      run.runtime.executions.verifySessionMove({
        reference,
        attemptId: attemptB,
        fromDirectory,
        targetDirectory
      })
    ).resolves.toEqual({
      status: 'unresolved',
      reasonCode: 'session_move_attempt_mismatch'
    });
    run.db
      .prepare('UPDATE runtime_session_moves SET attempt_id = NULL WHERE native_session_id = ?')
      .run(reference.sessionId);
    await expect(
      run.runtime.executions.verifySessionMove({
        reference,
        attemptId: attemptA,
        fromDirectory,
        targetDirectory
      })
    ).resolves.toEqual({
      status: 'unresolved',
      reasonCode: 'session_move_attempt_mismatch'
    });
    run.db
      .prepare('UPDATE runtime_session_moves SET attempt_id = ? WHERE native_session_id = ?')
      .run(attemptA, reference.sessionId);
    const originalMetadata = nativeSession!.metadata;
    nativeSession!.metadata = { ...originalMetadata, owner: 'other-owner' };
    await expect(
      run.runtime.executions.verifySessionMove({
        reference,
        attemptId: attemptA,
        fromDirectory,
        targetDirectory
      })
    ).resolves.toEqual({
      status: 'unresolved',
      reasonCode: 'session_move_identity_mismatch'
    });
    nativeSession!.metadata = originalMetadata;
    const readsBefore = run.server.requests.filter((entry) =>
      entry.startsWith('GET /api/session/')
    ).length;
    denyRead = true;
    await expect(
      run.runtime.executions.verifySessionMove({
        reference,
        attemptId: attemptA,
        fromDirectory,
        targetDirectory
      })
    ).resolves.toEqual({
      status: 'unresolved',
      reasonCode: 'session_read_denied'
    });
    expect(
      run.server.requests.filter((entry) => entry.startsWith('GET /api/session/')).length
    ).toBe(readsBefore);
    denyRead = false;
    nativeSession!.location = { directory: targetDirectory };
    await expect(
      run.runtime.executions.verifySessionMove({
        reference,
        attemptId: attemptA,
        fromDirectory,
        targetDirectory
      })
    ).resolves.toEqual({
      status: 'confirmed',
      runtimeId: reference.runtimeId,
      sessionId: reference.sessionId,
      directory: targetDirectory
    });
    expect(run.server.moves).toBe(1);
    const readsAfterConfirm = run.server.requests.filter((entry) =>
      entry.startsWith('GET /api/session/')
    ).length;
    denyRead = true;
    await expect(
      run.runtime.executions.verifySessionMove({
        reference,
        attemptId: attemptA,
        fromDirectory,
        targetDirectory
      })
    ).resolves.toEqual({
      status: 'unresolved',
      reasonCode: 'session_read_denied'
    });
    denyRead = false;
    expect(
      run.server.requests.filter((entry) => entry.startsWith('GET /api/session/')).length
    ).toBe(readsAfterConfirm);
    await expect(
      run.runtime.executions.verifySessionMove({
        reference,
        attemptId: attemptA,
        fromDirectory,
        targetDirectory
      })
    ).resolves.toMatchObject({ status: 'confirmed', directory: targetDirectory });
    expect(
      run.server.requests.filter((entry) => entry.startsWith('GET /api/session/')).length
    ).toBe(readsAfterConfirm);
    await expect(
      run.runtime.executions.verifySessionMove({
        reference,
        attemptId: attemptB,
        fromDirectory,
        targetDirectory
      })
    ).resolves.toMatchObject({ status: 'unresolved' });
    expect(run.server.moves).toBe(1);
    run.db
      .prepare(
        'UPDATE runtime_sessions SET last_move_receipt_json = NULL WHERE native_session_id = ?'
      )
      .run(reference.sessionId);
    await expect(
      run.runtime.executions.verifySessionMove({
        reference,
        attemptId: attemptA,
        fromDirectory,
        targetDirectory
      })
    ).resolves.toMatchObject({
      status: 'unresolved',
      reasonCode: 'session_move_not_pending'
    });
    await run.runtime.close();
  });

  it('classifies denied-before-POST as refused and post-POST identity mismatch as unresolved', async () => {
    const deniedRoot = temporaryDirectory();
    temporaryDirectories.push(deniedRoot);
    const deniedTarget = temporaryDirectory();
    temporaryDirectories.push(deniedTarget);
    const denied = harness(deniedRoot, {
      authorizer: {
        authorize(action) {
          if (action === 'execution.move') {
            throw new RuntimeModuleError(
              'runtime_forbidden',
              'Host denied the move.',
              'host_move_denied'
            );
          }
        }
      }
    });
    const deniedRuntime = await registered(denied);
    const deniedFirst = await start(denied, deniedRuntime, { text: 'denied move' });
    await waitFor(async () => {
      const value = await denied.runtime.executions.observe(deniedFirst.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    await expect(
      denied.runtime.executions.moveSessionForAttempt(
        deniedFirst.nativeSessionRef!,
        realpathSync(deniedTarget),
        operationId()
      )
    ).resolves.toEqual({ status: 'refused', reasonCode: 'host_move_denied' });
    expect(denied.server.moves).toBe(0);
    await denied.runtime.close();

    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const target = temporaryDirectory();
    temporaryDirectories.push(target);
    const run = harness(root, {
      hooks: {
        beforeSessionMove(session) {
          session.metadata = { ...session.metadata, owner: 'other-owner' };
        }
      }
    });
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'post identity mismatch' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    await expect(
      run.runtime.executions.moveSessionForAttempt(
        first.nativeSessionRef!,
        realpathSync(target),
        operationId()
      )
    ).resolves.toEqual({
      status: 'unresolved',
      reasonCode: 'session_move_identity_mismatch'
    });
    expect(run.server.moves).toBe(1);
    await run.runtime.close();
  });

  it('keeps an exact rejected reservation as durable proof after a lost caller ACK', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const target = temporaryDirectory();
    temporaryDirectories.push(target);
    const run = harness(root, {
      hooks: {
        beforeSessionMove() {
          return Response.json({ _tag: 'Rejected' }, { status: 400 });
        }
      }
    });
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'rejected move' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const reference = first.nativeSessionRef!;
    const fromDirectory = realpathSync(root);
    const targetDirectory = realpathSync(target);
    const attemptId = operationId();
    await expect(
      run.runtime.executions.moveSessionForAttempt(
        reference,
        targetDirectory,
        attemptId
      )
    ).resolves.toEqual({ status: 'refused', reasonCode: 'session_move_rejected' });
    expect(run.server.moves).toBe(1);
        await expect(
      run.runtime.executions.verifySessionMove({
        reference,
        attemptId: attemptId,
        fromDirectory,
        targetDirectory
      })
    ).resolves.toEqual({ status: 'rejected', reasonCode: 'session_move_rejected' });
    await expect(
      run.runtime.executions.verifySessionMove({
        reference,
        attemptId: operationId(),
        fromDirectory,
        targetDirectory
      })
    ).resolves.toMatchObject({ status: 'unresolved' });
    expect(run.server.moves).toBe(1);
    await run.runtime.close();
  });

  it('does not let a rejected attempt interfere with a real same-endpoint successor', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const target = temporaryDirectory();
    temporaryDirectories.push(target);
    let moves = 0;
    const run = harness(root, {
      moveConfirmTimeoutMs: 30,
      hooks: {
        beforeSessionMove() {
          moves += 1;
          if (moves === 1) {
            return Response.json({ _tag: 'Rejected' }, { status: 400 });
          }
          if (moves === 2) {
            return new Response(null, { status: 204 });
          }
          return undefined;
        }
      }
    });
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'same endpoint successor' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const reference = first.nativeSessionRef!;
    const fromDirectory = realpathSync(root);
    const targetDirectory = realpathSync(target);
    const attemptA = operationId();
    const attemptB = operationId();
    await expect(
      run.runtime.executions.moveSessionForAttempt(
        reference,
        targetDirectory,
        attemptA
      )
    ).resolves.toEqual({ status: 'refused', reasonCode: 'session_move_rejected' });
    await expect(
      run.runtime.executions.moveSessionForAttempt(
        reference,
        targetDirectory,
        attemptB
      )
    ).resolves.toEqual({
      status: 'unresolved',
      reasonCode: 'session_move_unconfirmed'
    });
    expect(run.server.moves).toBe(2);
    expect(
      run.db
        .prepare(
          `SELECT attempt_id, target_directory, state FROM runtime_session_moves
           WHERE native_session_id = ?`
        )
        .get(reference.sessionId)
    ).toMatchObject({
      attempt_id: attemptB,
      target_directory: targetDirectory,
      state: 'pending'
    });
    await expect(
      run.runtime.executions.verifySessionMove({
        reference,
        attemptId: attemptA,
        fromDirectory,
        targetDirectory
      })
    ).resolves.toEqual({
      status: 'unresolved',
      reasonCode: 'session_move_attempt_mismatch'
    });
    expect(
      run.db
        .prepare(
          'SELECT attempt_id, state FROM runtime_session_moves WHERE native_session_id = ?'
        )
        .get(reference.sessionId)
    ).toMatchObject({ attempt_id: attemptB, state: 'pending' });
    const native = run.server.sessions.get(reference.sessionId);
    if (native !== undefined) {
      run.server.sessions.set(reference.sessionId, {
        ...native,
        location: { directory: targetDirectory }
      });
    }
    await expect(
      run.runtime.executions.verifySessionMove({
        reference,
        attemptId: attemptB,
        fromDirectory,
        targetDirectory
      })
    ).resolves.toEqual({
      status: 'confirmed',
      runtimeId: reference.runtimeId,
      sessionId: reference.sessionId,
      directory: targetDirectory
    });
    expect(run.server.moves).toBe(2);
    expect(
      run.db
        .prepare('SELECT COUNT(*) AS count FROM runtime_session_moves WHERE native_session_id = ?')
        .get(reference.sessionId)
    ).toMatchObject({ count: 0 });
    await expect(
      run.runtime.executions.verifySessionMove({
        reference,
        attemptId: attemptA,
        fromDirectory,
        targetDirectory
      })
    ).resolves.toMatchObject({ status: 'unresolved' });
    expect(run.server.moves).toBe(2);
    await run.runtime.close();
  });

  it('classifies a pre-POST identity mismatch as refused without a move POST', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const target = temporaryDirectory();
    temporaryDirectories.push(target);
    let mismatch = false;
    let nativeSession:
      | import('../src/adapters/opencode/protocol.js').NativeSessionInfo
      | undefined;
    const run = harness(root, {
      hooks: {
        beforeSessionGet(session) {
          if (mismatch && session?.id === nativeSession?.id) {
            return Response.json({
              data: {
                ...session,
                metadata: { ...session.metadata, owner: 'other-owner' }
              }
            });
          }
          return undefined;
        },
        beforeSessionMove(session) {
          nativeSession = session;
        }
      }
    });
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'precheck identity mismatch' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    nativeSession = run.server.sessions.get(first.nativeSessionRef!.sessionId);
    mismatch = true;
    await expect(
      run.runtime.executions.moveSessionForAttempt(
        first.nativeSessionRef!,
        realpathSync(target),
        operationId()
      )
    ).resolves.toEqual({
      status: 'refused',
      reasonCode: 'session_move_precheck_identity_mismatch'
    });
    expect(run.server.moves).toBe(0);
    await run.runtime.close();
  });

  it('keeps recovery unknown when shutdown interruption or an old idle is observed', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onInterrupt() {
          return true;
        },
        onRecoveryWake(context) {
          const aggregate = `session:${context.session.id}`;
          context.emit({
            type: 'session.execution.started',
            data: {},
            durable: { aggregateID: aggregate, seq: 899, version: 1 }
          });
          context.emit({
            type: 'session.execution.interrupted',
            data: { reason: 'shutdown' },
            durable: { aggregateID: aggregate, seq: 900, version: 1 }
          });
          context.emit({ type: 'session.idle', data: {} });
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'shutdown recovery base' });
    const executionId = first.executionId!;
    await firstRun.runtime.close();
    const second = secondRuntime(firstRun, root, { recoveryTimeoutMs: 150 });
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const shutdown = await second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      expect(shutdown).toMatchObject({
        status: 'unknown',
        reasonCode: 'recovery_shutdown_interrupted'
      });
      const snapshot = await second.executions.observe(executionId);
      expect(snapshot.state).toBe('unknown');
    } finally {
      await second.close();
    }
  });

  it('keeps recovery unknown across a new started epoch without its own idle', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onInterrupt() {
          return true;
        },
        onRecoveryWake(context) {
          const aggregate = `session:${context.session.id}`;
          context.emit({
            type: 'session.execution.started',
            created: 100,
            data: {},
            durable: { aggregateID: aggregate, seq: 901, version: 1 }
          });
          context.emit({ type: 'session.idle', created: 105, data: {} });
          context.emit({
            type: 'session.execution.started',
            created: 110,
            data: {},
            durable: { aggregateID: aggregate, seq: 902, version: 1 }
          });
          context.emit({
            type: 'session.execution.interrupted',
            created: 120,
            data: { reason: 'user' },
            durable: { aggregateID: aggregate, seq: 903, version: 1 }
          });
          // Old idle frame is not a projection proof for the new epoch.
          context.session.outcome = 'interrupted';
          context.session.time = {
            created: context.session.time?.created ?? 1,
            updated: Date.now(),
            busy: 110
          };
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'epoch recovery base' });
    const executionId = first.executionId!;
    await firstRun.runtime.close();
    const second = secondRuntime(firstRun, root, { recoveryTimeoutMs: 150 });
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const receipt = await second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      expect(receipt.status).toBe('unknown');
      expect(receipt.reasonCode).toBe('recovery_idle_not_observed');
    } finally {
      await second.close();
    }
  });

  it('preserves missing usage fields instead of projecting zero', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        }
      }
    });
    const runtimeId = await registered(run);
    const tokensOnly = await start(run, runtimeId, { text: 'tokens only usage' });
    const costOnly = await start(run, runtimeId, { text: 'cost only usage' });
    for (const [receipt, message] of [
      [
        tokensOnly,
        {
          id: 'msg_tokens_only',
          type: 'assistant',
          time: { created: Date.now() + 1, completed: Date.now() + 1 },
          tokens: { input: 5, output: 0 },
          finish: 'stop',
          content: [{ type: 'text', text: 'tokens only' }]
        }
      ],
      [
        costOnly,
        {
          id: 'msg_cost_only',
          type: 'assistant',
          time: { created: Date.now() + 2, completed: Date.now() + 2 },
          cost: 0.03,
          finish: 'stop',
          content: [{ type: 'text', text: 'cost only' }]
        }
      ]
    ] as const) {
      await waitFor(async () => {
        const value = await run.runtime.executions.observe(receipt.executionId!);
        return value.state === 'unknown' ? value : undefined;
      });
      const sessionId = receipt.nativeSessionRef!.sessionId;
      const session = run.server.sessions.get(sessionId)!;
      run.server.seedMessage(sessionId, {
        ...message,
        agent: session.agent,
        model: session.model
      } as Record<string, any>);
      session.time = { created: 1, updated: Date.now(), idle: Date.now() };
      await run.runtime.executions.reconcile(receipt.executionId!);
      const events = await allEvents(run, receipt.executionId!);
      const final = events.find(
        (event) => event.data.reconciled === true && typeof event.data.finalText === 'string'
      );
      const usage = final?.data.usage as Record<string, unknown>;
      if (receipt === tokensOnly) {
        expect(usage.tokens).toEqual({ input: 5, output: 0 });
        expect(usage).not.toHaveProperty('cost');
      } else {
        expect(usage.cost).toBe(0.03);
        expect(usage).not.toHaveProperty('tokens');
      }
    }
    await run.runtime.close();
  });

  it('does not resolve recovery as cancelled when the interrupted window has a bad route', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onInterrupt() {
          return true;
        },
        onRecoveryWake(context) {
          const aggregate = `session:${context.session.id}`;
          context.emit({
            type: 'session.execution.started',
            data: {},
            durable: { aggregateID: aggregate, seq: 910, version: 1 }
          });
          context.emit({
            type: 'session.execution.interrupted',
            data: { reason: 'user' },
            durable: { aggregateID: aggregate, seq: 911, version: 1 }
          });
          context.emit({ type: 'session.idle', data: {} });
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'recovery bad route base' });
    const executionId = first.executionId!;
    const sessionId = first.nativeSessionRef!.sessionId;
    const session = firstRun.server.sessions.get(sessionId)!;
    firstRun.server.messages.get(sessionId)!.push({
      id: 'msg_recovery_bad_route_assistant',
      sessionID: sessionId,
      type: 'assistant',
      time: { created: Date.now(), completed: Date.now() },
      agent: session.agent,
      model: { providerID: 'wrong-provider', id: 'wrong-model', variant: 'max' },
      content: [{ type: 'text', text: 'wrong route' }],
      finish: 'stop'
    });
    await firstRun.runtime.close();
    const second = secondRuntime(firstRun, root, { recoveryTimeoutMs: 150 });
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const receipt = await second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      expect(receipt).toMatchObject({
        status: 'resolved',
        reasonCode: 'route_mismatch',
        snapshot: { state: 'failed' }
      });
      expect(
        firstRun.db
          .prepare('SELECT state FROM runtime_sessions WHERE native_session_id = ?')
          .get(sessionId)
      ).toMatchObject({ state: 'route_mismatch' });
    } finally {
      await second.close();
    }
  });

  it('rejects continuation when native metadata snapshotHash differs even without rebind', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root);
    const runtimeId = await registered(run);
    const first = await start(run, runtimeId, { text: 'snapshot identity base' });
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(first.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const sessionId = first.nativeSessionRef!.sessionId;
    const session = run.server.sessions.get(sessionId)!;
    session.metadata = {
      ...(session.metadata ?? {}),
      snapshotHash: 'wrong-snapshot-hash'
    };
    const prompts = run.server.prompts.length;
    const receipt = await start(run, runtimeId, { text: 'must not dispatch' }, {
      nativeSessionRef: first.nativeSessionRef!
    });
    expect(receipt).toMatchObject({
      status: 'unknown',
      reasonCode: 'session_identity_mismatch'
    });
    expect(run.server.prompts).toHaveLength(prompts);
    await run.runtime.close();
  });

  it('rechecks approval ownership after an entered permission-read barrier', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let runRef: Harness;
    let enteredResolve: (() => void) | undefined;
    let releaseResolve: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    const fetchImpl = async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/permission') && init?.method !== 'POST') {
        enteredResolve?.();
        await new Promise<void>((resolve) => {
          releaseResolve = resolve;
        });
      }
      return runRef.server.fetchImpl(input, init);
    };
    const run = harness(root, {
      fetchImpl,
      hooks: {
        onPrompt(context) {
          const permission = {
            id: 'perm_step_a_approval_barrier',
            sessionID: context.session.id,
            action: 'file.write',
            resources: ['barrier.txt']
          };
          context.addPermission(permission);
          context.emit({ type: 'permission.asked', data: permission });
        }
      }
    });
    runRef = run;
    const runtimeId = await registered(run);
    try {
      const receipt = await start(run, runtimeId, { text: 'step-a approval barrier' });
      await waitFor(async () => {
        const value = await run.runtime.executions.observe(receipt.executionId!);
        return value.state === 'waiting' ? value : undefined;
      });
      const approval = run.runtime.executions.replyApproval(receipt.executionId!, {
        operationId: operationId(),
        requestId: 'perm_step_a_approval_barrier',
        decision: 'once'
      });
      await entered;
      const sessionId = receipt.nativeSessionRef!.sessionId;
      run.db.prepare('DELETE FROM runtime_session_claims WHERE native_session_id = ?').run(sessionId);
      run.db.prepare(
        `INSERT INTO runtime_session_claims (native_session_id, claim_id, kind, created_at)
         VALUES (?, 'approval-barrier-owner', 'execution', ?)`
      ).run(sessionId, new Date().toISOString());
      releaseResolve?.();
      await expect(approval).rejects.toMatchObject({ reasonCode: 'approval_ownership_changed' });
      expect(run.server.replies).toHaveLength(0);
      expect(
        run.db.prepare('SELECT claim_id, kind FROM runtime_session_claims WHERE native_session_id = ?').get(sessionId)
      ).toMatchObject({ claim_id: 'approval-barrier-owner', kind: 'execution' });
    } finally {
      await run.runtime.close();
    }
  });

  it('reconciles an existing execution only through a live owned process and keeps unknown claims', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root);
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'stale startup reconcile' });
    const executionId = receipt.executionId!;
    const initial = await waitFor(async () => {
      const value = await run.runtime.executions.observe(executionId);
      return value.state === 'running' || value.state === 'waiting' || value.state === 'succeeded'
        ? value
        : undefined;
    });
    const prompts = run.server.prompts.length;
    const children = run.spawner.children.length;
    const identity = run.db
      .prepare(
        'SELECT native_session_id, native_input_id, preparation_id FROM runtime_executions WHERE execution_id = ?'
      )
      .get(executionId) as {
      native_session_id: string | null;
      native_input_id: string | null;
      preparation_id: string | null;
    };
    await run.runtime.close();
    // Simulate a hard exit that left the durable row non-terminal and claimed.
    run.db
      .prepare(
        `UPDATE runtime_executions
         SET state = 'running', reason_code = NULL, claim_active = 1, updated_at = ?
         WHERE execution_id = ?`
      )
      .run(new Date().toISOString(), executionId);
    run.db.prepare('DELETE FROM runtime_session_claims WHERE claim_id = ?').run(executionId);
    run.db
      .prepare(
        `INSERT OR IGNORE INTO runtime_session_claims
         (native_session_id, claim_id, kind, created_at)
         SELECT native_session_id, execution_id, 'execution', ?
         FROM runtime_executions WHERE execution_id = ?`
      )
      .run(new Date().toISOString(), executionId);
    const restarted = secondRuntime(run, root);
    try {
      const snapshot = await restarted.executions.reconcileExisting(executionId);
      expect(snapshot.state).toBe('unknown');
      expect(snapshot.reasonCode).toBe('reconcile_native_unavailable');
      expect(snapshot.executionId).toBe(executionId);
      expect(snapshot.nativeSessionRef).toEqual(initial.nativeSessionRef);
      expect(run.server.prompts).toHaveLength(prompts);
      expect(run.spawner.children).toHaveLength(children);
      const row = run.db
        .prepare(
          `SELECT state, claim_active, native_session_id, native_input_id, preparation_id
           FROM runtime_executions WHERE execution_id = ?`
        )
        .get(executionId) as {
        state: string;
        claim_active: number;
        native_session_id: string | null;
        native_input_id: string | null;
        preparation_id: string | null;
      };
      expect(row.state).toBe('unknown');
      expect(row.claim_active).toBe(1);
      expect(row.native_session_id).toBe(identity.native_session_id);
      expect(row.native_input_id).toBe(identity.native_input_id);
      expect(row.preparation_id).toBe(identity.preparation_id);
      expect(run.db.prepare('SELECT COUNT(*) AS count FROM runtime_session_claims WHERE claim_id = ?').get(executionId)).toMatchObject({ count: 1 });
    } finally {
      await restarted.close();
    }
  });

  it('keeps a preparing execution read-only for existing-only reconcile', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root);
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'preparing strict reconcile' });
    const executionId = receipt.executionId!;
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(executionId);
      return value.state === 'running' || value.state === 'waiting' || value.state === 'succeeded'
        ? value
        : undefined;
    });
    const prompts = run.server.prompts.length;
    const children = run.spawner.children.length;
    await run.runtime.close();
    run.db
      .prepare(
        `UPDATE runtime_executions
         SET state = 'preparing', reason_code = NULL, claim_active = 1, updated_at = ?
         WHERE execution_id = ?`
      )
      .run(new Date().toISOString(), executionId);
    const restarted = secondRuntime(run, root);
    try {
      const snapshot = await restarted.executions.reconcileExisting(executionId);
      expect(snapshot.state).toBe('preparing');
      expect(snapshot.reasonCode).toBeUndefined();
      expect(run.server.prompts).toHaveLength(prompts);
      expect(run.spawner.children).toHaveLength(children);
      expect(
        run.db
          .prepare('SELECT state, claim_active FROM runtime_executions WHERE execution_id = ?')
          .get(executionId)
      ).toMatchObject({ state: 'preparing', claim_active: 1 });
    } finally {
      await restarted.close();
    }
  });

  it('denies existing-only reconcile before opening a native port', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root);
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId, { text: 'denied startup reconcile' });
    const executionId = receipt.executionId!;
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(executionId);
      return value.state === 'running' || value.state === 'waiting' || value.state === 'succeeded'
        ? value
        : undefined;
    });
    const prompts = run.server.prompts.length;
    const children = run.spawner.children.length;
    await run.runtime.close();
    const denying = secondRuntime(run, root, {
      authorizer: {
        authorize(action) {
          if (action === 'execution.reconcile') {
            throw new RuntimeModuleError(
              'runtime_unavailable',
              'Reconcile is denied for this test.',
              'execution_reconcile_denied'
            );
          }
        }
      }
    });
    try {
      await expect(denying.executions.reconcileExisting(executionId)).rejects.toMatchObject({
        reasonCode: 'execution_reconcile_denied'
      });
      expect(run.server.prompts).toHaveLength(prompts);
      expect(run.spawner.children).toHaveLength(children);
    } finally {
      await denying.close();
    }
  });

  it('reads a persisted operation from a fresh module without dispatching again', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root);
    const runtimeId = await registered(run);
    const receipt = await start(run, runtimeId);
    await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'succeeded' ? value : undefined;
    });
    const prompts = run.server.prompts.length;

    const restarted = createRuntimeModule({
      database: run.db as unknown as RuntimeDatabase,
      dataRoot: root,
      secretReader: {
        async read(_context, credentialId) {
          return { credentialId, version: 7, value: SECRET };
        }
      },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      processSpawner: new FakeSpawner(),
      findFreePort: async () => 45999,
      fetchImpl: async () => Response.json({ _tag: 'NotFound' }, { status: 404 })
    });
    expect(await restarted.executions.getOperation(receipt.operationId)).toEqual(receipt);
    expect((await restarted.executions.observe(receipt.executionId!)).state).toBe('succeeded');
    expect(run.server.prompts).toHaveLength(prompts);
    await restarted.close();
    await run.runtime.close();
  });
});

function exactInputCreated(run: Harness, executionId: string, sessionId: string): number {
  const row = run.db
    .prepare('SELECT native_input_id FROM runtime_executions WHERE execution_id = ?')
    .get(executionId) as { native_input_id?: string } | undefined;
  if (!row?.native_input_id) throw new Error('diagnostic native input id missing');
  const message = (run.server.messages.get(sessionId) ?? []).find(
    (item) => item.id === row.native_input_id
  );
  if (!message || typeof message.time?.created !== 'number') {
    throw new Error('diagnostic input created time missing');
  }
  return message.time.created;
}

async function lostExecution(
  run: Harness,
  runtimeId: string
): Promise<{ executionId: string; sessionId: string }> {
  const receipt = await start(run, runtimeId, { text: `step-a diagnostic ${randomUUID()}` });
  const executionId = receipt.executionId!;
  await waitFor(async () => {
    const value = await run.runtime.executions.observe(executionId);
    return value.state === 'unknown' ? value : undefined;
  });
  return { executionId, sessionId: receipt.nativeSessionRef!.sessionId };
}

async function seedReconcileMessage(
  run: Harness,
  executionId: string,
  sessionId: string,
  message: Record<string, unknown>
): Promise<void> {
  const session = run.server.sessions.get(sessionId)!;
  run.server.seedMessage(sessionId, {
    ...message,
    agent: session.agent,
    model: session.model
  });
  session.time = { created: 1, updated: Date.now(), idle: Date.now() };
  await run.runtime.executions.reconcile(executionId);
}

async function finalUsage(run: Harness, executionId: string): Promise<Record<string, any>> {
  const events = await allEvents(run, executionId);
  const final = events.find(
    (event) => event.data.reconciled === true && typeof event.data.finalText === 'string'
  );
  if (!final) throw new Error('reconcile final snapshot missing');
  return final.data.usage as Record<string, any>;
}

describe('W04B controlled step A diagnostics', () => {
  it('preserves cache-only and explicit-zero usage observations', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, { hooks: { beforePrompt() { return 'throw'; } } });
    const runtimeId = await registered(run);
    try {
      const cases: Array<[string, Record<string, unknown>]> = [
        ['cache-read-seven', { tokens: { cache: { read: 7, write: 0 } } }],
        ['cache-read-zero', { tokens: { cache: { read: 0 } } }],
        ['cache-write-only', { tokens: { cache: { write: 5 } } }],
        ['no-usage', {}],
        ['mixed-missing', { tokens: { input: 2, cache: { write: 0 } }, cost: 0 }]
      ];
      for (const [label, extra] of cases) {
        const { executionId, sessionId } = await lostExecution(run, runtimeId);
        const base = exactInputCreated(run, executionId, sessionId);
        await seedReconcileMessage(run, executionId, sessionId, {
          id: `msg_step_a_${label}`,
          type: 'assistant',
          time: { created: base + 1, completed: base + 1 },
          content: [{ type: 'text', text: label }],
          finish: 'stop',
          ...extra
        });
        const usage = await finalUsage(run, executionId);
        console.log('STEP-A-USAGE', label, JSON.stringify(usage));
        if (label === 'cache-read-seven') {
          expect(usage.tokens).toEqual({ cacheRead: 7, cacheWrite: 0 });
          expect(usage).not.toHaveProperty('cost');
        } else if (label === 'cache-read-zero') {
          expect(usage.tokens).toEqual({ cacheRead: 0 });
          expect(usage).not.toHaveProperty('cost');
        } else if (label === 'cache-write-only') {
          expect(usage.tokens).toEqual({ cacheWrite: 5 });
          expect(usage).not.toHaveProperty('cost');
        } else if (label === 'no-usage') {
          expect(usage).not.toHaveProperty('tokens');
          expect(usage).not.toHaveProperty('cost');
        } else if (label === 'mixed-missing') {
          expect(usage.tokens).toEqual({ input: 2, cacheWrite: 0 });
          expect(usage.cost).toBe(0);
        }
      }
    } finally {
      await run.runtime.close();
    }
  });

  it('rejects a move completion when the current claim belongs to another owner or generation', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const target = temporaryDirectory();
    temporaryDirectories.push(target);
    const run = harness(root);
    const runtimeId = await registered(run);
    try {
      const receipt = await start(run, runtimeId, { text: 'step-a move conflict' });
      const executionId = receipt.executionId!;
      await waitFor(async () => {
        const value = await run.runtime.executions.observe(executionId);
        return value.state === 'succeeded' ? value : undefined;
      });
      const reference = receipt.nativeSessionRef!;
      const sessionId = reference.sessionId;
      const reservation = randomUUID();
      const now = new Date().toISOString();
      for (const claim of [
        { claimId: 'other-owner', kind: 'execution' },
        { claimId: 'other-move', kind: 'move' },
        { claimId: reservation, kind: 'execution' }
      ]) {
        run.db.prepare('DELETE FROM runtime_session_moves WHERE native_session_id = ?').run(sessionId);
        run.db.prepare('DELETE FROM runtime_session_claims WHERE native_session_id = ?').run(sessionId);
        run.db.prepare(
          `INSERT INTO runtime_session_moves
           (native_session_id, runtime_id, scope_id, from_directory, target_directory, state,
            reservation_id, requested_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
        ).run(sessionId, reference.runtimeId, SCOPE_ID, root, target, reservation, now, now);
        run.db.prepare(
          `INSERT INTO runtime_session_claims (native_session_id, claim_id, kind, created_at)
           VALUES (?, ?, ?, ?)`
        ).run(sessionId, claim.claimId, claim.kind, now);
        run.server.sessions.get(sessionId)!.location = { directory: target };
        const before = {
          directory: run.db.prepare('SELECT directory FROM runtime_sessions WHERE native_session_id = ?').get(sessionId),
          move: run.db.prepare('SELECT * FROM runtime_session_moves WHERE native_session_id = ?').get(sessionId),
          claim: run.db.prepare('SELECT * FROM runtime_session_claims WHERE native_session_id = ?').get(sessionId)
        };
        const moves = run.server.moves;
        for (const call of [
          () => run.runtime.nativeSessions.getSession(reference),
          () => run.runtime.nativeSessions.reconcileSession(reference)
        ]) {
          await expect(call()).rejects.toMatchObject({ reasonCode: 'session_move_unconfirmed' });
        }
        expect(run.server.moves).toBe(moves);
        expect(run.db.prepare('SELECT directory FROM runtime_sessions WHERE native_session_id = ?').get(sessionId)).toEqual(before.directory);
        expect(run.db.prepare('SELECT * FROM runtime_session_moves WHERE native_session_id = ?').get(sessionId)).toEqual(before.move);
        expect(run.db.prepare('SELECT * FROM runtime_session_claims WHERE native_session_id = ?').get(sessionId)).toEqual(before.claim);
      }
    } finally {
      await run.runtime.close();
    }
  });

  it('completes a move with the same reservation claim and without a claim', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root);
    const runtimeId = await registered(run);
    try {
      for (const withClaim of [true, false]) {
        const target = temporaryDirectory();
        temporaryDirectories.push(target);
        const receipt = await start(run, runtimeId, { text: `step-a move positive ${withClaim}` });
        const executionId = receipt.executionId!;
        await waitFor(async () => {
          const value = await run.runtime.executions.observe(executionId);
          return value.state === 'succeeded' ? value : undefined;
        });
        const reference = receipt.nativeSessionRef!;
        const reservation = randomUUID();
        const now = new Date().toISOString();
        const fromDirectory = realpathSync(root);
        const targetDirectory = realpathSync(target);
        run.db.prepare(
          `INSERT OR REPLACE INTO runtime_session_moves
           (native_session_id, runtime_id, scope_id, from_directory, target_directory, state,
            reservation_id, requested_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
        ).run(reference.sessionId, reference.runtimeId, SCOPE_ID, fromDirectory, targetDirectory, reservation, now, now);
        if (withClaim) {
          run.db.prepare(
            `INSERT OR REPLACE INTO runtime_session_claims (native_session_id, claim_id, kind, created_at)
             VALUES (?, ?, 'move', ?)`
          ).run(reference.sessionId, reservation, now);
        } else {
          run.db.prepare('DELETE FROM runtime_session_claims WHERE native_session_id = ?').run(reference.sessionId);
        }
        run.server.sessions.get(reference.sessionId)!.location = { directory: targetDirectory };
        const moved = await run.runtime.nativeSessions.getSession(reference);
        expect(moved.status).toBe('ready');
        expect(
          run.db.prepare('SELECT directory FROM runtime_sessions WHERE native_session_id = ?').get(reference.sessionId)
        ).toMatchObject({ directory: targetDirectory });
        if (withClaim) {
          expect(
            run.db.prepare('SELECT * FROM runtime_session_claims WHERE native_session_id = ?').get(reference.sessionId)
          ).toBeUndefined();
        }
      }
    } finally {
      await run.runtime.close();
    }
  });

  it('checks interrupt ownership after the public authorizer microtask changes the claim', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let run: Harness;
    let scheduled = false;
    let interrupts = 0;
    const base = new LocalOwnerRuntimeAuthorizer();
    const authorizer: RuntimeAuthorizer = {
      authorize(action, context) {
        base.authorize(action, context);
        if (action === 'execution.interrupt' && !scheduled) {
          scheduled = true;
          queueMicrotask(() => {
            const sessionId = context.nativeSessionId;
            if (sessionId === undefined) return;
            run.db.prepare('DELETE FROM runtime_session_claims WHERE native_session_id = ?').run(sessionId);
            run.db.prepare(
              `INSERT INTO runtime_session_claims (native_session_id, claim_id, kind, created_at)
               VALUES (?, 'microtask-owner', 'execution', ?)`
            ).run(sessionId, new Date().toISOString());
          });
        }
      }
    };
    run = harness(root, {
      authorizer,
      hooks: {
        onInterrupt() {
          interrupts += 1;
          return true;
        },
        onPrompt(context) {
          const permission = {
            id: 'perm_step_a_interrupt',
            sessionID: context.session.id,
            action: 'file.write',
            resources: ['interrupt.txt']
          };
          context.addPermission(permission);
          context.emit({ type: 'permission.asked', data: permission });
        }
      }
    });
    const runtimeId = await registered(run);
    try {
      const receipt = await start(run, runtimeId, { text: 'step-a interrupt ownership' });
      await waitFor(async () => {
        const value = await run.runtime.executions.observe(receipt.executionId!);
        return value.state === 'waiting' ? value : undefined;
      });
      const result = await run.runtime.executions.interrupt(receipt.executionId!, operationId());
      const claim = run.db
        .prepare('SELECT claim_id, kind FROM runtime_session_claims WHERE native_session_id = ?')
        .get(receipt.nativeSessionRef!.sessionId);
      console.log('STEP-A-INTERRUPT', JSON.stringify({ result, interrupts, claim }));
      expect(result).toMatchObject({ status: 'unknown', reasonCode: 'interrupt_ownership_changed' });
      expect(interrupts).toBe(0);
      expect(claim).toMatchObject({ claim_id: 'microtask-owner', kind: 'execution' });
    } finally {
      await run.runtime.close();
    }
  });
});

describe('W04B controlled step B1 window and route', () => {
  it('classifies missing variant in a recovery interrupted window as unverified/unknown', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() { return 'throw'; },
        onInterrupt() { return true; },
        onRecoveryWake(context) {
          const aggregate = `session:${context.session.id}`;
          context.emit({ type: 'session.execution.started', created: 100, data: {}, durable: { aggregateID: aggregate, seq: 940, version: 1 } });
          context.emit({ type: 'session.execution.interrupted', created: 120, data: { reason: 'user' }, durable: { aggregateID: aggregate, seq: 941, version: 1 } });
          context.emit({ type: 'session.idle', created: 130, data: {} });
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'B1 recovery variant' });
    const executionId = first.executionId!;
    const sessionId = first.nativeSessionRef!.sessionId;
    const session = firstRun.server.sessions.get(sessionId)!;
    const base = exactInputCreated(firstRun, executionId, sessionId);
    firstRun.server.messages.get(sessionId)!.push({
      id: 'msg_b1_variant_assistant', sessionID: sessionId, type: 'assistant',
      time: { created: base + 1, completed: base + 1 }, agent: session.agent,
      model: { providerID: session.model.providerID, id: session.model.id },
      content: [{ type: 'text', text: 'variant missing' }], finish: 'stop'
    });
    await firstRun.runtime.close();
    const second = secondRuntime(firstRun, root, { recoveryTimeoutMs: 200 });
    try {
      await second.nativeSessions.prepare({ runtimeId, scopeId: SCOPE_ID, workspaceDirectory: root, settings: settings() });
      const receipt = await second.executions.recoverExecution(executionId, { operationId: operationId(), intent: 'cancel' });
      console.log('B1-RECOVERY-VARIANT', JSON.stringify(receipt));
      expect(receipt.status).toBe('unknown');
      expect(receipt.reasonCode).toBe('recovery_route_unverified');
      expect((await second.executions.observe(executionId)).reasonCode).toBe('route_unverified');
    } finally { await second.close(); }
  });

  it('prioritizes a later mismatch over the first unverified assistant in ordinary final', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        onPrompt(context) {
          const session = context.session;
          context.addMessage({
            id: 'msg_b1_final_unverified', sessionID: session.id, type: 'assistant',
            time: { created: Date.now(), completed: Date.now() }, agent: session.agent,
            content: [{ type: 'text', text: 'missing model' }], finish: 'stop'
          });
          context.addMessage({
            id: 'msg_b1_final_mismatch', sessionID: session.id, type: 'assistant',
            time: { created: Date.now() + 1, completed: Date.now() + 1 }, agent: session.agent,
            model: { providerID: 'wrong-provider', id: 'wrong-model', variant: 'max' },
            content: [{ type: 'text', text: 'wrong route' }], finish: 'stop'
          });
          context.started();
          context.complete('succeeded');
        }
      }
    });
    const runtimeId = await registered(run);
    try {
      const receipt = await start(run, runtimeId, { text: 'B1 final tri-state' });
      const snapshot = await waitFor(async () => {
        const value = await run.runtime.executions.observe(receipt.executionId!);
        return ['failed', 'unknown'].includes(value.state) ? value : undefined;
      });
      console.log('B1-FINAL-ROUTE', JSON.stringify(snapshot));
      expect(snapshot.state).toBe('failed');
      expect(snapshot.reasonCode).toBe('route_mismatch');
      expect(run.db.prepare('SELECT state FROM runtime_sessions WHERE native_session_id = ?').get(receipt.nativeSessionRef!.sessionId)).toMatchObject({ state: 'route_mismatch' });
    } finally { await run.runtime.close(); }
  });

  it('reconcile prioritizes later mismatch and excludes assistants after the next user', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, { hooks: { beforePrompt() { return 'throw'; } } });
    const runtimeId = await registered(run);
    try {
      const first = await lostExecution(run, runtimeId);
      const base = exactInputCreated(run, first.executionId, first.sessionId);
      const session = run.server.sessions.get(first.sessionId)!;
      run.server.seedMessage(first.sessionId, { id: 'msg_b1_rec_unverified', type: 'assistant', time: { created: base + 1, completed: base + 1 }, agent: session.agent, content: [{ type: 'text', text: 'missing' }], finish: 'stop' });
      run.server.seedMessage(first.sessionId, { id: 'msg_b1_rec_mismatch', type: 'assistant', time: { created: base + 2, completed: base + 2 }, agent: session.agent, model: { providerID: 'wrong-provider', id: 'wrong-model', variant: 'max' }, content: [{ type: 'text', text: 'wrong' }], finish: 'stop' });
      run.server.seedMessage(first.sessionId, { id: 'msg_b1_next_user', type: 'user', time: { created: base + 3 }, text: 'next turn', payload: { text: 'next turn' } });
      run.server.seedMessage(first.sessionId, { id: 'msg_b1_next_assistant', type: 'assistant', time: { created: base + 4, completed: base + 4 }, agent: session.agent, model: { providerID: 'wrong-provider', id: 'wrong-model', variant: 'max' }, content: [{ type: 'text', text: 'next wrong' }], finish: 'stop' });
      session.time = { created: 1, updated: Date.now(), idle: Date.now() };
      const snapshot = await run.runtime.executions.reconcile(first.executionId);
      console.log('B1-RECONCILE-WINDOW', JSON.stringify(snapshot));
      expect(snapshot.state).toBe('failed');
      expect(snapshot.reasonCode).toBe('route_mismatch');
      const events = await allEvents(run, first.executionId);
      const final = events.find((event) => event.data.reconciled === true && typeof event.data.finalText === 'string');
      expect(final?.data.finalText).not.toContain('next wrong');
    } finally { await run.runtime.close(); }
  });

  it('finds a newer user across message pages before recovery wake', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const firstRun = harness(root, { hooks: { beforePrompt() { return 'throw'; } } });
    const runtimeId = await registered(firstRun);
    try {
      const first = await lostExecution(firstRun, runtimeId);
      const base = exactInputCreated(firstRun, first.executionId, first.sessionId);
      const session = firstRun.server.sessions.get(first.sessionId)!;
      // More than one 100-message page; the newer user is only on the older page
      // for an asc-first-page reader but is visible when scanning desc.
      for (let index = 0; index < 105; index += 1) {
        firstRun.server.seedMessage(first.sessionId, {
          id: `msg_b1_filler_${String(index).padStart(3, '0')}`,
          type: 'assistant',
          time: { created: base + 1 + index, completed: base + 1 + index },
          agent: session.agent,
          model: session.model,
          content: [{ type: 'text', text: `filler ${index}` }],
          finish: 'stop'
        });
      }
      firstRun.server.seedMessage(first.sessionId, {
        id: 'msg_b1_page_next_user', type: 'user', time: { created: base + 200 },
        text: 'new turn on another page', payload: { text: 'new turn on another page' }
      });
      session.time = { created: 1, updated: Date.now(), busy: 1, idle: 2 };
      await firstRun.runtime.close();
      const second = secondRuntime(firstRun, root, { recoveryTimeoutMs: 200 });
      try {
        await second.nativeSessions.prepare({ runtimeId, scopeId: SCOPE_ID, workspaceDirectory: root, settings: settings() });
        const receipt = await second.executions.recoverExecution(first.executionId, { operationId: operationId(), intent: 'cancel' });
        console.log('B1-RECOVERY-NEXT-PAGE', JSON.stringify(receipt));
        expect(receipt.status).toBe('rejected');
        expect(receipt.reasonCode).toBe('recovery_newer_input');
        expect(firstRun.server.prompts.filter((prompt) => prompt.body.resume === true)).toHaveLength(0);
      } finally { await second.close(); }
    } finally {
      // firstRun already closed above; avoid double close side effects.
    }
  });
});

describe('W04B controlled step B1 additional route/window coverage', () => {
  it('keeps ordinary final and reconcile missing-variant observations unknown', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root, {
      hooks: {
        onPrompt(context) {
          const session = context.session;
          context.addMessage({
            id: 'msg_b1_final_variant_missing', sessionID: session.id, type: 'assistant',
            time: { created: Date.now(), completed: Date.now() }, agent: session.agent,
            model: { providerID: session.model.providerID, id: session.model.id },
            content: [{ type: 'text', text: 'variant missing final' }], finish: 'stop'
          });
          context.started();
          context.complete('succeeded');
        }
      }
    });
    const runtimeId = await registered(run);
    try {
      const final = await start(run, runtimeId, { text: 'B1 final variant missing' });
      const finalSnapshot = await waitFor(async () => {
        const value = await run.runtime.executions.observe(final.executionId!);
        return ['unknown', 'failed'].includes(value.state) ? value : undefined;
      });
      expect(finalSnapshot.state).toBe('unknown');
      expect(finalSnapshot.reasonCode).toBe('route_unverified');
      const lost = await lostExecution(run, runtimeId);
      const base = exactInputCreated(run, lost.executionId, lost.sessionId);
      const session = run.server.sessions.get(lost.sessionId)!;
      run.server.seedMessage(lost.sessionId, {
        id: 'msg_b1_reconcile_variant_missing', type: 'assistant',
        time: { created: base + 1, completed: base + 1 }, agent: session.agent,
        model: { providerID: session.model.providerID, id: session.model.id },
        content: [{ type: 'text', text: 'variant missing reconcile' }], finish: 'stop'
      });
      session.time = { created: 1, updated: Date.now(), idle: Date.now() };
      const reconciled = await run.runtime.executions.reconcile(lost.executionId);
      expect(reconciled.state).toBe('unknown');
      expect(reconciled.reasonCode).toBe('route_unverified');
    } finally { await run.runtime.close(); }
  });

  it('does not absorb an assistant from a public new turn into an older reconcile window', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let promptCalls = 0;
    const run = harness(root, {
      hooks: {
        onPrompt(context) {
          promptCalls += 1;
          if (promptCalls === 1) return 'throw';
          const session = context.session;
          context.addMessage({
            id: 'msg_b1_public_next_assistant', sessionID: session.id, type: 'assistant',
            time: { created: Date.now(), completed: Date.now() }, agent: session.agent,
            model: session.model,
            content: [{ type: 'text', text: 'new turn correct route' }], finish: 'stop'
          });
          context.started();
          context.complete('succeeded');
        }
      }
    });
    const runtimeId = await registered(run);
    try {
      const old = await start(run, runtimeId, { text: 'B1 old unknown' });
      const oldId = old.executionId!;
      const sessionId = old.nativeSessionRef!.sessionId;
      run.db.prepare('UPDATE runtime_executions SET claim_active = 0 WHERE execution_id = ?').run(oldId);
      run.db.prepare('DELETE FROM runtime_session_claims WHERE native_session_id = ?').run(sessionId);
      run.server.sessions.get(sessionId)!.time = { created: 1, updated: 2, busy: 1, idle: 2 };
      const next = await start(run, runtimeId, { text: 'B1 public next turn' }, { nativeSessionRef: old.nativeSessionRef! });
      expect(next.status).toBe('accepted');
      await waitFor(async () => {
        const value = await run.runtime.executions.observe(next.executionId!);
        return value.state === 'succeeded' ? value : undefined;
      });
      const reconciled = await run.runtime.executions.reconcile(oldId);
      const sessionRow = run.db.prepare('SELECT state FROM runtime_sessions WHERE native_session_id = ?').get(sessionId);
      console.log('B1-PUBLIC-NEXT-WINDOW', JSON.stringify({ reconciled, sessionRow }));
      expect(reconciled.state).toBe('unknown');
      expect(sessionRow).toMatchObject({ state: 'ready' });
    } finally { await run.runtime.close(); }
  });
});

describe('W04B controlled step B2 recovery projection', () => {
  it('resolves on durable started/terminal plus a fresh public projection without an idle frame', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let interrupts = 0;
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onInterrupt(context) {
          interrupts += 1;
          const aggregate = `session:${context.session.id}`;
          context.emit({
            type: 'session.execution.interrupted',
            created: 120,
            data: { reason: 'user' },
            durable: { aggregateID: aggregate, seq: 951, version: 1 }
          });
          return true;
        },
        onRecoveryWake(context) {
          const aggregate = `session:${context.session.id}`;
          context.emit({
            type: 'session.execution.started',
            created: 100,
            data: {},
            durable: { aggregateID: aggregate, seq: 950, version: 1 }
          });
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'B2 projection positive' });
    const executionId = first.executionId!;
    const sessionId = first.nativeSessionRef!.sessionId;
    await firstRun.runtime.close();
    const second = secondRuntime(firstRun, root, { recoveryTimeoutMs: 200 });
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const receipt = await second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      console.log('B2-PROJECTION-POSITIVE', JSON.stringify({ receipt, interrupts }));
      expect(interrupts).toBe(1);
      expect(receipt.status).toBe('resolved');
      expect(receipt.snapshot?.state).toBe('interrupted');
      expect(
        firstRun.server.prompts.filter((prompt) => prompt.body.resume === true)
      ).toHaveLength(1);
      const replay = await second.executions.recoverExecution(executionId, {
        operationId: receipt.operationId,
        intent: 'cancel'
      });
      expect(replay).toEqual(receipt);
      expect(
        firstRun.server.prompts.filter((prompt) => prompt.body.resume === true)
      ).toHaveLength(1);
      expect(
        firstRun.db
          .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
          .get(executionId)
      ).toMatchObject({ claim_active: 0 });
      expect(
        firstRun.db
          .prepare('SELECT claim_id FROM runtime_session_claims WHERE native_session_id = ?')
          .get(sessionId)
      ).toBeUndefined();
    } finally {
      await second.close();
    }
  });

  it('keeps a terminal unknown when public busy is missing or not the current started', async () => {
    for (const variant of [
      { label: 'missing', time: { idle: 120 } },
      { label: 'mismatched', time: { busy: 90, idle: 120 } }
    ] as const) {
      const root = temporaryDirectory();
      temporaryDirectories.push(root);
      const firstRun = harness(root, {
        hooks: {
          beforePrompt() {
            return 'throw';
          },
          onInterrupt(context) {
            const aggregate = `session:${context.session.id}`;
            context.emit({
              type: 'session.execution.interrupted',
              created: 120,
              data: { reason: 'user' },
              durable: { aggregateID: aggregate, seq: 961, version: 1 }
            });
            const session = context.session;
            session.outcome = 'interrupted';
            session.time = { created: 1, updated: Date.now(), ...variant.time };
            return true;
          },
          onRecoveryWake(context) {
            const aggregate = `session:${context.session.id}`;
            context.emit({
              type: 'session.execution.started',
              created: 100,
              data: {},
              durable: { aggregateID: aggregate, seq: 960, version: 1 }
            });
          }
        }
      });
      const runtimeId = await registered(firstRun);
      const first = await start(firstRun, runtimeId, { text: `B2 bad busy ${variant.label}` });
      const executionId = first.executionId!;
      await firstRun.runtime.close();
      const second = secondRuntime(firstRun, root, { recoveryTimeoutMs: 200 });
      try {
        await second.nativeSessions.prepare({
          runtimeId,
          scopeId: SCOPE_ID,
          workspaceDirectory: root,
          settings: settings()
        });
        const receipt = await second.executions.recoverExecution(executionId, {
          operationId: operationId(),
          intent: 'cancel'
        });
        console.log('B2-BAD-BUSY', variant.label, JSON.stringify(receipt));
        expect(receipt.status).toBe('unknown');
        expect(receipt.reasonCode).toBe('recovery_started_unverified');
        expect(
          firstRun.db
            .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
            .get(executionId)
        ).toMatchObject({ claim_active: 1 });
      } finally {
        await second.close();
      }
    }
  });

  it('keeps a recovery unknown when the terminal readback loses owned identity', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onInterrupt(context) {
          const aggregate = `session:${context.session.id}`;
          context.emit({
            type: 'session.execution.interrupted',
            created: 120,
            data: { reason: 'user' },
            durable: { aggregateID: aggregate, seq: 963, version: 1 }
          });
          context.session.metadata = {
            ...(context.session.metadata ?? {}),
            snapshotHash: 'foreign-snapshot'
          };
          return true;
        },
        onRecoveryWake(context) {
          const aggregate = `session:${context.session.id}`;
          context.emit({
            type: 'session.execution.started',
            created: 100,
            data: {},
            durable: { aggregateID: aggregate, seq: 962, version: 1 }
          });
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'B2 identity readback' });
    const executionId = first.executionId!;
    await firstRun.runtime.close();
    const second = secondRuntime(firstRun, root, { recoveryTimeoutMs: 200 });
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const receipt = await second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      console.log('B2-IDENTITY-READBACK', JSON.stringify(receipt));
      expect(receipt.status).toBe('unknown');
      expect(receipt.reasonCode).toBe('recovery_projection_unverified');
      expect(
        firstRun.db
          .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
          .get(executionId)
      ).toMatchObject({ claim_active: 1 });
    } finally {
      await second.close();
    }
  });

  it('keeps an already-ended recovery unverified when the public busy fact is missing', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let interrupts = 0;
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onInterrupt() {
          interrupts += 1;
          return true;
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'B2 read-only missing busy' });
    const executionId = first.executionId!;
    const sessionId = first.nativeSessionRef!.sessionId;
    const session = firstRun.server.sessions.get(sessionId)!;
    firstRun.server.messages.get(sessionId)!.push({
      id: 'msg_b2_read_only_assistant',
      sessionID: sessionId,
      type: 'assistant',
      time: { created: Date.now(), completed: Date.now() },
      agent: session.agent,
      model: session.model,
      content: [{ type: 'text', text: 'already finished' }],
      finish: 'stop'
    });
    session.time = {
      created: session.time?.created ?? 1,
      updated: Date.now(),
      idle: Date.now()
    };
    await firstRun.runtime.close();
    const second = secondRuntime(firstRun, root, { recoveryTimeoutMs: 200 });
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const receipt = await second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      console.log('B2-READ-ONLY-MISSING-BUSY', JSON.stringify({ receipt, interrupts }));
      expect(interrupts).toBe(0);
      expect(receipt.status).toBe('rejected');
      expect(receipt.reasonCode).toBe('recovery_idle_unverified');
      expect(
        firstRun.server.prompts.filter((prompt) => prompt.body.resume === true)
      ).toHaveLength(0);
      expect(
        firstRun.db
          .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
          .get(executionId)
      ).toMatchObject({ claim_active: 1 });
    } finally {
      await second.close();
    }
  });

  it('keeps a terminal unknown when the post-terminal public read fails and retains the claim', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onInterrupt(context) {
          const aggregate = `session:${context.session.id}`;
          context.emit({
            type: 'session.execution.interrupted',
            created: 120,
            data: { reason: 'user' },
            durable: { aggregateID: aggregate, seq: 965, version: 1 }
          });
          return true;
        },
        onRecoveryWake(context) {
          const aggregate = `session:${context.session.id}`;
          context.emit({
            type: 'session.execution.started',
            created: 100,
            data: {},
            durable: { aggregateID: aggregate, seq: 964, version: 1 }
          });
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'B2 GET failure' });
    const executionId = first.executionId!;
    await firstRun.runtime.close();
    const barrier = sessionReadBarrier(
      firstRun.server.fetchImpl,
      4,
      new Response('unavailable', { status: 503 })
    );
    const second = secondRuntime(firstRun, root, {
      recoveryTimeoutMs: 500,
      fetchImpl: barrier.fetchImpl
    });
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const recovery = second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      await barrier.reached;
      barrier.release();
      const receipt = await recovery;
      console.log('B2-GET-FAILURE', JSON.stringify(receipt));
      expect(receipt.status).toBe('unknown');
      expect(receipt.reasonCode).toBe('recovery_projection_unverified');
      expect(
        firstRun.db
          .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
          .get(executionId)
      ).toMatchObject({ claim_active: 1 });
    } finally {
      await second.close();
    }
  });

  it('does not wake when the recovery claim changes during the pre-wake read', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let interrupts = 0;
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onInterrupt() {
          interrupts += 1;
          return true;
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'B2 claim change barrier' });
    const executionId = first.executionId!;
    const sessionId = first.nativeSessionRef!.sessionId;
    await firstRun.runtime.close();
    const barrier = sessionReadBarrier(firstRun.server.fetchImpl, 3);
    const second = secondRuntime(firstRun, root, {
      recoveryTimeoutMs: 500,
      fetchImpl: barrier.fetchImpl
    });
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const recovery = second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      await barrier.reached;
      firstRun.db
        .prepare(
          `UPDATE runtime_session_claims
           SET claim_id='other-owner', kind='execution'
           WHERE native_session_id = ?`
        )
        .run(sessionId);
      barrier.release();
      const receipt = await recovery;
      const resumePrompts = firstRun.server.prompts.filter(
        (prompt) => prompt.body.resume === true
      ).length;
      console.log(
        'B2-CLAIM-CHANGE',
        JSON.stringify({
          receipt,
          interrupts,
          resumePrompts,
          claim: firstRun.db
            .prepare('SELECT claim_id, kind FROM runtime_session_claims WHERE native_session_id = ?')
            .get(sessionId)
        })
      );
      expect(interrupts).toBe(0);
      expect(resumePrompts).toBe(0);
      expect(receipt.status).toBe('unknown');
      expect(receipt.reasonCode).toBe('recovery_ownership_changed');
      expect(
        firstRun.db
          .prepare('SELECT claim_id, kind FROM runtime_session_claims WHERE native_session_id = ?')
          .get(sessionId)
      ).toMatchObject({ claim_id: 'other-owner', kind: 'execution' });
    } finally {
      await second.close();
    }
  });

  it('does not wake when close races the pre-wake read', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let interrupts = 0;
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onInterrupt() {
          interrupts += 1;
          return true;
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'B2 close pre-wake barrier' });
    const executionId = first.executionId!;
    const sessionId = first.nativeSessionRef!.sessionId;
    await firstRun.runtime.close();
    const barrier = sessionReadBarrier(firstRun.server.fetchImpl, 3);
    const second = secondRuntime(firstRun, root, {
      recoveryTimeoutMs: 500,
      fetchImpl: barrier.fetchImpl
    });
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const recovery = second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      await barrier.reached;
      const closing = second.close();
      barrier.release();
      await closing;
      const receipt = await recovery;
      const resumePrompts = firstRun.server.prompts.filter(
        (prompt) => prompt.body.resume === true
      ).length;
      console.log(
        'B2-CLOSE-PRE-WAKE',
        JSON.stringify({
          receipt,
          interrupts,
          resumePrompts,
          claimActive: firstRun.db
            .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
            .get(executionId),
          claim: firstRun.db
            .prepare('SELECT claim_id, kind FROM runtime_session_claims WHERE native_session_id = ?')
            .get(sessionId)
        })
      );
      expect(interrupts).toBe(0);
      expect(resumePrompts).toBe(0);
      expect(receipt.status).toBe('unknown');
      expect(receipt.reasonCode).toBe('runtime_closed');
      expect(
        firstRun.db
          .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
          .get(executionId)
      ).toMatchObject({ claim_active: 1 });
      expect(
        firstRun.db
          .prepare('SELECT claim_id, kind FROM runtime_session_claims WHERE native_session_id = ?')
          .get(sessionId)
      ).toMatchObject({ claim_id: executionId, kind: 'execution' });
    } finally {
      await second.close();
    }
  });

  it('does not finish or release the claim when close races the post-terminal read', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let interrupts = 0;
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onInterrupt(context) {
          interrupts += 1;
          const aggregate = `session:${context.session.id}`;
          context.emit({
            type: 'session.execution.interrupted',
            created: 120,
            data: { reason: 'user' },
            durable: { aggregateID: aggregate, seq: 967, version: 1 }
          });
          return true;
        },
        onRecoveryWake(context) {
          const aggregate = `session:${context.session.id}`;
          context.emit({
            type: 'session.execution.started',
            created: 100,
            data: {},
            durable: { aggregateID: aggregate, seq: 966, version: 1 }
          });
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'B2 close read barrier' });
    const executionId = first.executionId!;
    const sessionId = first.nativeSessionRef!.sessionId;
    await firstRun.runtime.close();
    const barrier = sessionReadBarrier(firstRun.server.fetchImpl, 4);
    const second = secondRuntime(firstRun, root, {
      recoveryTimeoutMs: 500,
      fetchImpl: barrier.fetchImpl
    });
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const recovery = second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      await barrier.reached;
      const closing = second.close();
      barrier.release();
      await closing;
      const receipt = await recovery;
      console.log(
        'B2-CLOSE-BARRIER',
        JSON.stringify({
          receipt,
          interrupts,
          claimActive: firstRun.db
            .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
            .get(executionId),
          claim: firstRun.db
            .prepare('SELECT claim_id, kind FROM runtime_session_claims WHERE native_session_id = ?')
            .get(sessionId)
        })
      );
      expect(interrupts).toBe(1);
      expect(receipt.status).toBe('unknown');
      expect(receipt.reasonCode).toBe('runtime_closed');
      expect(
        firstRun.db
          .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
          .get(executionId)
      ).toMatchObject({ claim_active: 1 });
      expect(
        firstRun.db
          .prepare('SELECT claim_id, kind FROM runtime_session_claims WHERE native_session_id = ?')
          .get(sessionId)
      ).toMatchObject({ claim_id: executionId, kind: 'execution' });
    } finally {
      await second.close();
    }
  });

  it('does not interrupt when the recovery claim changes before a started event is handled', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let wakeReachedResolve: () => void = () => undefined;
    let releaseWakeResolve: () => void = () => undefined;
    const wakeReached = new Promise<void>((resolve) => {
      wakeReachedResolve = resolve;
    });
    const releaseWake = new Promise<void>((resolve) => {
      releaseWakeResolve = resolve;
    });
    let interrupts = 0;
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onInterrupt() {
          interrupts += 1;
          return true;
        },
        onRecoveryWake(context) {
          wakeReachedResolve();
          void releaseWake.then(() => {
            const aggregate = `session:${context.session.id}`;
            context.emit({
              type: 'session.execution.started',
              created: 100,
              data: {},
              durable: { aggregateID: aggregate, seq: 970, version: 1 }
            });
          });
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'B2 started claim barrier' });
    const executionId = first.executionId!;
    const sessionId = first.nativeSessionRef!.sessionId;
    await firstRun.runtime.close();
    const second = secondRuntime(firstRun, root, { recoveryTimeoutMs: 300 });
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const recovery = second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      await wakeReached;
      firstRun.db
        .prepare(
          `UPDATE runtime_session_claims
           SET claim_id='other-owner', kind='execution'
           WHERE native_session_id = ?`
        )
        .run(sessionId);
      releaseWakeResolve();
      const receipt = await recovery;
      console.log(
        'B2-STARTED-CLAIM',
        JSON.stringify({
          receipt,
          interrupts,
          claim: firstRun.db
            .prepare('SELECT claim_id, kind FROM runtime_session_claims WHERE native_session_id = ?')
            .get(sessionId)
        })
      );
      expect(interrupts).toBe(0);
      expect(receipt.status).toBe('unknown');
      expect(receipt.reasonCode).toBe('recovery_ownership_changed');
      expect(
        firstRun.db
          .prepare('SELECT claim_id, kind FROM runtime_session_claims WHERE native_session_id = ?')
          .get(sessionId)
      ).toMatchObject({ claim_id: 'other-owner', kind: 'execution' });
    } finally {
      await second.close();
    }
  });

  it('does not finish an admission-resolved recovery when close arrives during the permission read', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let interrupts = 0;
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onInterrupt() {
          interrupts += 1;
          return true;
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'B2 admission close barrier' });
    const executionId = first.executionId!;
    const sessionId = first.nativeSessionRef!.sessionId;
    const session = firstRun.server.sessions.get(sessionId)!;
    firstRun.server.messages.get(sessionId)!.push({
      id: 'msg_b2_admission_close_assistant',
      sessionID: sessionId,
      type: 'assistant',
      time: { created: Date.now(), completed: Date.now() },
      agent: session.agent,
      model: session.model,
      content: [{ type: 'text', text: 'already finished' }],
      finish: 'stop'
    });
    session.outcome = 'succeeded';
    session.time = {
      created: session.time?.created ?? 1,
      updated: Date.now(),
      busy: Date.now() - 100,
      idle: Date.now()
    };
    await firstRun.runtime.close();
    const barrier = requestBarrier(
      firstRun.server.fetchImpl,
      (url, method) => method === 'GET' && url.pathname.endsWith('/permission')
    );
    const second = secondRuntime(firstRun, root, {
      recoveryTimeoutMs: 500,
      fetchImpl: barrier.fetchImpl
    });
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const recovery = second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      await barrier.reached;
      const closing = second.close();
      barrier.release();
      await closing;
      const receipt = await recovery;
      const resumePrompts = firstRun.server.prompts.filter(
        (prompt) => prompt.body.resume === true
      ).length;
      console.log(
        'B2-ADMISSION-CLOSE',
        JSON.stringify({
          receipt,
          interrupts,
          resumePrompts,
          execution: firstRun.db
            .prepare('SELECT state, claim_active FROM runtime_executions WHERE execution_id = ?')
            .get(executionId),
          claim: firstRun.db
            .prepare('SELECT claim_id, kind FROM runtime_session_claims WHERE native_session_id = ?')
            .get(sessionId)
        })
      );
      expect(interrupts).toBe(0);
      expect(resumePrompts).toBe(0);
      expect(receipt.status).toBe('unknown');
      expect(receipt.reasonCode).toBe('runtime_closed');
      expect(
        firstRun.db
          .prepare('SELECT state, claim_active FROM runtime_executions WHERE execution_id = ?')
          .get(executionId)
      ).toMatchObject({ state: 'unknown', claim_active: 1 });
      expect(
        firstRun.db
          .prepare('SELECT claim_id, kind FROM runtime_session_claims WHERE native_session_id = ?')
          .get(sessionId)
      ).toMatchObject({ claim_id: executionId, kind: 'execution' });
    } finally {
      await second.close();
    }
  });

  it('keeps a recovery unknown when a new started arrives during the final window read', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let interrupts = 0;
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onInterrupt(context) {
          interrupts += 1;
          const aggregate = `session:${context.session.id}`;
          context.emit({
            type: 'session.execution.interrupted',
            created: 120,
            data: { reason: 'user' },
            durable: { aggregateID: aggregate, seq: 976, version: 1 }
          });
          return true;
        },
        onRecoveryWake(context) {
          const aggregate = `session:${context.session.id}`;
          context.emit({
            type: 'session.execution.started',
            created: 100,
            data: {},
            durable: { aggregateID: aggregate, seq: 975, version: 1 }
          });
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'B2 epoch window barrier' });
    const executionId = first.executionId!;
    const sessionId = first.nativeSessionRef!.sessionId;
    await firstRun.runtime.close();
    let messageLists = 0;
    const barrier = requestBarrier(
      firstRun.server.fetchImpl,
      (url, method) => {
        const parts = url.pathname.split('/').filter(Boolean);
        if (
          method !== 'GET' ||
          parts.length !== 4 ||
          parts[0] !== 'api' ||
          parts[1] !== 'session' ||
          parts[3] !== 'message'
        ) {
          return false;
        }
        messageLists += 1;
        return messageLists === 2;
      }
    );
    const second = secondRuntime(firstRun, root, {
      recoveryTimeoutMs: 500,
      fetchImpl: barrier.fetchImpl
    });
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const recovery = second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      await barrier.reached;
      firstRun.server.emit(sessionId, {
        type: 'session.execution.started',
        created: 130,
        data: {},
        durable: {
          aggregateID: `session:${sessionId}`,
          seq: 977,
          version: 1
        }
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      barrier.release();
      const receipt = await recovery;
      console.log(
        'B2-EPOCH-WINDOW',
        JSON.stringify({
          receipt,
          interrupts,
          claimActive: firstRun.db
            .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
            .get(executionId)
        })
      );
      expect(interrupts).toBe(1);
      expect(receipt.status).toBe('unknown');
      expect(receipt.reasonCode).toBe('recovery_epoch_changed');
      expect(
        firstRun.db
          .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
          .get(executionId)
      ).toMatchObject({ claim_active: 1 });
      expect(firstRun.server.openSubscribers).toBe(0);
    } finally {
      await second.close();
    }
  });

  it('keeps a user terminal unknown when only a late idle frame follows without a fresh projection', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onInterrupt() {
          return true;
        },
        onRecoveryWake(context) {
          const aggregate = `session:${context.session.id}`;
          context.emit({
            type: 'session.execution.started',
            created: 100,
            data: {},
            durable: { aggregateID: aggregate, seq: 952, version: 1 }
          });
          context.emit({
            type: 'session.execution.interrupted',
            created: 120,
            data: { reason: 'user' },
            durable: { aggregateID: aggregate, seq: 953, version: 1 }
          });
          context.emit({ type: 'session.idle', created: 110, data: {} });
          // The late idle frame is not the terminal's public projection.
          const session = context.session;
          session.outcome = 'interrupted';
          session.time = { created: 1, updated: Date.now(), busy: 100, idle: 100 };
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'B2 late idle negative' });
    const executionId = first.executionId!;
    await firstRun.runtime.close();
    const second = secondRuntime(firstRun, root, { recoveryTimeoutMs: 200 });
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const receipt = await second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      console.log('B2-LATE-IDLE', JSON.stringify(receipt));
      expect(receipt.status).toBe('unknown');
      expect(receipt.reasonCode).toBe('recovery_idle_not_observed');
      expect(
        firstRun.db
          .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
          .get(executionId)
      ).toMatchObject({ claim_active: 1 });
    } finally {
      await second.close();
    }
  });

  it('keeps an old public idle from proving a new terminal', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onInterrupt() {
          return true;
        },
        onRecoveryWake(context) {
          const aggregate = `session:${context.session.id}`;
          context.emit({
            type: 'session.execution.started',
            created: 100,
            data: {},
            durable: { aggregateID: aggregate, seq: 956, version: 1 }
          });
          context.emit({
            type: 'session.execution.interrupted',
            created: 120,
            data: { reason: 'user' },
            durable: { aggregateID: aggregate, seq: 957, version: 1 }
          });
          const session = context.session;
          session.outcome = 'interrupted';
          session.time = { created: 1, updated: Date.now(), busy: 100, idle: 110 };
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'B2 stale projection' });
    const executionId = first.executionId!;
    await firstRun.runtime.close();
    const second = secondRuntime(firstRun, root, { recoveryTimeoutMs: 200 });
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const receipt = await second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      console.log('B2-STALE-IDLE', JSON.stringify(receipt));
      expect(receipt.status).toBe('unknown');
      expect(receipt.reasonCode).toBe('recovery_idle_not_observed');
      expect(
        firstRun.db
          .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
          .get(executionId)
      ).toMatchObject({ claim_active: 1 });
    } finally {
      await second.close();
    }
  });

  it('keeps a managed actor unknown when its saved started boundary is missing', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const run = harness(root);
    const runtimeId = await registered(run);
    try {
      const first = await start(run, runtimeId, { text: 'B2 managed missing boundary' });
      const executionId = first.executionId!;
      const sessionId = first.nativeSessionRef!.sessionId;
      await waitFor(async () => {
        const value = await run.runtime.executions.observe(executionId);
        return value.state === 'succeeded' ? true : undefined;
      });
      const prompts = run.server.prompts.length;
      run.db.prepare(
        `UPDATE runtime_executions
         SET state='unknown', reason_code='runtime_closed', claim_active=1,
             started_durable_aggregate_id=NULL, started_durable_seq=NULL
         WHERE execution_id=?`
      ).run(executionId);
      run.db.prepare(
        `INSERT OR REPLACE INTO runtime_session_claims
         (native_session_id, claim_id, kind, created_at)
         VALUES (?, ?, 'execution', ?)`
      ).run(sessionId, executionId, new Date().toISOString());
      const session = run.server.sessions.get(sessionId)!;
      session.time = { created: 1, updated: Date.now(), busy: Date.now(), idle: 1 };
      const receipt = await run.runtime.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      console.log('B2-MANAGED-MISSING', JSON.stringify({ receipt, prompts }));
      expect(receipt.status).toBe('unknown');
      expect(receipt.reasonCode).toBe('recovery_original_boundary_unavailable');
      expect(run.server.prompts).toHaveLength(prompts);
      expect(
        run.db
          .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
          .get(executionId)
      ).toMatchObject({ claim_active: 1 });
    } finally {
      await run.runtime.close();
    }
  });

  it('keeps a projected terminal unknown when the public Session is still busy', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onInterrupt() {
          return true;
        },
        onRecoveryWake(context) {
          const aggregate = `session:${context.session.id}`;
          context.emit({
            type: 'session.execution.started',
            created: 100,
            data: {},
            durable: { aggregateID: aggregate, seq: 954, version: 1 }
          });
          context.emit({
            type: 'session.execution.interrupted',
            created: 120,
            data: { reason: 'user' },
            durable: { aggregateID: aggregate, seq: 955, version: 1 }
          });
          const session = context.session;
          session.outcome = 'interrupted';
          session.time = { created: 1, updated: Date.now(), busy: 100, idle: 90 };
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'B2 busy projection' });
    const executionId = first.executionId!;
    await firstRun.runtime.close();
    const second = secondRuntime(firstRun, root, { recoveryTimeoutMs: 200 });
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const receipt = await second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      console.log('B2-BUSY', JSON.stringify(receipt));
      expect(receipt.status).toBe('unknown');
      expect(receipt.reasonCode).toBe('recovery_busy');
      expect((await second.executions.observe(executionId)).state).toBe('unknown');
      expect(
        firstRun.db
          .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
          .get(executionId)
      ).toMatchObject({ claim_active: 1 });
    } finally {
      await second.close();
    }
  });

  it('reuses the saved started boundary for a managed original actor without a new prompt', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let interrupts = 0;
    let startedBoundary:
      | { readonly aggregateId: string; readonly seq: number; readonly occurredAt: string }
      | undefined;
    const run = harness(root, {
      hooks: {
        onInterrupt(context) {
          interrupts += 1;
          expect(startedBoundary).toBeDefined();
          context.emit({
            type: 'session.execution.interrupted',
            created: Date.now(),
            data: { reason: 'user' },
            durable: {
              aggregateID: startedBoundary!.aggregateId,
              seq: startedBoundary!.seq + 1,
              version: 1
            }
          });
          return true;
        }
      }
    });
    const runtimeId = await registered(run);
    try {
      const first = await start(run, runtimeId, { text: 'B2 managed actor' });
      const executionId = first.executionId!;
      const sessionId = first.nativeSessionRef!.sessionId;
      await waitFor(async () => {
        const value = await run.runtime.executions.observe(executionId);
        return value.state === 'succeeded' ? true : undefined;
      });
      const saved = run.db
        .prepare(
          `SELECT e.occurred_at AS occurredAt,
                  e.durable_aggregate_id AS aggregateId,
                  e.durable_seq AS seq
           FROM runtime_executions x
           JOIN runtime_execution_events e
             ON e.execution_id = x.execution_id
            AND e.durable_aggregate_id = x.started_durable_aggregate_id
            AND e.durable_seq = x.started_durable_seq
           WHERE x.execution_id = ?
           ORDER BY e.sequence DESC LIMIT 1`
        )
        .get(executionId) as
        | { occurredAt: string; aggregateId: string; seq: number }
        | undefined;
      expect(saved).toBeDefined();
      startedBoundary = {
        aggregateId: saved!.aggregateId,
        seq: saved!.seq,
        occurredAt: saved!.occurredAt
      };
      const startedAt = Date.parse(startedBoundary.occurredAt);
      expect(Number.isFinite(startedAt)).toBe(true);
      const prompts = run.server.prompts.length;
      const startedBefore = run.server.events.filter(
        (event) => event.type === 'session.execution.started'
      ).length;
      run.db.prepare(
        `UPDATE runtime_executions
         SET state='unknown', reason_code='runtime_closed', claim_active=1
         WHERE execution_id=?`
      ).run(executionId);
      run.db.prepare(
        `INSERT OR REPLACE INTO runtime_session_claims
         (native_session_id, claim_id, kind, created_at)
         VALUES (?, ?, 'execution', ?)`
      ).run(sessionId, executionId, new Date().toISOString());
      const session = run.server.sessions.get(sessionId)!;
      session.time = {
        created: 1,
        updated: Date.now(),
        busy: startedAt,
        idle: startedAt - 1
      };
      const receipt = await run.runtime.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      const startedAfter = run.server.events.filter(
        (event) => event.type === 'session.execution.started'
      ).length;
      console.log(
        'B2-MANAGED-ACTOR',
        JSON.stringify({
          receipt,
          prompts,
          interrupts,
          startedBefore,
          startedAfter
        })
      );
      expect(interrupts).toBe(1);
      expect(startedAfter).toBe(startedBefore);
      expect(receipt.status).toBe('resolved');
      expect(receipt.snapshot?.state).toBe('interrupted');
      expect(run.server.prompts).toHaveLength(prompts);
      expect(
        run.db
          .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
          .get(executionId)
      ).toMatchObject({ claim_active: 0 });
      expect(
        run.db
          .prepare('SELECT claim_id FROM runtime_session_claims WHERE native_session_id = ?')
          .get(sessionId)
      ).toBeUndefined();
    } finally {
      await run.runtime.close();
    }
  });
});

describe('W04B recovery lifecycle', () => {
  it('uses the captured terminal when a same-millisecond new started arrives during Session readback', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let interrupts = 0;
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onInterrupt(context) {
          interrupts += 1;
          const aggregate = `session:${context.session.id}`;
          context.emit({
            type: 'session.execution.interrupted',
            created: 100,
            data: { reason: 'user' },
            durable: { aggregateID: aggregate, seq: 981, version: 1 }
          });
          return true;
        },
        onRecoveryWake(context) {
          const aggregate = `session:${context.session.id}`;
          context.emit({
            type: 'session.execution.started',
            created: 100,
            data: {},
            durable: { aggregateID: aggregate, seq: 980, version: 1 }
          });
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'B2 lifecycle candidate' });
    const executionId = first.executionId!;
    const sessionId = first.nativeSessionRef!.sessionId;
    await firstRun.runtime.close();
    const barrier = sessionReadBarrier(firstRun.server.fetchImpl, 4);
    const second = secondRuntime(firstRun, root, {
      recoveryTimeoutMs: 500,
      fetchImpl: barrier.fetchImpl
    });
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const recovery = second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      await barrier.reached;
      firstRun.server.emit(sessionId, {
        type: 'session.execution.started',
        created: 100,
        data: {},
        durable: {
          aggregateID: `session:${sessionId}`,
          seq: 982,
          version: 1
        }
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      barrier.release();
      let receipt;
      try {
        receipt = await recovery;
      } catch (error) {
        console.log('B2-LIFECYCLE-CANDIDATE-ERROR', String(error));
        throw error;
      }
      console.log(
        'B2-LIFECYCLE-CANDIDATE',
        JSON.stringify({
          receipt,
          interrupts,
          claimActive: firstRun.db
            .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
            .get(executionId)
        })
      );
      expect(receipt.status).toBe('unknown');
      expect(receipt.reasonCode).toBe('recovery_epoch_changed');
      expect(
        firstRun.db
          .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
          .get(executionId)
      ).toMatchObject({ claim_active: 1 });
    } finally {
      barrier.release();
      await second.close();
    }
  });

  for (const mode of ['deadline', 'close'] as const) {
    it(`settles a hung recovery wake ACK by ${mode}`, async () => {
      const root = temporaryDirectory();
      temporaryDirectories.push(root);
      let terminalResolve: () => void = () => undefined;
      const terminalSeen = new Promise<void>((resolve) => {
        terminalResolve = resolve;
      });
      const firstRun = harness(root, {
        hooks: {
          beforePrompt() {
            return 'throw';
          },
          recoveryPromptResponse: 'hang',
          onInterrupt(context) {
            const aggregate = `session:${context.session.id}`;
            context.emit({
              type: 'session.execution.interrupted',
              created: 100,
              data: { reason: 'user' },
              durable: { aggregateID: aggregate, seq: 984, version: 1 }
            });
            terminalResolve();
            return true;
          },
          onRecoveryWake(context) {
            const aggregate = `session:${context.session.id}`;
            context.emit({
              type: 'session.execution.started',
              created: 100,
              data: {},
              durable: { aggregateID: aggregate, seq: 983, version: 1 }
            });
          }
        }
      });
      const runtimeId = await registered(firstRun);
      const first = await start(firstRun, runtimeId, { text: `B2 hang ${mode}` });
      const executionId = first.executionId!;
      await firstRun.runtime.close();
      const second = secondRuntime(firstRun, root, {
        recoveryTimeoutMs: mode === 'deadline' ? 100 : 5000
      });
      try {
        await second.nativeSessions.prepare({
          runtimeId,
          scopeId: SCOPE_ID,
          workspaceDirectory: root,
          settings: settings()
        });
        const recovery = second.executions.recoverExecution(executionId, {
          operationId: operationId(),
          intent: 'cancel'
        });
        let receipt;
        if (mode === 'close') {
          await terminalSeen;
          const closing = second.close();
          receipt = await recovery;
          await closing;
        } else {
          const outcome = await Promise.race([
            recovery.then((value) => ({ receipt: value })),
            new Promise<{ pending: true }>((resolve) =>
              setTimeout(() => resolve({ pending: true }), 1000)
            )
          ]);
          if ('pending' in outcome) {
            await second.close();
            await recovery.catch(() => undefined);
            throw new Error('recovery remained pending past the configured deadline');
          }
          receipt = outcome.receipt;
        }
        const resumePrompts = firstRun.server.prompts.filter(
          (prompt) => prompt.body.resume === true
        ).length;
        console.log(
          'B2-LIFECYCLE-HANG',
          mode,
          JSON.stringify({
            receipt,
            resumePrompts,
            claimActive: firstRun.db
              .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
              .get(executionId)
          })
        );
        expect(resumePrompts).toBe(1);
        expect(receipt.status).toBe('unknown');
        if (mode === 'deadline') expect(receipt.reasonCode).toBe('recovery_timeout');
        else expect(receipt.reasonCode).toBe('runtime_closed');
        expect(
          firstRun.db
            .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
            .get(executionId)
        ).toMatchObject({ claim_active: 1 });
        expect(firstRun.server.hangingRecoveryPrompts).toBe(0);
        expect(firstRun.server.openSubscribers).toBe(0);
      } finally {
        await second.close();
      }
    });
  }

  for (const mode of ['error', 'eof'] as const) {
    it(`takes over pump ${mode} during terminal readback`, async () => {
      const root = temporaryDirectory();
      temporaryDirectories.push(root);
      let interrupts = 0;
      const firstRun = harness(root, {
        hooks: {
          beforePrompt() {
            return 'throw';
          },
          onInterrupt(context) {
            interrupts += 1;
            const aggregate = `session:${context.session.id}`;
            context.emit({
              type: 'session.execution.interrupted',
              created: 100,
              data: { reason: 'user' },
              durable: { aggregateID: aggregate, seq: 986, version: 1 }
            });
            return true;
          },
          onRecoveryWake(context) {
            const aggregate = `session:${context.session.id}`;
            context.emit({
              type: 'session.execution.started',
              created: 100,
              data: {},
              durable: { aggregateID: aggregate, seq: 985, version: 1 }
            });
          }
        }
      });
      const runtimeId = await registered(firstRun);
      const first = await start(firstRun, runtimeId, { text: `B2 pump ${mode}` });
      const executionId = first.executionId!;
      await firstRun.runtime.close();
      const barrier = sessionReadBarrier(firstRun.server.fetchImpl, 4);
      const second = secondRuntime(firstRun, root, {
        recoveryTimeoutMs: 5000,
        fetchImpl: barrier.fetchImpl
      });
      try {
        await second.nativeSessions.prepare({
          runtimeId,
          scopeId: SCOPE_ID,
          workspaceDirectory: root,
          settings: settings()
        });
        const recovery = second.executions.recoverExecution(executionId, {
          operationId: operationId(),
          intent: 'cancel'
        });
        await barrier.reached;
        if (mode === 'error') {
          firstRun.server.errorSubscribers(new Error('fixture SSE failure'));
        } else {
          firstRun.server.closeSubscribers();
        }
        const outcome = await Promise.race([
          recovery.then((value) => ({ receipt: value })),
          new Promise<{ pending: true }>((resolve) =>
            setTimeout(() => resolve({ pending: true }), 1000)
          )
        ]);
        if ('pending' in outcome) {
          barrier.release();
          await second.close();
          await recovery.catch(() => undefined);
          throw new Error(`recovery remained pending after pump ${mode}`);
        }
        const receipt = outcome.receipt;
        barrier.release();
        console.log(
          'B2-LIFECYCLE-PUMP',
          mode,
          JSON.stringify({
            receipt,
            interrupts,
            claimActive: firstRun.db
              .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
              .get(executionId)
          })
        );
        expect(interrupts).toBe(1);
        expect(receipt.status).toBe('unknown');
        expect(receipt.reasonCode).toBe(
          mode === 'error' ? 'recovery_stream_failed' : 'recovery_stream_ended'
        );
        expect(
          firstRun.db
            .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
            .get(executionId)
        ).toMatchObject({ claim_active: 1 });
        expect(firstRun.server.openSubscribers).toBe(0);
      } finally {
        barrier.release();
        await second.close();
      }
    });
  }

  it('does not write awake for a late managed interrupt ACK after unknown receipt', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let terminalResolve: () => void = () => undefined;
    const terminalSeen = new Promise<void>((resolve) => {
      terminalResolve = resolve;
    });
    const run = harness(root, {
      hooks: {
        interruptResponse: 'hang',
        onInterrupt(context) {
          const aggregate = `session:${context.session.id}`;
          context.emit({
            type: 'session.execution.interrupted',
            created: Date.now(),
            data: { reason: 'user' },
            durable: {
              aggregateID: aggregate,
              seq: 990,
              version: 1
            }
          });
          terminalResolve();
          return true;
        }
      }
    });
    const runtimeId = await registered(run);
    try {
      const first = await start(run, runtimeId, { text: 'B2 late managed ACK' });
      const executionId = first.executionId!;
      const sessionId = first.nativeSessionRef!.sessionId;
      await waitFor(async () => {
        const value = await run.runtime.executions.observe(executionId);
        return value.state === 'succeeded' ? true : undefined;
      });
      const saved = run.db
        .prepare(
          `SELECT e.occurred_at AS occurredAt,
                  e.durable_aggregate_id AS aggregateId,
                  e.durable_seq AS seq
           FROM runtime_executions x
           JOIN runtime_execution_events e
             ON e.execution_id = x.execution_id
            AND e.durable_aggregate_id = x.started_durable_aggregate_id
            AND e.durable_seq = x.started_durable_seq
           WHERE x.execution_id = ?
           ORDER BY e.sequence DESC LIMIT 1`
        )
        .get(executionId) as
        | { occurredAt: string; aggregateId: string; seq: number }
        | undefined;
      expect(saved).toBeDefined();
      const startedAt = Date.parse(saved!.occurredAt);
      expect(Number.isFinite(startedAt)).toBe(true);
      const prompts = run.server.prompts.length;
      run.db.prepare(
        `UPDATE runtime_executions
         SET state='unknown', reason_code='runtime_closed', claim_active=1
         WHERE execution_id=?`
      ).run(executionId);
      run.db.prepare(
        `INSERT OR REPLACE INTO runtime_session_claims
         (native_session_id, claim_id, kind, created_at)
         VALUES (?, ?, 'execution', ?)`
      ).run(sessionId, executionId, new Date().toISOString());
      const session = run.server.sessions.get(sessionId)!;
      session.time = {
        created: 1,
        updated: Date.now(),
        busy: startedAt,
        idle: startedAt - 1
      };
      const operation = operationId();
      const recovery = run.runtime.executions.recoverExecution(executionId, {
        operationId: operation,
        intent: 'cancel'
      });
      await terminalSeen;
      console.log('B2-LATE-MANAGED-AFTER-TERMINAL', JSON.stringify({ hangingInterrupts: run.server.hangingInterrupts, prompts: run.server.prompts.length, openSubscribers: run.server.openSubscribers }));
      run.server.closeSubscribers();
      const receipt = await recovery;
      const rowBefore = run.db
        .prepare(
          `SELECT status, phase, receipt_json
           FROM runtime_execution_recoveries WHERE recovery_operation_id = ?`
        )
        .get(operation) as
        | { status: string; phase: string; receipt_json: string }
        | undefined;
      expect(rowBefore).toBeDefined();
      expect(receipt.status).toBe('unknown');
      expect(rowBefore!.status).toBe('unknown');
      expect(rowBefore!.phase).not.toBe('awake');
      expect(run.server.hangingInterrupts).toBe(1);
      run.server.releaseInterruptResponses();
      await waitFor(() => (run.server.hangingInterrupts === 0 ? true : undefined));
      const rowAfter = run.db
        .prepare(
          `SELECT status, phase, receipt_json
           FROM runtime_execution_recoveries WHERE recovery_operation_id = ?`
        )
        .get(operation) as
        | { status: string; phase: string; receipt_json: string }
        | undefined;
      console.log(
        'B2-LATE-MANAGED-ACK',
        JSON.stringify({
          receipt,
          rowBefore,
          rowAfter,
          prompts: run.server.prompts.length,
          hangingInterrupts: run.server.hangingInterrupts,
          openSubscribers: run.server.openSubscribers
        })
      );
      expect(rowAfter).toEqual(rowBefore);
      expect(run.server.prompts).toHaveLength(prompts);
      expect(run.server.hangingInterrupts).toBe(0);
      expect(run.server.openSubscribers).toBe(0);
      expect(
        run.db
          .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
          .get(executionId)
      ).toMatchObject({ claim_active: 1 });
    } finally {
      run.server.releaseInterruptResponses();
      await run.runtime.close();
    }
  });

  it('keeps a window-value recovery unknown when the stream ends before final commit', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let interrupts = 0;
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onInterrupt(context) {
          interrupts += 1;
          const aggregate = `session:${context.session.id}`;
          context.emit({
            type: 'session.execution.interrupted',
            created: 100,
            data: { reason: 'user' },
            durable: { aggregateID: aggregate, seq: 992, version: 1 }
          });
          return true;
        },
        onRecoveryWake(context) {
          const aggregate = `session:${context.session.id}`;
          context.emit({
            type: 'session.execution.started',
            created: 100,
            data: {},
            durable: { aggregateID: aggregate, seq: 991, version: 1 }
          });
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'B2 late window end' });
    const executionId = first.executionId!;
    await firstRun.runtime.close();
    let messageLists = 0;
    const baseFetch = firstRun.server.fetchImpl;
    const fetchImpl = async (input: string | URL, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const parts = url.pathname.split('/').filter(Boolean);
      const method = (init.method ?? 'GET').toUpperCase();
      if (
        method === 'GET' &&
        parts.length === 4 &&
        parts[0] === 'api' &&
        parts[1] === 'session' &&
        parts[3] === 'message'
      ) {
        messageLists += 1;
        if (messageLists === 2) {
          const response = await baseFetch(input, init);
          const text = await response.text();
          const transform = new TransformStream<Uint8Array, Uint8Array>({
            flush() {
              // Let the window response value win its race, then end the stream
              // before the gateway reaches the final candidate classification.
              let end = (): void => {
                firstRun.server.errorSubscribers(new Error('late pump error'));
              };
              for (let index = 0; index < 4; index += 1) {
                const next = end;
                end = () => queueMicrotask(next);
              }
              end();
            }
          });
          const writer = transform.writable.getWriter();
          void writer.write(new TextEncoder().encode(text));
          void writer.close();
          return new Response(transform.readable, {
            status: response.status,
            headers: response.headers
          });
        }
      }
      return baseFetch(input, init);
    };
    const second = secondRuntime(firstRun, root, {
      recoveryTimeoutMs: 500,
      fetchImpl
    });
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const receipt = await second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      console.log(
        'B2-WINDOW-LATE-END',
        JSON.stringify({
          receipt,
          interrupts,
          messageLists,
          claimActive: firstRun.db
            .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
            .get(executionId),
          openSubscribers: firstRun.server.openSubscribers
        })
      );
      expect(receipt.status).toBe('unknown');
      expect(receipt.reasonCode).toBe('recovery_stream_failed');
      expect(
        firstRun.db
          .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
          .get(executionId)
      ).toMatchObject({ claim_active: 1 });
      expect(firstRun.server.openSubscribers).toBe(0);
    } finally {
      await second.close();
    }
  });

  it('ends promptly when the stream reaches EOF before any terminal', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    let interrupts = 0;
    const firstRun = harness(root, {
      hooks: {
        beforePrompt() {
          return 'throw';
        },
        onInterrupt() {
          interrupts += 1;
          return true;
        },
        onRecoveryWake() {
          // Deliberately no started/terminal.
        }
      }
    });
    const runtimeId = await registered(firstRun);
    const first = await start(firstRun, runtimeId, { text: 'B2 EOF before terminal' });
    const executionId = first.executionId!;
    await firstRun.runtime.close();
    const second = secondRuntime(firstRun, root, { recoveryTimeoutMs: 5000 });
    try {
      await second.nativeSessions.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: root,
        settings: settings()
      });
      const recovery = second.executions.recoverExecution(executionId, {
        operationId: operationId(),
        intent: 'cancel'
      });
      await waitFor(async () => {
        const count = firstRun.server.prompts.filter(
          (prompt) => prompt.body.resume === true
        ).length;
        return count === 1 ? true : undefined;
      });
      firstRun.server.closeSubscribers();
      const outcome = await Promise.race([
        recovery.then((value) => ({ receipt: value })),
        new Promise<{ pending: true }>((resolve) =>
          setTimeout(() => resolve({ pending: true }), 1000)
        )
      ]);
      if ('pending' in outcome) {
        await second.close();
        await recovery.catch(() => undefined);
        throw new Error('recovery remained pending after pre-terminal EOF');
      }
      const receipt = outcome.receipt;
      console.log(
        'B2-LIFECYCLE-EOF',
        JSON.stringify({
          receipt,
          interrupts,
          claimActive: firstRun.db
            .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
            .get(executionId)
        })
      );
      expect(interrupts).toBe(0);
      expect(receipt.status).toBe('unknown');
      expect(receipt.reasonCode).toBe('recovery_stream_ended');
      expect(
        firstRun.db
          .prepare('SELECT claim_active FROM runtime_executions WHERE execution_id = ?')
          .get(executionId)
      ).toMatchObject({ claim_active: 1 });
      expect(firstRun.server.openSubscribers).toBe(0);
    } finally {
      await second.close();
    }
  });
});

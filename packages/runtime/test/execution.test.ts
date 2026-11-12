import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  RuntimeModuleError,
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
  let next = 0;
  const runtime = createRuntimeModule({
    database: db as unknown as RuntimeDatabase,
    dataRoot: root,
    probeVersion: async () => 'v2.2.7',
    secretReader,
    authorizer: options.authorizer ?? new LocalOwnerRuntimeAuthorizer(),
    processSpawner: spawner,
    findFreePort: async () => spawner.nextPort(),
    fetchImpl: server.fetchImpl,
    metadataPollIntervalMs: 1,
    moveConfirmIntervalMs: 1,
    idFactory: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`,
    ...(options.maxActiveExecutions === undefined
      ? {}
      : { maxActiveExecutions: options.maxActiveExecutions })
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
      return value.state === 'waiting' ? value : undefined;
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
    const unknown = await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
      return value.state === 'unknown' ? value : undefined;
    });
    expect(unknown.reasonCode).toBe('prompt_dispatch_unknown');
    expect(run.server.prompts).toHaveLength(1);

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
    await run.runtime.executions.replyApproval(receipt.executionId!, {
      operationId: replyOperation,
      requestId: 'perm_1',
      decision: 'once'
    });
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
    const starting = start(run, runtimeId, { text: 'stop race' });
    await waitFor(async () => (run.server.prompts.length === 1 ? true : undefined));
    const receipt = await starting;
    const stop = await run.runtime.executions.interrupt(receipt.executionId!, operationId());
    expect(stop.status).toBe('accepted');
    expect(stop.reasonCode).toBe('interrupt_pending_dispatch');
    releasePrompt?.();
    const snapshot = await waitFor(async () => {
      const value = await run.runtime.executions.observe(receipt.executionId!);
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

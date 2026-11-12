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
    readonly streamReadyTimeoutMs?: number;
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
      : { maxActiveExecutions: options.maxActiveExecutions }),
    ...(options.streamReadyTimeoutMs === undefined
      ? {}
      : { streamReadyTimeoutMs: options.streamReadyTimeoutMs })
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

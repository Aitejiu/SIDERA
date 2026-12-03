import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  CatalogModuleError,
  LocalOwnerResourceAuthorizer,
  LocalOwnerSecretAuthorizer,
  catalogMigrations,
  createCatalogModule,
  type CatalogDatabase,
  type CatalogService,
  type CredentialRef,
  type ResolvedExecutionAssignment,
  type RoleSummary,
  type SecretStore
} from '@workbench/catalog';
import { chatMigrations, createChatModule, type ChatDatabase } from '@workbench/chat';
import {
  DenyAllRuntimeAuthorizer,
  LocalOwnerRuntimeAuthorizer,
  RuntimeModuleError,
  WORKBENCH_CONTRACT_VERSION,
  createRuntimeModule,
  runtimeMigrations,
  type ApprovalReply,
  type ExecutionEvent,
  type ExecutionEventPage,
  type ExecutionSnapshot,
  type ExecutionStartReceipt,
  type NativeSessionRef,
  type RuntimeChildProcess,
  type RuntimeDatabase,
  type RuntimeExecutionGateway,
  type RuntimeExecutionRequest,
  type RuntimeProcessSpawner,
  type RuntimeResourceReader,
  type RuntimeSecretReader,
  type StopReceipt,
  type Uuid
} from '@workbench/runtime';

const roleId = '11111111-1111-4111-8111-111111111111';
const runtimeId = '22222222-2222-4222-8222-222222222222';
const executionId = '33333333-3333-4333-8333-333333333333';

const temporaryDirectories: string[] = [];

function removeTreeForce(directory: string): void {
  if (!existsSync(directory)) return;
  const makeWritable = (target: string): void => {
    const st = statSync(target);
    if (st.isDirectory()) {
      chmodSync(target, 0o700);
      for (const name of readdirSync(target)) makeWritable(path.join(target, name));
    } else {
      chmodSync(target, 0o600);
    }
  };
  try {
    makeWritable(directory);
  } catch {
    // best-effort chmod before rmSync
  }
  rmSync(directory, { recursive: true, force: true });
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    removeTreeForce(directory);
  }
});

class FakeCatalog implements CatalogService {
  readonly settings: ResolvedExecutionAssignment = {
    role: { roleId, revision: 3 },
    runtimeConfig: { runtimeConfigId: '55555555-5555-4555-8555-555555555555', revision: 1 },
    scopeId: roleId,
    settings: {
      roleRevision: 3,
      scopeId: roleId,
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
      instructions: ['headless test role'],
      skills: [],
      mcp: []
    },
    configHash: 'sha256:test',
    fieldSources: { model: 'role' },
    runnable: true,
    missing: []
  };

  #notUsed(): never {
    throw new CatalogModuleError('invalid_request', 'not used');
  }

  async listRoles(): Promise<readonly RoleSummary[]> {
    return [];
  }

  async getRole(): Promise<RoleSummary> {
    return this.#notUsed();
  }

  async createRole(): Promise<RoleSummary> {
    return this.#notUsed();
  }

  async updateRole(): Promise<RoleSummary> {
    return this.#notUsed();
  }

  async archiveRole(): Promise<RoleSummary> {
    return this.#notUsed();
  }

  async listRuntimeConfigs(): Promise<never> {
    return this.#notUsed();
  }

  async getRuntimeConfig(): Promise<never> {
    return this.#notUsed();
  }

  async createRuntimeConfig(): Promise<never> {
    return this.#notUsed();
  }

  async updateRuntimeConfig(): Promise<never> {
    return this.#notUsed();
  }

  async archiveRuntimeConfig(): Promise<never> {
    return this.#notUsed();
  }

  async listResources(): Promise<never> {
    return this.#notUsed();
  }

  async getResource(): Promise<never> {
    return this.#notUsed();
  }

  async createResource(): Promise<never> {
    return this.#notUsed();
  }

  async updateResource(): Promise<never> {
    return this.#notUsed();
  }

  async archiveResource(): Promise<never> {
    return this.#notUsed();
  }

  async resolveExecution(): Promise<ResolvedExecutionAssignment> {
    return this.settings;
  }

  async listCredentials(): Promise<never> {
    return this.#notUsed();
  }

  async getCredential(): Promise<never> {
    return this.#notUsed();
  }

  async createCredential(): Promise<never> {
    return this.#notUsed();
  }

  async setCredentialSecret(): Promise<never> {
    return this.#notUsed();
  }

  async revokeCredential(): Promise<never> {
    return this.#notUsed();
  }
}

class FakeGateway implements RuntimeExecutionGateway {
  lastRequest: RuntimeExecutionRequest | undefined;

  async start(request: RuntimeExecutionRequest): Promise<ExecutionStartReceipt> {
    this.lastRequest = request;
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId: request.operationId,
      status: 'accepted',
      executionId,
      nativeSessionRef: { runtimeId, sessionId: 'opaque-native-session' }
    };
  }

  async getOperation(operationId: Uuid): Promise<ExecutionStartReceipt> {
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      operationId,
      status: 'accepted',
      executionId,
      nativeSessionRef: { runtimeId, sessionId: 'opaque-native-session' }
    };
  }

  async observe(): Promise<ExecutionSnapshot> {
    return {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      executionId,
      runtimeId,
      state: 'running',
      requestedModel: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
      nativeSessionRef: { runtimeId, sessionId: 'opaque-native-session' },
      lastEventSequence: 2
    };
  }

  async events(): Promise<ExecutionEventPage> {
    return { events: [], nextSequence: 2, hasMore: false };
  }

  async interrupt(_executionId: Uuid, operationId: Uuid): Promise<StopReceipt> {
    return { operationId, status: 'stopped' };
  }

  async replyApproval(_executionId: Uuid, _reply: ApprovalReply): Promise<void> {}

  async reconcile(): Promise<ExecutionSnapshot> {
    return this.observe();
  }

  async moveSession(reference: NativeSessionRef): Promise<NativeSessionRef> {
    return reference;
  }
}

class MemorySecretStore implements SecretStore {
  readonly #values = new Map<string, string>();
  reads = 0;

  async putNew(ref: CredentialRef, secret: string): Promise<void> {
    if (this.#values.has(ref.credentialId)) {
      throw new CatalogModuleError('credential_store_failed', `Duplicate secret for ${ref.credentialId}`);
    }
    this.#values.set(ref.credentialId, secret);
  }

  async replaceOwned(ref: CredentialRef, secret: string): Promise<void> {
    this.#values.set(ref.credentialId, secret);
  }

  async read(ref: CredentialRef): Promise<string> {
    this.reads += 1;
    const value = this.#values.get(ref.credentialId);
    if (value === undefined) {
      throw new CatalogModuleError('credential_not_found', `Missing secret for ${ref.credentialId}`);
    }
    return value;
  }

  async deleteOwned(ref: CredentialRef): Promise<void> {
    this.#values.delete(ref.credentialId);
  }
}

class SyntheticChild extends EventEmitter implements RuntimeChildProcess {
  readonly pid: number;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly killSignals: NodeJS.Signals[] = [];
  exited = false;

  get killed(): boolean {
    return this.killSignals.length > 0;
  }

  constructor(pid: number, port: number) {
    super();
    this.pid = pid;
    setImmediate(() => {
      this.stdout.write(`server listening on http://127.0.0.1:${port}\nserver password headless-pw\n`);
    });
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.killSignals.push(signal);
    if (this.exited) return false;
    this.exited = true;
    setImmediate(() => this.emit('exit', 0, null));
    return true;
  }
}

class SyntheticSpawner implements RuntimeProcessSpawner {
  readonly children: SyntheticChild[] = [];
  readonly portToPid = new Map<number, number>();
  readonly portToConfigDir = new Map<number, string>();
  #nextPort = 47200;

  nextPort(): number {
    this.#nextPort += 1;
    return this.#nextPort;
  }

  spawn(
    _command: string,
    args: readonly string[],
    options: { readonly env: Record<string, string> }
  ): RuntimeChildProcess {
    const portIndex = args.indexOf('--port');
    const port = portIndex >= 0 ? Number(args[portIndex + 1]) : this.nextPort();
    const pid = 9100 + this.children.length + 1;
    if (options.env.XDG_CONFIG_HOME) this.portToConfigDir.set(port, options.env.XDG_CONFIG_HOME);
    this.portToPid.set(port, pid);
    const child = new SyntheticChild(pid, port);
    this.children.push(child);
    return child;
  }
}

interface SyntheticTurnHandle {
  readonly sessionID: string;
  readonly text: string;
  complete(outcome?: 'succeeded' | 'failed' | 'interrupted'): void;
}

function createSyntheticOpenCodeStub(
  dataRoot: string,
  spawner: SyntheticSpawner,
  options: { readonly holdPrompts?: boolean } = {}
) {
  const sessions = new Map<string, Record<string, unknown>>();
  const messages = new Map<string, Record<string, unknown>[]>();
  const durableSeq = new Map<string, number>();
  const subscribers = new Set<{ enqueue(chunk: string): void; close(): void }>();
  const promptCalls: Array<{ readonly sessionID: string; readonly text: string }> = [];
  const heldTurns: SyntheticTurnHandle[] = [];
  let lastEventTime = 0;

  const findConfigs = (): Array<{ path: string; config: Record<string, any> }> => {
    const out: Array<{ path: string; config: Record<string, any> }> = [];
    const walk = (dir: string): void => {
      if (!existsSync(dir)) return;
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        const st = statSync(full);
        if (st.isDirectory()) walk(full);
        else if (name === 'opencode.jsonc') {
          out.push({ path: full, config: JSON.parse(readFileSync(full, 'utf8')) });
        }
      }
    };
    walk(dataRoot);
    return out;
  };

  const emit = (sessionID: string, event: Record<string, unknown>): void => {
    lastEventTime = Math.max(Date.now(), lastEventTime + 1);
    const created = lastEventTime;
    const session = sessions.get(sessionID) as Record<string, any> | undefined;
    if (session && event.type === 'session.execution.started') {
      session.time = { ...(session.time ?? { created }), updated: created, busy: created };
    } else if (session && typeof event.type === 'string' && event.type.startsWith('session.execution.')) {
      const outcome = event.type.split('.')[2];
      if (outcome === 'succeeded' || outcome === 'failed' || outcome === 'interrupted') {
        const prevIdle = session.time?.idle ?? 0;
        session.time = { ...(session.time ?? { created }), updated: created, idle: Math.max(created, prevIdle + 1) };
        session.outcome = outcome;
      }
    }
    const payload = JSON.stringify({
      ...event,
      created,
      data: { ...((event.data as Record<string, unknown> | undefined) ?? {}), sessionID }
    });
    for (const sub of subscribers) sub.enqueue(`data: ${payload}\n\n`);
  };

  const nextDurable = (sessionID: string) => {
    const seq = (durableSeq.get(sessionID) ?? 0) + 1;
    durableSeq.set(sessionID, seq);
    return { aggregateID: `session:${sessionID}`, seq, version: 1 };
  };

  const fetchImpl = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init.method ?? 'GET').toUpperCase();
    const parts = url.pathname.split('/').filter(Boolean);
    const port = Number(url.port);
    const pid = spawner.portToPid.get(port);
    if (pid === undefined) {
      throw new Error(`Synthetic OpenCode stub received request for unregistered port ${url.port} (${method} ${url.pathname})`);
    }
    const configDir = spawner.portToConfigDir.get(port);
    if (!configDir) {
      throw new Error(`Synthetic OpenCode stub has no XDG_CONFIG_HOME bound for port ${url.port}`);
    }
    const entry = findConfigs().find((e) => e.path.startsWith(configDir));
    if (!entry) {
      throw new Error(`Synthetic OpenCode stub found no opencode.jsonc under ${configDir} for port ${url.port}`);
    }
    const config = entry.config;
    const directory = url.searchParams.get('location[directory]') ?? '';

    const models = (): Record<string, unknown>[] => {
      const alias = Object.keys(config.providers ?? {})[0];
      const modelId = config.model?.model;
      const variant = config.model?.variant;
      if (!alias || !modelId) return [];
      return [
        {
          providerID: alias,
          id: modelId,
          modelID: modelId,
          name: 'synthetic-model',
          status: 'active',
          enabled: true,
          variants: variant ? [{ id: variant, settings: { reasoningEffort: variant } }] : []
        }
      ];
    };

    const skills = (): Record<string, unknown>[] => {
      const roots = Array.isArray(config.skills) ? config.skills : [];
      const found: Record<string, unknown>[] = [];
      const walk = (dir: string): void => {
        if (!existsSync(dir)) return;
        for (const name of readdirSync(dir)) {
          const full = path.join(dir, name);
          const st = statSync(full);
          if (st.isDirectory()) walk(full);
          else if (name === 'SKILL.md') {
            const text = readFileSync(full, 'utf8');
            const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
            const skillName = /^name:\s*(.+)$/m.exec(fm)?.[1]?.trim() ?? name;
            const description = /^description:\s*(.+)$/m.exec(fm)?.[1]?.trim();
            found.push({ id: skillName, name: skillName, path: full, ...(description ? { description } : {}) });
          }
        }
      };
      for (const r of roots) if (typeof r === 'string') walk(r);
      return found;
    };

    if (method === 'GET' && url.pathname === '/api/info') {
      return Response.json({ version: '2.4.3', pid });
    }
    if (method === 'GET' && url.pathname === '/api/provider') {
      const data = Object.keys(config.providers ?? {}).map((id) => ({
        id,
        canonical: config.providers[id]?.canonical ?? id,
        name: id,
        activation: 'enabled'
      }));
      return Response.json({ location: { directory }, data });
    }
    if (method === 'GET' && url.pathname === '/api/model') {
      return Response.json({ location: { directory }, data: models() });
    }
    if (method === 'GET' && url.pathname === '/api/model/default') {
      return Response.json({ location: { directory }, data: models()[0] ?? null });
    }
    if (method === 'GET' && url.pathname === '/api/agent') {
      const agentId = Object.keys(config.agents ?? {})[0];
      const agent = agentId ? config.agents[agentId] : undefined;
      const data = agentId
        ? [
            {
              id: agentId,
              name: agentId,
              mode: agent.mode,
              system: agent.system,
              ...(agent.model
                ? {
                    model: {
                      providerID: agent.model.providerID,
                      id: agent.model.model,
                      ...(agent.model.variant ? { variant: agent.model.variant } : {})
                    }
                  }
                : {}),
              hidden: false
            },
            { id: 'title', name: 'Title', mode: 'primary', hidden: false },
            { id: 'summary', name: 'Summary', mode: 'primary', hidden: false },
            { id: 'compaction', name: 'Compaction', mode: 'primary', hidden: false }
          ]
        : [];
      return Response.json({ location: { directory }, data });
    }
    if (method === 'GET' && url.pathname === '/api/config') {
      return Response.json([{ type: 'document', path: entry.path, info: config }]);
    }
    if (method === 'GET' && url.pathname.startsWith('/api/integration/')) {
      const id = decodeURIComponent(url.pathname.split('/')[3] ?? '');
      return Response.json({
        location: { directory },
        data: {
          id,
          name: id,
          methods: [{ type: 'env', names: ['WORKBENCH_OPENCODE_MODEL_KEY'] }],
          connections: [{ type: 'env', name: 'WORKBENCH_OPENCODE_MODEL_KEY' }]
        }
      });
    }
    if (method === 'GET' && url.pathname === '/api/skill') {
      return Response.json({ location: { directory }, data: skills() });
    }
    if (method === 'GET' && url.pathname === '/api/mcp') {
      return Response.json({ location: { directory }, data: [] });
    }
    if (method === 'GET' && url.pathname === '/api/event') {
      let current: { enqueue(chunk: string): void; close(): void } | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const enc = new TextEncoder();
          let closed = false;
          current = {
            enqueue(chunk: string) {
              if (closed) return;
              try {
                controller.enqueue(enc.encode(chunk));
              } catch {
                closed = true;
                subscribers.delete(current!);
              }
            },
            close() {
              if (closed) return;
              closed = true;
              subscribers.delete(current!);
              try {
                controller.close();
              } catch {}
            }
          };
          subscribers.add(current);
          current.enqueue(
            `data: ${JSON.stringify({ id: 'evt_conn', type: 'server.connected', created: Date.now(), data: {} })}\n\n`
          );
        },
        cancel() {
          current?.close();
        }
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (method === 'POST' && url.pathname === '/api/session') {
      const body = JSON.parse(String(init.body ?? '{}')) as Record<string, any>;
      const session = {
        id: body.id,
        projectID: 'project',
        title: body.title,
        location: body.location,
        model: body.model,
        agent: body.agent,
        metadata: body.metadata,
        time: { created: Date.now(), updated: Date.now() }
      };
      sessions.set(body.id, session);
      return Response.json({ data: session });
    }
    if (parts[0] === 'api' && parts[1] === 'session' && parts[2]) {
      const sessionID = decodeURIComponent(parts[2]);
      const session = sessions.get(sessionID) as Record<string, any> | undefined;
      if (!session) return Response.json({ _tag: 'NotFound', message: 'not found' }, { status: 404 });

      if (parts.length === 3 && method === 'GET') {
        return Response.json({ data: session });
      }
      if (parts.length === 3 && method === 'PATCH') {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        if ('metadata' in body) session.metadata = body.metadata;
        if ('title' in body) session.title = body.title;
        if ('permissions' in body) session.permissions = body.permissions;
        session.time = { ...(session.time ?? {}), updated: Date.now() };
        return new Response(null, { status: 204 });
      }
      if ((parts[3] === 'model' || parts[3] === 'agent') && method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        if (parts[3] === 'model') session.model = body.model;
        else session.agent = body.agent;
        session.time = { ...(session.time ?? {}), updated: Date.now() };
        return new Response(null, { status: 204 });
      }
      if (parts[3] === 'message' && method === 'GET') {
        const list = messages.get(sessionID) ?? [];
        if (parts[4] !== undefined) {
          const msg = list.find((m) => m.id === decodeURIComponent(parts[4]!));
          return msg
            ? Response.json({ data: msg })
            : Response.json({ _tag: 'NotFound', message: 'not found' }, { status: 404 });
        }
        const sorted = url.searchParams.get('order') === 'desc' ? [...list].reverse() : [...list];
        return Response.json({ data: sorted, cursor: { previous: null, next: null } });
      }
      if (parts[3] === 'inbox' && method === 'GET') {
        return Response.json({ data: [] });
      }
      if (parts[3] === 'permission' && method === 'GET') {
        return Response.json({ data: [] });
      }
      if (parts[3] === 'prompt' && method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as { id: string; text: string };
        const now = Date.now();
        const userMessage = { id: body.id, sessionID, time: { created: now }, type: 'user', payload: { text: body.text }, delivery: 'queue' };
        const list = messages.get(sessionID) ?? [];
        list.push(userMessage);
        messages.set(sessionID, list);
        promptCalls.push({ sessionID, text: body.text });
        session.time = { created: session.time?.created ?? now, updated: now, busy: now };

        const assistantId = `msg_asst_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        const assistantModel = {
          providerID: session.model?.providerID ?? 'unknown',
          id: session.model?.id ?? session.model?.model ?? 'unknown',
          ...(session.model?.variant ? { variant: session.model.variant } : {})
        };
        const emitFinish = (outcome: 'succeeded' | 'failed' | 'interrupted' = 'succeeded') => {
          list.push({
            id: assistantId,
            type: 'assistant',
            time: { created: now, completed: Date.now() },
            agent: session.agent,
            model: assistantModel,
            content: [{ type: 'text', text: 'headless ok' }],
            finish: 'stop'
          });
          emit(sessionID, {
            type: `session.execution.${outcome}`,
            data: outcome === 'interrupted' ? { reason: 'user' } : {},
            durable: nextDurable(sessionID)
          });
        };

        setImmediate(() => {
          emit(sessionID, { type: 'session.execution.started', data: {}, durable: nextDurable(sessionID) });
          emit(sessionID, { type: 'session.text.started', data: { assistantMessageID: assistantId, ordinal: 0 } });
          emit(sessionID, { type: 'session.text.delta', data: { assistantMessageID: assistantId, ordinal: 0, delta: 'headless ok' } });
          emit(sessionID, { type: 'session.text.ended', data: { assistantMessageID: assistantId, ordinal: 0, text: 'headless ok' } });
          if (!options.holdPrompts) {
            emitFinish('succeeded');
          }
        });

        if (options.holdPrompts) {
          heldTurns.push({ sessionID, text: body.text, complete: emitFinish });
        }
        return Response.json({ data: userMessage });
      }
      if (parts[3] === 'interrupt' && method === 'POST') {
        const pending = heldTurns.find((t) => t.sessionID === sessionID);
        setImmediate(() => {
          if (pending) {
            pending.complete('interrupted');
          } else {
            emit(sessionID, {
              type: 'session.execution.interrupted',
              data: { reason: 'user' },
              durable: nextDurable(sessionID)
            });
          }
        });
        return Response.json({ interrupted: true });
      }
    }

    return Response.json({ _tag: 'NotFound', message: 'not found' }, { status: 404 });
  };

  return { fetchImpl, promptCalls, heldTurns };
}

async function waitFor<T>(fn: () => Promise<T> | T, predicate: (value: T) => boolean, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T;
  while (true) {
    last = await fn();
    if (predicate(last)) return last;
    if (Date.now() >= deadline) {
      throw new Error(`waitFor timed out; last value: ${JSON.stringify(last)}`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

function createMigratedSqlite(includeChat: boolean): Database.Database {
  const db = new Database(':memory:');
  const sets = includeChat
    ? [runtimeMigrations, catalogMigrations, chatMigrations]
    : [runtimeMigrations, catalogMigrations];
  for (const migrations of sets) {
    for (const migration of migrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
  }
  return db;
}

describe('headless composition', () => {
  it('runs catalog -> runtime without chat, web or browser identity', async () => {
    const catalog = createCatalogModule({ service: new FakeCatalog() });
    const gateway = new FakeGateway();
    const runtime = createRuntimeModule({ executionGateway: gateway });

    expect(catalog.availability).toBe('available');
    expect(runtime.availability.execution).toBe('available');

    const assignment = await catalog.service.resolveExecution({ roleRef: { roleId, revision: 3 } });
    const receipt = await runtime.executions.start({
      operationId: '44444444-4444-4444-8444-444444444444',
      runtimeId,
      workspaceDirectory: '/tmp/workbench-headless-project',
      input: { text: 'hello' },
      settings: assignment.settings
    });

    expect(receipt.status).toBe('accepted');
    expect(receipt.executionId).toBe(executionId);
    expect(gateway.lastRequest?.settings.roleRevision).toBe(3);
    expect(gateway.lastRequest?.settings.model?.variant).toBe('max');
  });

  it('reports unavailable capabilities instead of inventing success', async () => {
    const catalog = createCatalogModule();
    const runtime = createRuntimeModule();

    expect(runtime.registry.list()).toEqual([]);
    expect(() => runtime.registry.describe(runtimeId)).toThrow(RuntimeModuleError);

    await expect(catalog.service.listRoles()).rejects.toMatchObject({
      code: 'catalog_unavailable',
      reasonCode: 'not_implemented'
    });
    await expect(
      runtime.executions.start({
        operationId: '44444444-4444-4444-8444-444444444444',
        runtimeId,
        workspaceDirectory: '/tmp/workbench-headless-project',
        input: { text: 'hello' },
        settings: {
          roleRevision: 1,
          model: { providerId: 'p', modelId: 'm' },
          instructions: [],
          skills: [],
          mcp: []
        }
      })
    ).rejects.toMatchObject({ code: 'runtime_unavailable', reasonCode: 'not_implemented' });
  });

  it('keeps public execution events serializable and versioned', () => {
    const event: ExecutionEvent = {
      contractVersion: WORKBENCH_CONTRACT_VERSION,
      executionId,
      sequence: 1,
      kind: 'status',
      occurredAt: '2026-11-11T00:00:00.000Z',
      operationId: '44444444-4444-4444-8444-444444444444',
      nativeSessionRef: { runtimeId, sessionId: 'opaque-native-session' },
      data: { state: 'running', truncated: false }
    };

    expect(JSON.parse(JSON.stringify(event))).toEqual(event);
    expect(event.contractVersion).toBe('workbench.v1');
  });

  it('fails closed on omitted authorizer, explicit denial, or missing credential with zero side effects', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'wb-headless-deny-'));
    temporaryDirectories.push(root);
    const workspaceDir = path.join(root, 'workspace');
    mkdirSync(workspaceDir, { recursive: true });

    const db = createMigratedSqlite(false);
    const spawner = new SyntheticSpawner();
    const stub = createSyntheticOpenCodeStub(root, spawner);
    let secretReadCount = 0;

    try {
      const makeSettings = () => ({
        roleRevision: 1,
        scopeId: randomUUID(),
        model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
        instructions: ['fail-closed'],
        skills: [],
        mcp: [],
        credentialIds: [randomUUID()]
      });

      // Branch 1: Omitted authorizer on real SQLite assembly leaves native session & execution services unconfigured
      const unconfiguredRuntime = createRuntimeModule({
        database: db as unknown as RuntimeDatabase,
        dataRoot: path.join(root, 'runtime-no-authorizer'),
        probeVersion: async () => 'v2.4.3',
        secretReader: {
          async read(_ctx, credentialId) {
            secretReadCount += 1;
            return { credentialId, version: 1, value: 'unused-secret' };
          }
        },
        processSpawner: spawner,
        findFreePort: async () => spawner.nextPort(),
        fetchImpl: stub.fetchImpl
      });
      const installed = await unconfiguredRuntime.installations.register({
        executablePath: '/tmp/synthetic-opencode'
      });
      expect(unconfiguredRuntime.availability.nativeSessions).toBe('not_implemented');
      expect(unconfiguredRuntime.availability.execution).toBe('not_implemented');

      await expect(
        unconfiguredRuntime.nativeSessions.prepare({
          runtimeId: installed.runtimeId,
          scopeId: randomUUID(),
          workspaceDirectory: workspaceDir,
          settings: makeSettings()
        })
      ).rejects.toMatchObject({ code: 'runtime_unavailable', reasonCode: 'not_implemented' });

      await expect(
        unconfiguredRuntime.executions.start({
          operationId: randomUUID(),
          runtimeId: installed.runtimeId,
          workspaceDirectory: workspaceDir,
          input: { text: 'omitted authorizer' },
          settings: makeSettings()
        })
      ).rejects.toMatchObject({ code: 'runtime_unavailable', reasonCode: 'not_implemented' });

      expect(secretReadCount).toBe(0);
      expect(spawner.children).toHaveLength(0);
      await unconfiguredRuntime.close();

      // Branch 2: Explicit DenyAllRuntimeAuthorizer rejects before SecretReader or child spawn
      const deniedRuntime = createRuntimeModule({
        database: db as unknown as RuntimeDatabase,
        dataRoot: path.join(root, 'runtime-denied'),
        probeVersion: async () => 'v2.4.3',
        secretReader: {
          async read(_ctx, credentialId) {
            secretReadCount += 1;
            return { credentialId, version: 1, value: 'unused-secret' };
          }
        },
        authorizer: new DenyAllRuntimeAuthorizer(),
        processSpawner: spawner,
        findFreePort: async () => spawner.nextPort(),
        fetchImpl: stub.fetchImpl
      });
      expect(deniedRuntime.availability.nativeSessions).toBe('available');
      expect(deniedRuntime.availability.execution).toBe('available');

      await expect(
        deniedRuntime.executions.start({
          operationId: randomUUID(),
          runtimeId: installed.runtimeId,
          workspaceDirectory: workspaceDir,
          input: { text: 'should be denied' },
          settings: makeSettings()
        })
      ).rejects.toMatchObject({
        code: 'runtime_unavailable',
        reasonCode: 'runtime_preparation_denied'
      });

      expect(secretReadCount).toBe(0);
      expect(spawner.children).toHaveLength(0);
      await deniedRuntime.close();

      // Branch 3: Authorized runtime reaches SecretReader once and fails closed when the credential is missing
      const missingSecretStore = new MemorySecretStore();
      const authorizedRuntime = createRuntimeModule({
        database: db as unknown as RuntimeDatabase,
        dataRoot: path.join(root, 'runtime-missing-cred'),
        probeVersion: async () => 'v2.4.3',
        secretReader: {
          async read(_ctx, credentialId) {
            const value = await missingSecretStore.read({ credentialId });
            return { credentialId, version: 1, value };
          }
        },
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        processSpawner: spawner,
        findFreePort: async () => spawner.nextPort(),
        fetchImpl: stub.fetchImpl
      });

      const missingCredReceipt = await authorizedRuntime.executions.start({
        operationId: randomUUID(),
        runtimeId: installed.runtimeId,
        workspaceDirectory: workspaceDir,
        input: { text: 'missing secret' },
        settings: makeSettings()
      });
      expect(missingCredReceipt.status).toBe('rejected');
      expect(missingCredReceipt.reasonCode).toBe('model_credential_unavailable');
      expect(missingSecretStore.reads).toBe(1);
      expect(spawner.children).toHaveLength(0);
      await authorizedRuntime.close();
    } finally {
      db.close();
    }
  });

  it('composes real SQLite catalog + runtime without chat or web for pinned-revision start, idempotent getOperation, observe, events, interrupt and close', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'wb-headless-sqlite-'));
    temporaryDirectories.push(root);
    const runtimeRoot = path.join(root, 'runtime');
    const resourceRoot = path.join(root, 'catalog-resources');
    const workspaceDir = path.join(root, 'workspace');
    mkdirSync(workspaceDir, { recursive: true });

    const db = createMigratedSqlite(false);
    const secretStore = new MemorySecretStore();
    const spawner = new SyntheticSpawner();
    const stub = createSyntheticOpenCodeStub(runtimeRoot, spawner, { holdPrompts: true });

    let catalogRef: ReturnType<typeof createCatalogModule> | undefined;
    let resourceReads = 0;

    const secretReader: RuntimeSecretReader = {
      async read(context, credentialId) {
        const result = await catalogRef!.secrets.readWithVersion(
          {
            actor: 'local-owner',
            purpose: context.purpose === 'mcp' ? 'mcp' : 'execution',
            ...(context.scopeId === undefined ? {} : { scopeId: context.scopeId }),
            ...(context.roleRevision === undefined ? {} : { roleRevision: context.roleRevision }),
            ...(context.resourceRef === undefined ? {} : { resourceRef: context.resourceRef })
          },
          { credentialId }
        );
        return { credentialId: result.credentialId, version: result.version, value: result.value };
      }
    };

    const resourceReader: RuntimeResourceReader = {
      async read(context, selection) {
        resourceReads += 1;
        const skills = [];
        for (const pin of selection.skills) {
          const ref = { resourceId: pin.resourceId!, revision: pin.revision! };
          const body = await catalogRef!.service.readResourcePackage(ref, {
            actor: 'local-owner',
            action: 'execute',
            runtimeId: context.runtimeId,
            scopeId: context.scopeId,
            roleId: context.scopeId,
            roleRevision: context.roleRevision,
            resourceRef: ref
          });
          if (!('files' in body)) throw new Error('Expected skill package body');
          skills.push({ pin, package: body });
        }
        return { skills, mcp: [] };
      }
    };

    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: runtimeRoot,
      probeVersion: async () => 'v2.4.3',
      secretReader,
      resourceReader,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      processSpawner: spawner,
      findFreePort: async () => spawner.nextPort(),
      fetchImpl: stub.fetchImpl,
      metadataPollIntervalMs: 1
    });

    const catalog = createCatalogModule({
      database: db as unknown as CatalogDatabase,
      secretStore,
      localCredentialSource: 'macos_keychain',
      authorizer: new LocalOwnerSecretAuthorizer(),
      resourceAuthorizer: new LocalOwnerResourceAuthorizer(),
      resourceRoot,
      runtimeDescriptions: () => runtime.registry.list()
    });
    catalogRef = catalog;

    try {
      const installation = await runtime.installations.register({ executablePath: '/tmp/synthetic-opencode' });
      const cred = await catalog.service.createCredential({ alias: 'headless-key', usage: 'model-provider' });
      await catalog.service.setCredentialSecret(cred.credentialId, cred.version, 'sk-headless-test');

      const skill = await catalog.service.createResource({
        kind: 'skill',
        name: 'Headless Guide',
        description: 'Pinned headless skill',
        ownership: { kind: 'shared' }
      });
      const skillSaved = await catalog.service.saveResourcePackage!(
        skill.resourceId,
        skill.revision,
        { actor: 'local-owner', action: 'manage' },
        {
          format: 'workbench-skill-v1',
          files: [
            {
              path: 'SKILL.md',
              encoding: 'utf8',
              content: '---\nname: headless-guide\ndescription: "Pinned guide"\n---\n\n# Guide\n'
            }
          ]
        }
      );

      const rtConfig = await catalog.service.createRuntimeConfig({
        name: 'Headless Config',
        runtimeId: installation.runtimeId,
        model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
        credentialIds: [cred.credentialId]
      });

      const roleRev1 = await catalog.service.createRole({
        name: 'Headless Worker',
        instructions: 'Pinned revision 1 instruction',
        runtimeConfigId: rtConfig.runtimeConfigId,
        resources: [{ resourceId: skillSaved.resourceId, revision: skillSaved.revision }]
      });
      await catalog.service.updateRole(roleRev1.roleId, roleRev1.revision, {
        instructions: 'Updated revision 2 instruction'
      });

      // Resolve historical revision 1 explicitly (independent of head revision 2)
      const assignment = await catalog.service.resolveExecution({
        roleRef: { roleId: roleRev1.roleId, revision: 1 }
      });
      expect(assignment.runnable).toBe(true);
      expect(assignment.role.revision).toBe(1);
      expect(assignment.settings.instructions).toEqual(['Pinned revision 1 instruction']);
      expect(assignment.settings.skills).toHaveLength(1);

      const opId = randomUUID();
      const startReceipt = await runtime.executions.start({
        operationId: opId,
        runtimeId: installation.runtimeId,
        workspaceDirectory: workspaceDir,
        input: { text: 'Execute headless step' },
        settings: assignment.settings
      });
      expect(startReceipt.status).toBe('accepted');
      expect(startReceipt.executionId).toBeDefined();
      expect(resourceReads).toBe(1);

      // Idempotent getOperation returns the exact original receipt without dispatching again
      const replayed = await runtime.executions.getOperation(opId);
      expect(replayed).toEqual(startReceipt);
      expect(stub.promptCalls).toHaveLength(1);

      // Observe running execution and verify persisted serializable events
      const running = await waitFor(
        () => runtime.executions.observe(startReceipt.executionId!),
        (snap) => snap.state === 'running'
      );
      expect(running.state).toBe('running');

      const page = await waitFor(
        () => runtime.executions.events(startReceipt.executionId!, 0),
        (p) => p.events.some((e) => e.kind === 'reply.delta')
      );
      expect(page.events.some((e) => e.kind === 'reply.delta')).toBe(true);
      expect(JSON.parse(JSON.stringify(page))).toEqual(page);

      // Interrupt cleanly and observe native terminal interrupted state
      const stopReceipt = await runtime.executions.interrupt(startReceipt.executionId!, randomUUID());
      expect(stopReceipt.status).toBe('accepted');

      const stopped = await waitFor(
        () => runtime.executions.observe(startReceipt.executionId!),
        (snap) => snap.state === 'interrupted'
      );
      expect(stopped.state).toBe('interrupted');
    } finally {
      await runtime.close();
      db.close();
    }

    expect(spawner.children.length).toBeGreaterThanOrEqual(1);
    expect(spawner.children.every((c) => c.killed)).toBe(true);
  });

  it('shares one RuntimeModule concurrency pool between createChatModule and an external headless caller', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'wb-headless-shared-pool-'));
    temporaryDirectories.push(root);
    const runtimeRoot = path.join(root, 'runtime');
    const chatWorkspace = path.join(root, 'chat-workspace');
    const headlessWorkspace = path.join(root, 'headless-workspace');
    mkdirSync(chatWorkspace, { recursive: true });
    mkdirSync(headlessWorkspace, { recursive: true });

    const db = createMigratedSqlite(true);
    const secretStore = new MemorySecretStore();
    const spawner = new SyntheticSpawner();
    const stub = createSyntheticOpenCodeStub(runtimeRoot, spawner, { holdPrompts: true });

    let catalogRef: ReturnType<typeof createCatalogModule> | undefined;
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: runtimeRoot,
      probeVersion: async () => 'v2.4.3',
      secretReader: {
        async read(context, credentialId) {
          const result = await catalogRef!.secrets.readWithVersion(
            {
              actor: 'local-owner',
              purpose: 'execution',
              ...(context.scopeId === undefined ? {} : { scopeId: context.scopeId }),
              ...(context.roleRevision === undefined ? {} : { roleRevision: context.roleRevision })
            },
            { credentialId }
          );
          return { credentialId: result.credentialId, version: result.version, value: result.value };
        }
      },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      processSpawner: spawner,
      findFreePort: async () => spawner.nextPort(),
      fetchImpl: stub.fetchImpl,
      metadataPollIntervalMs: 1,
      maxActiveExecutions: 1
    });

    const catalog = createCatalogModule({
      database: db as unknown as CatalogDatabase,
      secretStore,
      localCredentialSource: 'macos_keychain',
      authorizer: new LocalOwnerSecretAuthorizer(),
      resourceAuthorizer: new LocalOwnerResourceAuthorizer(),
      resourceRoot: path.join(root, 'catalog-resources'),
      runtimeDescriptions: () => runtime.registry.list()
    });
    catalogRef = catalog;

    const chat = createChatModule({
      database: db as unknown as ChatDatabase,
      catalog: catalog.service,
      runtime: runtime.executions,
      defaultWorkspaceDirectory: chatWorkspace,
      pollIntervalMs: 15
    });

    try {
      const installation = await runtime.installations.register({ executablePath: '/tmp/synthetic-opencode' });
      const cred = await catalog.service.createCredential({ alias: 'shared-pool-key', usage: 'model-provider' });
      await catalog.service.setCredentialSecret(cred.credentialId, cred.version, 'sk-shared-pool');

      const rtConfig = await catalog.service.createRuntimeConfig({
        name: 'Shared Pool Config',
        runtimeId: installation.runtimeId,
        model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
        credentialIds: [cred.credentialId]
      });

      const chatRole = await catalog.service.createRole({
        name: 'Chat Consumer Role',
        instructions: 'Chat role',
        runtimeConfigId: rtConfig.runtimeConfigId
      });
      const headlessRole = await catalog.service.createRole({
        name: 'External Headless Role',
        instructions: 'Headless role',
        runtimeConfigId: rtConfig.runtimeConfigId
      });
      const headlessAssignment = await catalog.service.resolveExecution({
        roleRef: { roleId: headlessRole.roleId, revision: headlessRole.revision }
      });

      // Direction 1: Chat holds the single capacity slot -> external headless caller gets busy/runtime_capacity
      const createdChat = await chat.service.create({ roleId: chatRole.roleId, directory: chatWorkspace });
      await chat.service.submit(createdChat.chatId, {
        inputId: randomUUID(),
        kind: 'message',
        text: 'Chat turn holding the shared capacity slot'
      });

      await waitFor(() => stub.heldTurns.length, (count) => count === 1);
      await waitFor(
        async () => (await chat.service.read(createdChat.chatId)).currentExecutionState,
        (state) => state === 'running'
      );

      const headlessOpId = randomUUID();
      const busyReceipt = await runtime.executions.start({
        operationId: headlessOpId,
        runtimeId: installation.runtimeId,
        workspaceDirectory: headlessWorkspace,
        input: { text: 'Headless turn while chat occupies capacity' },
        settings: headlessAssignment.settings
      });
      expect(busyReceipt.status).toBe('busy');
      expect(busyReceipt.reasonCode).toBe('runtime_capacity');
      expect(stub.promptCalls).toHaveLength(1);

      // Release Chat's slot -> retrying headless with the same operationId is now accepted
      stub.heldTurns[0]!.complete('succeeded');
      await waitFor(
        async () => (await chat.service.read(createdChat.chatId)).currentExecutionState,
        (state) => state === null || state === undefined
      );

      const acceptedAfterRelease = await runtime.executions.start({
        operationId: headlessOpId,
        runtimeId: installation.runtimeId,
        workspaceDirectory: headlessWorkspace,
        input: { text: 'Headless turn while chat occupies capacity' },
        settings: headlessAssignment.settings
      });
      expect(acceptedAfterRelease.status).toBe('accepted');
      await waitFor(() => stub.heldTurns.length, (count) => count === 2);
      await waitFor(
        () => runtime.executions.observe(acceptedAfterRelease.executionId!),
        (snap) => snap.state === 'running'
      );

      // Direction 2: External headless holds the single capacity slot -> Chat attempts dispatch,
      // records input.busy/runtime_capacity, and waits until the headless execution releases the slot
      const secondChatInputId = randomUUID();
      const secondChatText = 'Second chat turn waiting for headless to release shared capacity';
      await chat.service.submit(createdChat.chatId, {
        inputId: secondChatInputId,
        kind: 'message',
        text: secondChatText
      });

      const busyRecord = await waitFor(
        async () => {
          const page = await chat.service.records(createdChat.chatId, 0, 200);
          return page.records.find(
            (record) =>
              record.kind === 'input.busy' &&
              record.data.inputId === secondChatInputId &&
              record.data.reasonCode === 'runtime_capacity'
          );
        },
        (record) => record !== undefined
      );
      expect(busyRecord?.kind).toBe('input.busy');
      expect(busyRecord?.data.inputId).toBe(secondChatInputId);
      expect(busyRecord?.data.reasonCode).toBe('runtime_capacity');
      expect(stub.promptCalls.filter((call) => call.text === secondChatText)).toHaveLength(0);
      expect(stub.promptCalls).toHaveLength(2);

      // Release headless turn -> Chat automatically acquires capacity and finishes
      stub.heldTurns[1]!.complete('succeeded');
      await waitFor(
        () => runtime.executions.observe(acceptedAfterRelease.executionId!),
        (snap) => snap.state === 'succeeded'
      );
      await waitFor(() => stub.heldTurns.length, (count) => count === 3);
      await waitFor(
        async () => (await chat.service.read(createdChat.chatId)).currentExecutionState,
        (state) => state === 'running'
      );
      stub.heldTurns[2]!.complete('succeeded');

      const secondInput = await waitFor(
        () => chat.service.readInput(createdChat.chatId, secondChatInputId),
        (inp) => inp.status === 'succeeded'
      );
      expect(secondInput.status).toBe('succeeded');
    } finally {
      await chat.close();
      await runtime.close();
      db.close();
    }
  });
});

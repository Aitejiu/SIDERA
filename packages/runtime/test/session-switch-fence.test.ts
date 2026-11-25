import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  OpenCodeProcessManager,
  RuntimeStore,
  runtimeMigrations,
  type RuntimeDatabase,
  type ExecutionStartReceipt,
  type RuntimeExecutionRequest,
  type RuntimeNativeSession,
  type RuntimeNativeSessionService,
  type RuntimePreparation,
  type RuntimeSecretReader
} from '../src/index.js';
import {
  RuntimeNativeService,
  providerAliasFor,
  type SessionSwitchFence
} from '../src/native-service.js';
import { RuntimeExecutionService } from '../src/execution-service.js';
import type { NativeExecutionPort } from '../src/execution-port.js';
import type {
  NativeSessionInfo,
  NativeSessionMessage
} from '../src/adapters/opencode/protocol.js';
import {
  CREDENTIAL_ID,
  FakeSpawner,
  SCOPE_ID,
  SECRET,
  createFakeNativeServer,
  temporaryDirectory,
  workspace,
  type FakeNativeHooks
} from './native-fixtures.js';

const temporaryDirectories: string[] = [];
const NOW = '2026-11-26T00:00:00.000Z';
const MODEL = { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' };

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function database(file?: string): Database.Database {
  const db = file === undefined ? new Database(':memory:') : new Database(file);
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

function settings() {
  return {
    roleRevision: 1,
    scopeId: SCOPE_ID,
    model: MODEL,
    instructions: ['Do the named test work.'],
    skills: [],
    mcp: [],
    credentialIds: [CREDENTIAL_ID]
  };
}

interface BackgroundJob {
  readonly id: string;
  readonly sessionID: string;
  readonly kind: 'shell' | 'subagent' | 'image';
  readonly status: 'running' | 'completed' | 'error' | 'cancelled';
  readonly shellID?: string;
  readonly command?: string;
  readonly childSessionID?: string;
  readonly agent?: string;
  readonly description?: string;
  readonly time?: { readonly started: number; readonly completed?: number };
}

interface InboxItem {
  readonly id: string;
  readonly sessionID: string;
  readonly type: string;
}

interface PermissionItem {
  readonly id: string;
  readonly sessionID: string;
  readonly action: string;
  readonly resources: readonly string[];
}

interface MessageItem {
  readonly id: string;
  readonly sessionID: string;
  readonly type: string;
  readonly status?: string;
  readonly retry?: Readonly<Record<string, unknown>>;
}

interface FormItem {
  readonly id: string;
  readonly sessionID: string;
  readonly title: string;
  readonly fields: readonly Readonly<Record<string, unknown>>[];
}

interface SwitchState {
  readonly active: Set<string>;
  readonly jobs: BackgroundJob[];
  readonly descendantSessionIds: Set<string>;
  readonly inbox: InboxItem[];
  readonly permissions: PermissionItem[];
  readonly forms: FormItem[];
  readonly messages: MessageItem[];
  readonly requests: string[];
  jobsUnavailable: boolean;
  infoVersion?: string;
  activeReads: number;
  jobReads: number;
  sessionReads: number;
  infoReads: number;
  onActiveRead?: (count: number) => void | Promise<void>;
  onJobRead?: (count: number) => void | Promise<void>;
  onSessionRead?: (count: number) => void | Promise<void>;
  onInfoRead?: (count: number) => void | Promise<void>;
}

interface Harness {
  readonly root: string;
  readonly db: Database.Database;
  readonly store: RuntimeStore;
  readonly spawner: FakeSpawner;
  readonly manager: OpenCodeProcessManager;
  readonly facade: RuntimeNativeService;
  readonly runtimeId: string;
  readonly state: SwitchState;
  readonly sessions: Map<string, Record<string, unknown>>;
  readonly baseRequests: string[];
  readonly secretReads: { count: number };
  readonly fetchImpl: (input: string | URL, init?: RequestInit) => Promise<Response>;
  prepareUsed(): Promise<{ preparation: RuntimePreparation; session: RuntimeNativeSession }>;
  processId(sessionId: string): string;
}

async function openHarness(options: {
  readonly root?: string;
  readonly file?: string;
  readonly state?: SwitchState;
  readonly hooks?: FakeNativeHooks;
  readonly sessionSwitchTimeoutMs?: number;
} = {}): Promise<Harness> {
  const root = options.root ?? temporaryDirectory();
  if (options.root === undefined) temporaryDirectories.push(root);
  const rootPath = root;
  const db = database(options.file);
  const store = new RuntimeStore(db as unknown as RuntimeDatabase);
  const runtimeId = randomUUID();
  store.createInstallation({
    runtimeId,
    kind: 'opencode',
    executablePath: '/tmp/opencode-s2b2-r',
    version: 'v2.2.7',
    capabilities: {},
    registeredAt: NOW
  });
  const spawner = new FakeSpawner();
  const base = createFakeNativeServer(rootPath, spawner, options.hooks);
  const state: SwitchState =
    options.state ?? {
      active: new Set(),
      jobs: [],
      descendantSessionIds: new Set(),
      inbox: [],
      permissions: [],
      forms: [],
      messages: [],
      requests: [],
      jobsUnavailable: false,
      activeReads: 0,
      jobReads: 0,
      sessionReads: 0,
      infoReads: 0
    };

  const fetchImpl = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init.method ?? 'GET').toUpperCase();
    state.requests.push(`${method} ${url.pathname}${url.search}`);

    if (method === 'GET' && url.pathname === '/api/info') {
      state.infoReads += 1;
      await state.onInfoRead?.(state.infoReads);
      const response = await base.fetchImpl(input, init);
      if (state.infoVersion === undefined) return response;
      const body = (await response.json()) as Record<string, unknown>;
      return Response.json({ ...body, version: state.infoVersion });
    }

    if (method === 'GET' && url.pathname === '/api/session/active') {
      state.activeReads += 1;
      await state.onActiveRead?.(state.activeReads);
      return Response.json({
        data: Object.fromEntries(
          [...state.active].map((sessionId) => [sessionId, { type: 'running' }])
        )
      });
    }

    if (method === 'GET' && url.pathname === '/api/experimental/job') {
      state.jobReads += 1;
      await state.onJobRead?.(state.jobReads);
      if (state.jobsUnavailable) {
        return Response.json({ _tag: 'NotFound', message: 'not found' }, { status: 404 });
      }
      const sessionId = url.searchParams.get('sessionID') ?? '';
      const descendants = url.searchParams.get('descendants') === 'true';
      return Response.json({
        data: state.jobs.filter(
          (job) =>
            job.sessionID === sessionId ||
            (descendants && state.descendantSessionIds.has(job.sessionID))
        )
      });
    }

    const subresource = /^\/api\/session\/([^/]+)\/(inbox|permission|form|message)$/.exec(
      url.pathname
    );
    if (method === 'GET' && subresource !== null) {
      const sessionId = decodeURIComponent(subresource[1]!);
      const kind = subresource[2]!;
      if (kind === 'inbox') {
        return Response.json({
          data: state.inbox.filter((item) => item.sessionID === sessionId)
        });
      }
      if (kind === 'permission') {
        return Response.json({
          data: state.permissions.filter((item) => item.sessionID === sessionId)
        });
      }
      if (kind === 'form') {
        return Response.json({
          data: state.forms.filter((item) => item.sessionID === sessionId)
        });
      }
      const type = url.searchParams.get('type');
      let messages = state.messages.filter((item) => item.sessionID === sessionId);
      if (type !== null) messages = messages.filter((item) => item.type === type);
      if (url.searchParams.get('order') === 'desc') messages = [...messages].reverse();
      const limit = Number(url.searchParams.get('limit') ?? '50');
      return Response.json({
        data: messages.slice(0, Number.isFinite(limit) ? limit : 50),
        cursor: { previous: null, next: null }
      });
    }

    if (
      method === 'GET' &&
      /^\/api\/session\/[^/]+$/.test(url.pathname) &&
      url.pathname !== '/api/session/active'
    ) {
      state.sessionReads += 1;
      await state.onSessionRead?.(state.sessionReads);
    }

    return base.fetchImpl(input, init);
  };

  const manager = new OpenCodeProcessManager({
    store,
    runtimeId,
    dataRoot: rootPath,
    spawner,
    findFreePort: async () => spawner.nextPort(),
    fetchImpl,
    idFactory: () => randomUUID()
  });
  const secretReads = { count: 0 };
  const secretReader: RuntimeSecretReader = {
    async read(_context, credentialId) {
      secretReads.count += 1;
      return { credentialId, version: 7, value: SECRET };
    }
  };
  const facade = new RuntimeNativeService({
    store,
    processManager: manager,
    runtimeId,
    dataRoot: rootPath,
    secretReader,
    authorizer: new LocalOwnerRuntimeAuthorizer(),
    fetchImpl,
    sessionSwitchTimeoutMs: options.sessionSwitchTimeoutMs ?? 1_000
  });

  const harness: Harness = {
    root: rootPath,
    db,
    store,
    spawner,
    manager,
    facade,
    runtimeId,
    state,
    sessions: base.sessions,
    baseRequests: base.requests,
    secretReads,
    fetchImpl,
    async prepareUsed() {
      const preparation = await facade.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: rootPath,
        settings: settings()
      });
      const session = await facade.createSession({
        preparationId: preparation.preparationId,
        title: 's2b2-r-switch'
      });
      markUsed(harness, session.nativeSessionId);
      return { preparation, session };
    },
    processId(sessionId: string) {
      const session = store.getSession(sessionId);
      if (session === undefined) throw new Error(`missing Session ${sessionId}`);
      const process = store
        .listProcessesForContext(runtimeId, SCOPE_ID, session.snapshotHash)
        .find((item) => item.state === 'ready');
      if (process === undefined) throw new Error('no running process');
      return process.processId;
    }
  };
  return harness;
}

function markUsed(harness: Harness, sessionId: string): void {
  const native = harness.sessions.get(sessionId);
  if (native === undefined) throw new Error(`missing fake session ${sessionId}`);
  harness.sessions.set(sessionId, {
    ...native,
    outcome: 'succeeded',
    time: { created: 1, updated: 200, busy: 100, idle: 200 }
  });
}

function reference(harness: Harness, sessionId: string) {
  return { runtimeId: harness.runtimeId, sessionId };
}

async function begin(
  harness: Harness,
  sessionId: string,
  operationId = randomUUID()
): Promise<SessionSwitchFence> {
  return harness.facade.beginSessionSwitch({
    operationId,
    reference: reference(harness, sessionId),
    expectedScopeId: SCOPE_ID
  });
}

function deferred<T>(): { readonly promise: Promise<T>; resolve(value: T): void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitFor<T>(
  read: () => T | undefined,
  timeoutMs = 1_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error('condition not met before timeout');
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

async function switchExecutionHarness(options: {
  readonly readGate?: boolean;
  readonly rebindGate?: boolean;
  readonly sessionSwitchTimeoutMs?: number;
} = {}) {
  const harness = await openHarness({
    ...(options.sessionSwitchTimeoutMs === undefined
      ? {}
      : { sessionSwitchTimeoutMs: options.sessionSwitchTimeoutMs })
  });
  const { preparation, session } = await harness.prepareUsed();
  const sessionId = session.nativeSessionId;
  const preparationA = harness.store.getPreparation(preparation.preparationId);
  if (preparationA === undefined) throw new Error('missing preparation A');
  const preparationB: RuntimePreparation = {
    preparationId: randomUUID(),
    authSource: 'workbench_credential',
    runtimeId: harness.runtimeId,
    scopeId: SCOPE_ID,
    snapshotHash: `snapshot-b-${randomUUID()}`,
    model: MODEL,
    agentId: preparation.agentId,
    workspaceDirectory: harness.root,
    status: 'ready'
  };
  // The fake preparation reuses the real managed process so the post-rebind
  // fence can still resolve an owned live context. Production creates its own
  // preparation row/process through nativeSessions.prepare.
  harness.store.addPreparation({
    preparationId: preparationB.preparationId,
    authSource: 'workbench_credential',
    runtimeId: harness.runtimeId,
    scopeId: SCOPE_ID,
    snapshotHash: preparationB.snapshotHash,
    processId: preparationA.processId,
    agentId: preparationB.agentId,
    model: preparationB.model,
    workspaceDirectory: harness.root,
    configPath: preparationA.configPath,
    createdAt: new Date().toISOString()
  });
  const executionNative: RuntimeNativeSessionService = {
    async prepare() {
      return preparationB;
    },
    async createSession() {
      throw new Error('unused createSession');
    },
    async getSession() {
      throw new Error('unused getSession');
    },
    async reconcileSession() {
      throw new Error('unused reconcileSession');
    },
    async moveSession() {
      throw new Error('unused moveSession');
    },
    async getPermissions() {
      throw new Error('unused getPermissions');
    },
    async updatePermissions() {
      throw new Error('unused updatePermissions');
    },
    async getPreparationResources() {
      throw new Error('unused getPreparationResources');
    },
    async dispose() {
      return;
    }
  };
  const readStarted = deferred<void>();
  const readRelease = deferred<void>();
  const rebindStarted = deferred<void>();
  const rebindRelease = deferred<void>();
  const portState = { readCalls: 0, rebindCalls: 0, promptCalls: 0 };

  const port: NativeExecutionPort = {
    nativeSessionId: sessionId,
    runtimeId: harness.runtimeId,
    scopeId: SCOPE_ID,
    async readSession() {
      portState.readCalls += 1;
      if (options.readGate === true && portState.readCalls === 1) {
        readStarted.resolve();
        await readRelease.promise;
      }
      return harness.sessions.get(sessionId) as unknown as NativeSessionInfo;
    },
    async listMessages() {
      return [];
    },
    async listMessagesPage() {
      return { messages: [], cursor: { previous: null, next: null } };
    },
    async getMessage(messageId: string) {
      return { id: messageId, type: 'user' } satisfies NativeSessionMessage;
    },
    async prompt(input) {
      portState.promptCalls += 1;
      return { id: input.messageId, sessionID: sessionId };
    },
    async listInbox() {
      return [];
    },
    async listPermissionRequests() {
      return [];
    },
    async replyPermission() {
      return;
    },
    async *subscribe() {
      return;
    },
    async interrupt() {
      return { interrupted: true };
    },
    async rebind(input) {
      portState.rebindCalls += 1;
      if (options.rebindGate === true && portState.rebindCalls === 1) {
        rebindStarted.resolve();
        await rebindRelease.promise;
      }
      const native = harness.sessions.get(sessionId)!;
      const alias = providerAliasFor(input.snapshotHash);
      harness.sessions.set(sessionId, {
        ...native,
        agent: input.agentId,
        model: {
          providerID: alias,
          id: input.model.modelId,
          ...(input.model.variant === undefined ? {} : { variant: input.model.variant })
        },
        metadata: {
          owner: 'workbench',
          scopeId: SCOPE_ID,
          snapshotHash: input.snapshotHash,
          preparationId: input.preparationId
        },
        location: { directory: input.directory }
      });
    }
  };

  const executionOptions = {
    store: harness.store,
    nativeSessions: executionNative,
    ports: {
      openExecutionPort: async () => port,
      openRecoveryPort: async () => port
    },
    authorizer: new LocalOwnerRuntimeAuthorizer(),
    streamReadyTimeoutMs: 50,
    idFactory: () => randomUUID()
  } as const;
  const execution = new RuntimeExecutionService(executionOptions);
  // A second facade shares the same SQLite store/claims but has separate
  // in-memory dispatch state, matching a cross-service interrupt.
  const secondExecution = new RuntimeExecutionService({
    ...executionOptions,
    idFactory: () => randomUUID()
  });

  const start = (operationId = randomUUID()): Promise<ExecutionStartReceipt> =>
    execution.start({
      operationId,
      runtimeId: harness.runtimeId,
      workspaceDirectory: harness.root,
      input: { text: 'continue' },
      settings: {
        ...settings(),
        roleRevision: 2,
        instructions: ['different instructions']
      },
      nativeSessionRef: {
        runtimeId: harness.runtimeId,
        sessionId
      }
    } satisfies RuntimeExecutionRequest);

  return {
    harness,
    session,
    execution,
    secondExecution,
    portState,
    start,
    readStarted,
    readRelease,
    rebindStarted,
    rebindRelease
  };
}

function executionRequest(harness: Harness, sessionId: string, operationId = randomUUID()) {
  return {
    operationId,
    requestHash: `hash-${operationId}`,
    executionId: randomUUID(),
    runtimeId: harness.runtimeId,
    scopeId: SCOPE_ID,
    nativeSessionId: sessionId,
    requestedModel: MODEL,
    maxActivePerRuntime: 4,
    now: new Date().toISOString()
  };
}

describe('S2-B2-R Runtime single-session switch fence', () => {
  it('claims only a quiet used Session, reads current native state twice, and releases only its exact claim', async () => {
    const harness = await openHarness();
    const { session } = await harness.prepareUsed();
    const beforeRequests = harness.state.requests.length;
    const beforeSpawns = harness.spawner.count;
    const beforeSecrets = harness.secretReads.count;
    const beforeSessionReads = harness.state.sessionReads;
    const beforeActiveReads = harness.state.activeReads;
    const beforeJobReads = harness.state.jobReads;
    const operationId = randomUUID();

    const fence = await begin(harness, session.nativeSessionId, operationId);

    expect(fence).toMatchObject({
      operationId,
      runtimeId: harness.runtimeId,
      scopeId: SCOPE_ID,
      nativeSessionId: session.nativeSessionId,
      native: { busyAt: 100, idleAt: 200, outcome: 'succeeded' }
    });
    expect(fence.fenceId).not.toBe(operationId);
    expect(fence.fenceId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );
    expect(harness.store.getSessionClaim(session.nativeSessionId)).toEqual({
      claimId: fence.fenceId,
      kind: 'switch'
    });
    expect(harness.spawner.count).toBe(beforeSpawns);
    expect(harness.secretReads.count).toBe(beforeSecrets);
    expect(harness.state.sessionReads).toBe(beforeSessionReads + 2);
    expect(harness.state.activeReads).toBe(beforeActiveReads + 2);
    expect(harness.state.jobReads).toBe(beforeJobReads + 2);

    const fenceRequests = harness.state.requests.slice(beforeRequests);
    expect(fenceRequests.every((request) => request.startsWith('GET '))).toBe(true);
    expect(
      fenceRequests.some(
        (request) =>
          request.startsWith('GET /api/experimental/job') &&
          request.includes(`sessionID=${session.nativeSessionId}`) &&
          request.includes('descendants=true')
      )
    ).toBe(true);
    expect(fenceRequests.some((request) => request.includes('/wait'))).toBe(false);
    expect(fenceRequests.some((request) => request.includes('/background'))).toBe(false);
    expect(fenceRequests.some((request) => request.includes('/compact'))).toBe(false);
    expect(fenceRequests.some((request) => request.includes('/prompt'))).toBe(false);
    expect(fenceRequests.some((request) => request.includes('/shell'))).toBe(false);

    // The shared Session claim namespace blocks start, move and permission.
    expect(
      harness.store.tryClaimExecution(executionRequest(harness, session.nativeSessionId)).status
    ).toBe('session_busy');
    expect(
      harness.store.tryClaimSession(session.nativeSessionId, 'move-1', 'move', NOW)
    ).toBe(false);
    expect(
      harness.store.tryBeginPermissionOperation({
        operationId: randomUUID(),
        requestHash: 'permission-hash',
        nativeSessionId: session.nativeSessionId,
        runtimeId: harness.runtimeId,
        expectedRevision: 'revision-1',
        now: NOW
      }).status
    ).toBe('session_busy');

    // A different fence generation cannot release the held claim.
    const wrong = randomUUID();
    expect(
      await harness.facade.releaseSessionSwitch({
        operationId,
        fenceId: wrong,
        reference: reference(harness, session.nativeSessionId)
      })
    ).toEqual({ fenceId: wrong, released: false });
    expect(harness.store.getSessionClaim(session.nativeSessionId)).toEqual({
      claimId: fence.fenceId,
      kind: 'switch'
    });

    expect(
      await harness.facade.releaseSessionSwitch({
        operationId,
        fenceId: fence.fenceId,
        reference: reference(harness, session.nativeSessionId)
      })
    ).toEqual({ fenceId: fence.fenceId, released: true });
    expect(harness.store.getSessionClaim(session.nativeSessionId)).toBeUndefined();

    await harness.manager.dispose();
    harness.db.close();
  });

  it('does not block a second Session while the first fence is held', async () => {
    const harness = await openHarness();
    const first = await harness.prepareUsed();
    const second = await harness.facade.createSession({
      preparationId: first.preparation.preparationId,
      title: 's2b2-r-switch-second'
    });
    markUsed(harness, second.nativeSessionId);
    const firstOperation = randomUUID();
    const secondOperation = randomUUID();

    const firstFence = await begin(harness, first.session.nativeSessionId, firstOperation);
    const secondFence = await begin(harness, second.nativeSessionId, secondOperation);

    expect(harness.store.getSessionClaim(first.session.nativeSessionId)).toEqual({
      claimId: firstFence.fenceId,
      kind: 'switch'
    });
    expect(harness.store.getSessionClaim(second.nativeSessionId)).toEqual({
      claimId: secondFence.fenceId,
      kind: 'switch'
    });

    await harness.facade.releaseSessionSwitch({
      operationId: firstOperation,
      fenceId: firstFence.fenceId,
      reference: reference(harness, first.session.nativeSessionId)
    });
    await harness.facade.releaseSessionSwitch({
      operationId: secondOperation,
      fenceId: secondFence.fenceId,
      reference: reference(harness, second.nativeSessionId)
    });
    await harness.manager.dispose();
    harness.db.close();
  });

  it('does not let a late success claim or release a newer same-operation generation', async () => {
    const harness = await openHarness();
    const { session } = await harness.prepareUsed();
    const sessionId = session.nativeSessionId;
    const gate = deferred<void>();
    harness.state.sessionReads = 0;
    harness.state.onSessionRead = (count) => (count === 1 ? gate.promise : undefined);
    const operationId = randomUUID();

    const first = harness.facade.beginSessionSwitch({
      operationId,
      reference: reference(harness, sessionId),
      expectedScopeId: SCOPE_ID
    });
    const firstSettled = first.then(
      () => undefined,
      (error: unknown) => error
    );
    const firstClaim = await waitFor(() => harness.store.getSessionClaim(sessionId));
    expect(firstClaim.kind).toBe('switch');
    expect(harness.store.releaseSessionSwitchClaim(sessionId, firstClaim.claimId)).toBe(true);

    const second = await begin(harness, sessionId, operationId);
    expect(second.fenceId).not.toBe(firstClaim.claimId);
    harness.state.onSessionRead = undefined;
    gate.resolve();
    const late = await firstSettled;
    expect(late).toMatchObject({ reasonCode: 'session_switch_claim_lost' });
    expect(harness.store.getSessionClaim(sessionId)).toEqual({
      claimId: second.fenceId,
      kind: 'switch'
    });

    await harness.facade.releaseSessionSwitch({
      operationId,
      fenceId: second.fenceId,
      reference: reference(harness, sessionId)
    });
    await harness.manager.dispose();
    harness.db.close();
  });

  it('does not let a late failure release a newer same-operation generation', async () => {
    const harness = await openHarness();
    const { session } = await harness.prepareUsed();
    const sessionId = session.nativeSessionId;
    let rejectRead: (error: unknown) => void = () => undefined;
    const delayedFailure = new Promise<void>((_resolve, reject) => {
      rejectRead = reject;
    });
    harness.state.sessionReads = 0;
    harness.state.onSessionRead = (count) => (count === 1 ? delayedFailure : undefined);
    const operationId = randomUUID();

    const first = harness.facade.beginSessionSwitch({
      operationId,
      reference: reference(harness, sessionId),
      expectedScopeId: SCOPE_ID
    });
    const firstSettled = first.then(
      () => undefined,
      (error: unknown) => error
    );
    const firstClaim = await waitFor(() => harness.store.getSessionClaim(sessionId));
    expect(firstClaim.kind).toBe('switch');
    expect(harness.store.releaseSessionSwitchClaim(sessionId, firstClaim.claimId)).toBe(true);

    const second = await begin(harness, sessionId, operationId);
    harness.state.onSessionRead = undefined;
    rejectRead(new Error('late native read failed'));
    const late = await firstSettled;
    expect(late).toMatchObject({ reasonCode: 'session_switch_unknown' });
    expect(harness.store.getSessionClaim(sessionId)).toEqual({
      claimId: second.fenceId,
      kind: 'switch'
    });

    await harness.facade.releaseSessionSwitch({
      operationId,
      fenceId: second.fenceId,
      reference: reference(harness, sessionId)
    });
    await harness.manager.dispose();
    harness.db.close();
  });

  it('refuses active execution, any existing claim and a pending move before native reads', async () => {
    const harness = await openHarness();
    const { session } = await harness.prepareUsed();

    const active = harness.store.tryClaimExecution(
      executionRequest(harness, session.nativeSessionId)
    );
    expect(active.status).toBe('accepted');
    await expect(begin(harness, session.nativeSessionId)).rejects.toMatchObject({
      reasonCode: 'session_switch_active_execution'
    });
    expect(harness.store.getSessionClaim(session.nativeSessionId)?.kind).toBe('execution');
    const execution = harness.store.getActiveExecutionBySession(session.nativeSessionId)!;
    harness.store.finishExecution(execution.executionId, 'succeeded', 'test', NOW);

    expect(
      harness.store.tryClaimSession(session.nativeSessionId, 'move-existing', 'move', NOW)
    ).toBe(true);
    await expect(begin(harness, session.nativeSessionId)).rejects.toMatchObject({
      reasonCode: 'session_switch_claim_busy'
    });
    expect(harness.store.getSessionClaim(session.nativeSessionId)).toEqual({
      claimId: 'move-existing',
      kind: 'move'
    });
    harness.store.releaseSessionClaim(session.nativeSessionId, 'move-existing');

    harness.store.setPendingMove({
      nativeSessionId: session.nativeSessionId,
      runtimeId: harness.runtimeId,
      scopeId: SCOPE_ID,
      fromDirectory: harness.root,
      targetDirectory: workspace(harness.root, 'move-target'),
      reservationId: randomUUID(),
      state: 'pending',
      requestedAt: NOW,
      updatedAt: NOW
    });
    await expect(begin(harness, session.nativeSessionId)).rejects.toMatchObject({
      reasonCode: 'session_switch_pending_move'
    });
    expect(harness.store.getSessionClaim(session.nativeSessionId)).toBeUndefined();

    await harness.manager.dispose();
    harness.db.close();
  });

  it('refuses an unresolved execution even when no active claim remains', async () => {
    const harness = await openHarness();
    const { session } = await harness.prepareUsed();
    expect(
      harness.store.tryClaimExecution(executionRequest(harness, session.nativeSessionId)).status
    ).toBe('accepted');
    const execution = harness.store.getActiveExecutionBySession(session.nativeSessionId)!;
    harness.store.updateExecutionState(execution.executionId, 'unknown', 'legacy', NOW);
    harness.store.releaseSessionClaim(session.nativeSessionId, execution.executionId);
    harness.db
      .prepare('UPDATE runtime_executions SET claim_active = 0 WHERE execution_id = ?')
      .run(execution.executionId);

    await expect(begin(harness, session.nativeSessionId)).rejects.toMatchObject({
      reasonCode: 'session_switch_unresolved_execution'
    });
    expect(harness.store.getSessionClaim(session.nativeSessionId)).toBeUndefined();
    harness.store.finishExecution(execution.executionId, 'succeeded', 'cleanup', NOW);

    await harness.manager.dispose();
    harness.db.close();
  });

  it('requires the exact registered and live OpenCode 2.2.7 version and rejects an install change during the read', async () => {
    const harness = await openHarness();
    const { session } = await harness.prepareUsed();
    const sessionId = session.nativeSessionId;

    harness.store.updateInstallationVersion(harness.runtimeId, 'v2.2.8');
    await expect(begin(harness, sessionId)).rejects.toMatchObject({
      reasonCode: 'session_switch_version_unsupported'
    });
    expect(harness.store.getSessionClaim(sessionId)).toBeUndefined();
    harness.store.updateInstallationVersion(harness.runtimeId, 'v2.2.7');

    harness.state.infoVersion = '2.2.8';
    await expect(begin(harness, sessionId)).rejects.toMatchObject({
      reasonCode: 'session_switch_version_unsupported'
    });
    expect(harness.store.getSessionClaim(sessionId)).toBeUndefined();
    harness.state.infoVersion = undefined;

    harness.state.infoReads = 0;
    harness.state.onInfoRead = (count) => {
      if (count === 2) {
        harness.store.updateInstallationVersion(harness.runtimeId, 'v2.2.8');
      }
    };
    await expect(begin(harness, sessionId)).rejects.toMatchObject({
      reasonCode: 'session_switch_installation_changed'
    });
    expect(harness.store.getSessionClaim(sessionId)).toBeUndefined();
    harness.state.onInfoRead = undefined;
    harness.store.updateInstallationVersion(harness.runtimeId, 'v2.2.7');

    await harness.manager.dispose();
    harness.db.close();
  });

  it('refuses native busy, active foreground, background jobs, inbox, approval, compaction/shell/retry, revert and form facts', async () => {
    const harness = await openHarness();
    const { session } = await harness.prepareUsed();
    const sessionId = session.nativeSessionId;
    const native = harness.sessions.get(sessionId)!;
    const nativeTime = native.time as Record<string, number>;

    const cases: Array<{
      readonly name: string;
      readonly apply: () => void;
      readonly reasonCode: string;
      readonly reset: () => void;
    }> = [
      {
        name: 'busy watermark',
        apply: () => {
          nativeTime.busy = 300;
        },
        reset: () => {
          nativeTime.busy = 100;
        },
        reasonCode: 'session_switch_native_busy'
      },
      {
        name: 'equal watermark',
        apply: () => {
          nativeTime.idle = 100;
        },
        reset: () => {
          nativeTime.idle = 200;
        },
        reasonCode: 'session_switch_native_busy'
      },
      {
        name: 'missing idle watermark',
        apply: () => {
          delete nativeTime.busy;
          delete nativeTime.idle;
        },
        reset: () => {
          nativeTime.busy = 100;
          nativeTime.idle = 200;
        },
        reasonCode: 'session_switch_idle_unverified'
      },
      {
        name: 'foreground active',
        apply: () => {
          harness.state.active.add(sessionId);
        },
        reset: () => {
          harness.state.active.delete(sessionId);
        },
        reasonCode: 'session_switch_foreground_active'
      },
      {
        name: 'background shell',
        apply: () => {
          harness.state.jobs.push({
            id: 'job-shell',
            sessionID: sessionId,
            kind: 'shell',
            status: 'running',
            shellID: 'sh_child',
            command: 'sleep 1',
            time: { started: 1 }
          });
        },
        reset: () => {
          harness.state.jobs.splice(0);
        },
        reasonCode: 'session_switch_background_jobs'
      },
      {
        name: 'background child subagent',
        apply: () => {
          harness.state.descendantSessionIds.add('ses_child');
          harness.state.jobs.push({
            id: 'job-subagent',
            sessionID: 'ses_child',
            kind: 'subagent',
            status: 'completed',
            childSessionID: 'ses_grandchild',
            agent: 'build',
            description: 'child work',
            time: { started: 1, completed: 2 }
          });
        },
        reset: () => {
          harness.state.jobs.splice(0);
          harness.state.descendantSessionIds.clear();
        },
        reasonCode: 'session_switch_background_jobs'
      },
      {
        name: 'background inventory unavailable',
        apply: () => {
          harness.state.jobsUnavailable = true;
        },
        reset: () => {
          harness.state.jobsUnavailable = false;
        },
        reasonCode: 'session_switch_background_unavailable'
      },
      {
        name: 'undelivered inbox',
        apply: () => {
          harness.state.inbox.push({ id: 'inbox-1', sessionID: sessionId, type: 'user' });
        },
        reset: () => {
          harness.state.inbox.splice(0);
        },
        reasonCode: 'session_switch_inbox_pending'
      },
      {
        name: 'pending approval',
        apply: () => {
          harness.state.permissions.push({
            id: 'permission-1',
            sessionID: sessionId,
            action: 'edit',
            resources: ['file:///tmp/x']
          });
        },
        reset: () => {
          harness.state.permissions.splice(0);
        },
        reasonCode: 'session_switch_approval_pending'
      },
      {
        name: 'running compaction',
        apply: () => {
          harness.state.messages.push({
            id: 'compaction-1',
            sessionID: sessionId,
            type: 'compaction',
            status: 'running'
          });
        },
        reset: () => {
          harness.state.messages.splice(0);
        },
        reasonCode: 'session_switch_compaction_running'
      },
      {
        name: 'running shell message',
        apply: () => {
          harness.state.messages.push({
            id: 'shell-1',
            sessionID: sessionId,
            type: 'shell',
            status: 'running'
          });
        },
        reset: () => {
          harness.state.messages.splice(0);
        },
        reasonCode: 'session_switch_shell_running'
      },
      {
        name: 'scheduled retry',
        apply: () => {
          harness.state.messages.push({
            id: 'assistant-1',
            sessionID: sessionId,
            type: 'assistant',
            retry: {
              attempt: 1,
              at: 1_000,
              error: { type: 'provider', message: 'rate limited', status: 429 }
            }
          });
        },
        reset: () => {
          harness.state.messages.splice(0);
        },
        reasonCode: 'session_switch_retry_pending'
      },
      {
        name: 'staged revert',
        apply: () => {
          native.revert = { messageID: 'msg_revert' };
        },
        reset: () => {
          delete native.revert;
        },
        reasonCode: 'session_switch_revert_pending'
      },
      {
        name: 'pending form',
        apply: () => {
          harness.state.forms.push({
            id: 'frm_1',
            sessionID: sessionId,
            title: 'Need input',
            fields: [{ key: 'name', type: 'string' }]
          });
        },
        reset: () => {
          harness.state.forms.splice(0);
        },
        reasonCode: 'session_switch_form_pending'
      }
    ];

    for (const item of cases) {
      item.apply();
      await expect(begin(harness, sessionId), item.name).rejects.toMatchObject({
        reasonCode: item.reasonCode
      });
      expect(harness.store.getSessionClaim(sessionId), item.name).toBeUndefined();
      item.reset();
    }

    await harness.manager.dispose();
    harness.db.close();
  });

  it('refuses when the Session changes between the first and final read', async () => {
    const harness = await openHarness();
    const { session } = await harness.prepareUsed();
    const sessionId = session.nativeSessionId;
    const native = harness.sessions.get(sessionId)!;

    harness.state.onActiveRead = (count) => {
      if (count === 2) harness.state.active.add(sessionId);
    };
    await expect(begin(harness, sessionId)).rejects.toMatchObject({
      reasonCode: 'session_switch_foreground_active'
    });
    expect(harness.store.getSessionClaim(sessionId)).toBeUndefined();
    harness.state.active.delete(sessionId);
    harness.state.onActiveRead = undefined;

    harness.state.onJobRead = (count) => {
      if (count === 2) {
        harness.state.jobs.push({
          id: 'late-job',
          sessionID: sessionId,
          kind: 'shell',
          status: 'running',
          shellID: 'sh_late',
          command: 'sleep 2',
          time: { started: 2 }
        });
      }
    };
    await expect(begin(harness, sessionId)).rejects.toMatchObject({
      reasonCode: 'session_switch_background_jobs'
    });
    expect(harness.store.getSessionClaim(sessionId)).toBeUndefined();
    harness.state.jobs.splice(0);
    harness.state.onJobRead = undefined;

    harness.state.sessionReads = 0;
    harness.state.onSessionRead = (count) => {
      if (count === 2) {
        const time = native.time as Record<string, number>;
        time.idle = 300;
        time.updated = 300;
      }
    };
    await expect(begin(harness, sessionId)).rejects.toMatchObject({
      reasonCode: 'session_switch_changed'
    });
    expect(harness.store.getSessionClaim(sessionId)).toBeUndefined();
    const time = native.time as Record<string, number>;
    time.idle = 200;
    time.updated = 200;
    harness.state.onSessionRead = undefined;

    await harness.manager.dispose();
    harness.db.close();
  });

  it('refuses without a live managed process and leaves no switch claim', async () => {
    const harness = await openHarness();
    const { session } = await harness.prepareUsed();
    await harness.manager.closeProcess(harness.processId(session.nativeSessionId));

    await expect(begin(harness, session.nativeSessionId)).rejects.toMatchObject({
      reasonCode: 'session_switch_no_live_process'
    });
    expect(harness.store.getSessionClaim(session.nativeSessionId)).toBeUndefined();

    await harness.manager.dispose();
    harness.db.close();
  });

  it('times out a delayed native read without leaving a switch claim', async () => {
    const harness = await openHarness({ sessionSwitchTimeoutMs: 5 });
    const { session } = await harness.prepareUsed();
    const gate = deferred<void>();
    harness.state.sessionReads = 0;
    harness.state.onSessionRead = (count) => (count === 1 ? gate.promise : undefined);

    await expect(begin(harness, session.nativeSessionId)).rejects.toMatchObject({
      reasonCode: 'session_switch_timeout'
    });
    expect(harness.store.getSessionClaim(session.nativeSessionId)).toBeUndefined();

    harness.state.onSessionRead = undefined;
    gate.resolve();
    const fence = await begin(harness, session.nativeSessionId);
    await harness.facade.releaseSessionSwitch({
      operationId: fence.operationId,
      fenceId: fence.fenceId,
      reference: reference(harness, session.nativeSessionId)
    });

    await harness.manager.dispose();
    harness.db.close();
  });

  it('refuses when the process closes during the final version read after a valid response', async () => {
    const harness = await openHarness();
    const { session } = await harness.prepareUsed();
    const processId = harness.processId(session.nativeSessionId);
    harness.state.infoReads = 0;
    harness.state.onInfoRead = async (count) => {
      if (count === 2) await harness.manager.closeProcess(processId);
    };

    await expect(begin(harness, session.nativeSessionId)).rejects.toMatchObject({
      reasonCode: 'session_switch_no_live_process'
    });
    expect(harness.store.getSessionClaim(session.nativeSessionId)).toBeUndefined();

    harness.state.onInfoRead = undefined;
    await harness.manager.dispose();
    harness.db.close();
  });

  it('refuses when the managed process closes during the native read', async () => {
    const harness = await openHarness();
    const { session } = await harness.prepareUsed();
    const processId = harness.processId(session.nativeSessionId);
    harness.state.sessionReads = 0;
    harness.state.onSessionRead = async (count) => {
      if (count === 1) await harness.manager.closeProcess(processId);
    };

    await expect(begin(harness, session.nativeSessionId)).rejects.toMatchObject({
      reasonCode: 'session_switch_no_live_process'
    });
    expect(harness.store.getSessionClaim(session.nativeSessionId)).toBeUndefined();

    harness.state.onSessionRead = undefined;
    await harness.manager.dispose();
    harness.db.close();
  });

  it('keeps the execution claim and blocks a delayed pre-read rebind after stop', async () => {
    const setup = await switchExecutionHarness({ readGate: true });
    const operationId = randomUUID();
    const starting = setup.start(operationId);
    const startingSettled = starting.then(
      (receipt) => receipt,
      (error: unknown) => error
    );
    await setup.readStarted.promise;
    const execution = setup.harness.store.getExecutionByOperation(operationId)!;
    const stop = await setup.secondExecution.interrupt(execution.executionId, randomUUID());
    expect(stop).toMatchObject({ status: 'accepted', reasonCode: 'interrupt_pending_dispatch' });

    await expect(begin(setup.harness, setup.session.nativeSessionId)).rejects.toMatchObject({
      reasonCode: 'session_switch_active_execution'
    });
    expect(setup.portState.rebindCalls).toBe(0);

    setup.readRelease.resolve();
    const receipt = await startingSettled;
    expect(receipt).toMatchObject({
      status: 'rejected',
      reasonCode: 'interrupted_before_dispatch'
    });
    expect(setup.portState.rebindCalls).toBe(0);
    expect(setup.portState.promptCalls).toBe(0);
    expect(setup.harness.store.getSessionClaim(setup.session.nativeSessionId)).toBeUndefined();

    const fence = await begin(setup.harness, setup.session.nativeSessionId);
    await setup.harness.facade.releaseSessionSwitch({
      operationId: fence.operationId,
      fenceId: fence.fenceId,
      reference: reference(setup.harness, setup.session.nativeSessionId)
    });
    await setup.execution.dispose();
    await setup.harness.manager.dispose();
    setup.harness.db.close();
  });

  it('keeps the claim through a dispatched rebind and stops before prompt', async () => {
    const setup = await switchExecutionHarness({ rebindGate: true });
    const operationId = randomUUID();
    const starting = setup.start(operationId);
    const startingSettled = starting.then(
      (receipt) => receipt,
      (error: unknown) => error
    );
    await setup.rebindStarted.promise;
    const execution = setup.harness.store.getExecutionByOperation(operationId)!;
    const stop = await setup.secondExecution.interrupt(execution.executionId, randomUUID());
    expect(stop).toMatchObject({ status: 'accepted', reasonCode: 'interrupt_pending_dispatch' });

    await expect(begin(setup.harness, setup.session.nativeSessionId)).rejects.toMatchObject({
      reasonCode: 'session_switch_active_execution'
    });
    expect(setup.portState.rebindCalls).toBe(1);

    setup.rebindRelease.resolve();
    const receipt = await startingSettled;
    expect(receipt).toMatchObject({
      status: 'rejected',
      reasonCode: 'interrupted_before_dispatch'
    });
    expect(setup.portState.promptCalls).toBe(0);
    expect(setup.harness.store.getSessionClaim(setup.session.nativeSessionId)).toBeUndefined();

    const fence = await begin(setup.harness, setup.session.nativeSessionId);
    await setup.harness.facade.releaseSessionSwitch({
      operationId: fence.operationId,
      fenceId: fence.fenceId,
      reference: reference(setup.harness, setup.session.nativeSessionId)
    });
    await setup.execution.dispose();
    await setup.harness.manager.dispose();
    setup.harness.db.close();
  });

  it('treats a bound pre-dispatch stop intent as read-only during another facade reconcile', async () => {
    const setup = await switchExecutionHarness({ rebindGate: true });
    const originalFinish = setup.harness.store.finishExecution.bind(setup.harness.store);
    let finishCalls = 0;
    setup.harness.store.finishExecution = ((
      executionId: string,
      state: 'succeeded' | 'failed' | 'interrupted',
      reasonCode: string,
      now: string
    ) => {
      finishCalls += 1;
      return originalFinish(executionId, state, reasonCode, now);
    }) as typeof setup.harness.store.finishExecution;
    const operationId = randomUUID();
    const starting = setup.start(operationId);
    const startingSettled = starting.then(
      (receipt) => receipt,
      (error: unknown) => error
    );
    await setup.rebindStarted.promise;
    const execution = setup.harness.store.getExecutionByOperation(operationId)!;
    const stop = await setup.secondExecution.interrupt(execution.executionId, randomUUID());
    expect(stop).toMatchObject({ status: 'accepted', reasonCode: 'interrupt_pending_dispatch' });

    const readsBefore = setup.portState.readCalls;
    const rebindsBefore = setup.portState.rebindCalls;
    const promptsBefore = setup.portState.promptCalls;
    const snapshot = await setup.secondExecution.reconcile(execution.executionId);
    expect(snapshot.state).toBe('preparing');
    expect(finishCalls).toBe(0);
    expect(setup.portState.readCalls).toBe(readsBefore);
    expect(setup.portState.rebindCalls).toBe(rebindsBefore);
    expect(setup.portState.promptCalls).toBe(promptsBefore);
    expect(setup.harness.store.getActiveExecutionBySession(setup.session.nativeSessionId)).toMatchObject({
      executionId: execution.executionId
    });
    expect(setup.harness.store.getSessionClaim(setup.session.nativeSessionId)).toEqual({
      claimId: execution.executionId,
      kind: 'execution'
    });
    await expect(begin(setup.harness, setup.session.nativeSessionId)).rejects.toMatchObject({
      reasonCode: 'session_switch_active_execution'
    });

    setup.rebindRelease.resolve();
    const receipt = await startingSettled;
    expect(receipt).toMatchObject({
      status: 'rejected',
      reasonCode: 'interrupted_before_dispatch'
    });
    expect(finishCalls).toBe(1);
    expect(setup.portState.promptCalls).toBe(0);
    expect(setup.harness.store.getSessionClaim(setup.session.nativeSessionId)).toBeUndefined();

    const fence = await begin(setup.harness, setup.session.nativeSessionId);
    await setup.harness.facade.releaseSessionSwitch({
      operationId: fence.operationId,
      fenceId: fence.fenceId,
      reference: reference(setup.harness, setup.session.nativeSessionId)
    });
    await setup.execution.dispose();
    await setup.harness.manager.dispose();
    setup.harness.db.close();
  });

  it('keeps a persisted claim visible to a second SQLite connection and releases only by exact id', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const file = path.join(root, 'runtime.db');
    const first = await openHarness({ root, file });
    const { session } = await first.prepareUsed();
    const operationId = randomUUID();
    const fence = await begin(first, session.nativeSessionId, operationId);

    const secondDb = new Database(file);
    const secondStore = new RuntimeStore(secondDb as unknown as RuntimeDatabase);
    const secondFacade = new RuntimeNativeService({
      store: secondStore,
      processManager: first.manager,
      runtimeId: first.runtimeId,
      dataRoot: root,
      secretReader: {
        async read(_context, credentialId) {
          return { credentialId, version: 7, value: SECRET };
        }
      },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      fetchImpl: first.fetchImpl,
      sessionSwitchTimeoutMs: 1_000
    });

    await expect(
      secondFacade.beginSessionSwitch({
        operationId: randomUUID(),
        reference: reference(first, session.nativeSessionId),
        expectedScopeId: SCOPE_ID
      })
    ).rejects.toMatchObject({ reasonCode: 'session_switch_claim_busy' });

    // The same persisted claim id can be released by an attributable caller.
    expect(
      await secondFacade.releaseSessionSwitch({
        operationId,
        fenceId: fence.fenceId,
        reference: reference(first, session.nativeSessionId)
      })
    ).toEqual({ fenceId: fence.fenceId, released: true });

    const next = randomUUID();
    const nextFence = await secondFacade.beginSessionSwitch({
      operationId: next,
      reference: reference(first, session.nativeSessionId),
      expectedScopeId: SCOPE_ID
    });
    expect(secondStore.getSessionClaim(session.nativeSessionId)).toEqual({
      claimId: nextFence.fenceId,
      kind: 'switch'
    });
    await secondFacade.releaseSessionSwitch({
      operationId: next,
      fenceId: nextFence.fenceId,
      reference: reference(first, session.nativeSessionId)
    });

    secondDb.close();
    await first.manager.dispose();
    first.db.close();
  });

  it('retains a hard-exit switch claim after reopening the database', async () => {
    const root = temporaryDirectory();
    temporaryDirectories.push(root);
    const file = path.join(root, 'runtime.db');
    const harness = await openHarness({ root, file });
    const { session } = await harness.prepareUsed();
    const operationId = randomUUID();
    expect(
      harness.store.tryClaimSessionSwitch({
        nativeSessionId: session.nativeSessionId,
        claimId: operationId,
        runtimeId: harness.runtimeId,
        scopeId: SCOPE_ID,
        now: NOW
      })
    ).toEqual({ status: 'claimed' });

    await harness.manager.dispose();
    harness.db.close();

    const reopenedDb = new Database(file);
    const reopened = new RuntimeStore(reopenedDb as unknown as RuntimeDatabase);
    expect(reopened.getSessionClaim(session.nativeSessionId)).toEqual({
      claimId: operationId,
      kind: 'switch'
    });
    expect(
      reopened.tryClaimSessionSwitch({
        nativeSessionId: session.nativeSessionId,
        claimId: randomUUID(),
        runtimeId: harness.runtimeId,
        scopeId: SCOPE_ID,
        now: NOW
      })
    ).toEqual({ status: 'session_claim', claimId: operationId, kind: 'switch' });
    expect(reopened.releaseSessionSwitchClaim(session.nativeSessionId, operationId)).toBe(true);
    reopenedDb.close();
  });

  it('keeps an exact start replay read-only while blocking a new start on the fenced Session', async () => {
    const harness = await openHarness();
    const { session } = await harness.prepareUsed();
    const operationId = randomUUID();
    const request = executionRequest(harness, session.nativeSessionId, operationId);
    expect(harness.store.tryClaimExecution(request).status).toBe('accepted');
    const execution = harness.store.getActiveExecutionBySession(session.nativeSessionId)!;
    expect(harness.store.finishExecution(execution.executionId, 'succeeded', 'test', NOW)).toBe(
      true
    );

    const switchId = randomUUID();
    const fence = await begin(harness, session.nativeSessionId, switchId);

    // Same operation/request hash returns the persisted operation without
    // taking a new claim or dispatching Native work.
    expect(harness.store.tryClaimExecution(request).status).toBe('operation_exists');
    expect(
      harness.store.tryClaimExecution(executionRequest(harness, session.nativeSessionId)).status
    ).toBe('session_busy');

    await harness.facade.releaseSessionSwitch({
      operationId: switchId,
      fenceId: fence.fenceId,
      reference: reference(harness, session.nativeSessionId)
    });
    await harness.manager.dispose();
    harness.db.close();
  });
});

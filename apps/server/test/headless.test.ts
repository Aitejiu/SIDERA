import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
  type RuntimeDatabase,
  type RuntimeExecutionGateway,
  type RuntimeExecutionRequest,
  type RuntimeResourceReader,
  type RuntimeSecretReader,
  type StopReceipt,
  type Uuid
} from '@workbench/runtime';
import { createScriptedOarAdapter } from '../../../packages/runtime/test/oar-test-helpers.js';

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

  async summarizeUsage(): Promise<never> {
    throw new Error('summarizeUsage not implemented in test double');
  }

  async summarizeKindUsage(): Promise<never> {
    throw new Error('summarizeKindUsage not implemented in test double');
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

interface HeldTurnHandle {
  readonly text: string;
  complete(): void;
}

function createHeldOarHarness(options: { readonly holdPrompts?: boolean } = {}) {
  const heldTurns: HeldTurnHandle[] = [];
  const harness = createScriptedOarAdapter({
    turn: async (turn) => {
      turn.say(`headless:${turn.input}`);
      if (options.holdPrompts === true) {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        heldTurns.push({ text: turn.input, complete: release });
        await new Promise<void>((resolve) => {
          const onAbort = () => resolve();
          turn.signal.addEventListener('abort', onAbort, { once: true });
          void gate.then(() => {
            turn.signal.removeEventListener('abort', onAbort);
            resolve();
          });
        });
      }
    }
  });
  return { harness, heldTurns };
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
    const { harness } = createHeldOarHarness();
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
        oarAdapter: harness.adapter,
        secretReader: {
          async read(_ctx, credentialId) {
            secretReadCount += 1;
            return { credentialId, version: 1, value: 'unused-secret' };
          }
        }
      });
      const installed = await unconfiguredRuntime.installations.register({
        executablePath: '/tmp/synthetic-opencode',
        kind: 'opencode'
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
      expect(harness.openedSessions).toHaveLength(0);
      await unconfiguredRuntime.close();

      // Branch 2: Explicit DenyAllRuntimeAuthorizer rejects before SecretReader or OAR session open
      const deniedRuntime = createRuntimeModule({
        database: db as unknown as RuntimeDatabase,
        dataRoot: path.join(root, 'runtime-denied'),
        oarAdapter: harness.adapter,
        secretReader: {
          async read(_ctx, credentialId) {
            secretReadCount += 1;
            return { credentialId, version: 1, value: 'unused-secret' };
          }
        },
        authorizer: new DenyAllRuntimeAuthorizer()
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
      expect(harness.openedSessions).toHaveLength(0);
      await deniedRuntime.close();

      // Branch 3: Authorized runtime reaches SecretReader once and fails closed when the credential is missing
      const missingSecretStore = new MemorySecretStore();
      const authorizedRuntime = createRuntimeModule({
        database: db as unknown as RuntimeDatabase,
        dataRoot: path.join(root, 'runtime-missing-cred'),
        oarAdapter: harness.adapter,
        secretReader: {
          async read(_ctx, credentialId) {
            const value = await missingSecretStore.read({ credentialId });
            return { credentialId, version: 1, value };
          }
        },
        authorizer: new LocalOwnerRuntimeAuthorizer()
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
      expect(harness.openedSessions).toHaveLength(0);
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
    const { harness } = createHeldOarHarness({ holdPrompts: true });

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
      oarAdapter: harness.adapter,
      secretReader,
      resourceReader,
      authorizer: new LocalOwnerRuntimeAuthorizer()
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
      const installation = await runtime.installations.register({
        executablePath: '/tmp/synthetic-opencode',
        kind: 'opencode'
      });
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
      expect(harness.inputs).toHaveLength(1);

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

    expect(harness.openedSessions.length).toBeGreaterThanOrEqual(1);
    expect(harness.openedSessions.every((s) => s.disposed)).toBe(true);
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
    const { harness, heldTurns } = createHeldOarHarness({ holdPrompts: true });

    let catalogRef: ReturnType<typeof createCatalogModule> | undefined;
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: runtimeRoot,
      oarAdapter: harness.adapter,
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
      const installation = await runtime.installations.register({
        executablePath: '/tmp/synthetic-opencode',
        kind: 'opencode'
      });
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

      await waitFor(() => heldTurns.length, (count) => count === 1);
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
      expect(harness.inputs).toHaveLength(1);

      // Release Chat's slot -> retrying headless with the same operationId is now accepted
      heldTurns[0]!.complete();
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
      await waitFor(() => heldTurns.length, (count) => count === 2);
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
      expect(harness.inputs.filter((call) => call.input === secondChatText)).toHaveLength(0);
      expect(harness.inputs).toHaveLength(2);

      // Release headless turn -> Chat automatically acquires capacity and finishes
      heldTurns[1]!.complete();
      await waitFor(
        () => runtime.executions.observe(acceptedAfterRelease.executionId!),
        (snap) => snap.state === 'succeeded'
      );
      await waitFor(() => heldTurns.length, (count) => count === 3);
      await waitFor(
        async () => (await chat.service.read(createdChat.chatId)).currentExecutionState,
        (state) => state === 'running'
      );
      heldTurns[2]!.complete();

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

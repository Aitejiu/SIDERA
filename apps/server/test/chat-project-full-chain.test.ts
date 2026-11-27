import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import type { CatalogService } from '@workbench/catalog';
import {
  chatMigrations,
  createChatModule,
  type ChatDatabase
} from '@workbench/chat';
import {
  LocalOwnerRuntimeAuthorizer,
  createRuntimeModule,
  runtimeMigrations,
  type RuntimeDatabase,
  type RuntimeSecretReader
} from '@workbench/runtime';

import {
  CREDENTIAL_ID,
  FakeSpawner,
  SCOPE_ID,
  SECRET,
  temporaryDirectory
} from '../../../packages/runtime/test/native-fixtures.js';
import { createExecutionNativeServer } from '../../../packages/runtime/test/execution-fixtures.js';

import { openDatabase } from '../src/storage/database.js';

const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const MODEL = { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' };
const temporaryDirectories: string[] = [];

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
  }
});

async function waitFor(check: () => boolean, timeoutMs = 6_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not reached');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('W10 A1 Chat to OpenCode adapter request', () => {
  it('sends only the accepted line snapshot as the real adapter prompt', async () => {
    const root = temporaryDirectory('workbench-a1-chain-');
    temporaryDirectories.push(root);
    const project = path.join(root, 'project');
    mkdirSync(project, { recursive: true });
    writeFileSync(
      path.join(project, 'sample.txt'),
      'ADJACENT_BEFORE\r\nORIGINAL_LINE\r\nADJACENT_AFTER\r\n'
    );

    const runtimeDb = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) runtimeDb.exec(statement);
    }
    const spawner = new FakeSpawner();
    const native = createExecutionNativeServer(root, spawner);
    let next = 0;
    const runtime = createRuntimeModule({
      database: runtimeDb as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      probeVersion: async () => 'v2.2.7',
      secretReader: {
        async read(_context, credentialId) {
          return { credentialId, version: 7, value: SECRET };
        }
      } satisfies RuntimeSecretReader,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      processSpawner: spawner,
      findFreePort: async () => spawner.nextPort(),
      fetchImpl: native.fetchImpl,
      metadataPollIntervalMs: 1,
      moveConfirmIntervalMs: 1,
      idFactory: () => `00000000-0000-4000-b000-${String(++next).padStart(12, '0')}`
    });
    const installation = await runtime.installations.register({
      executablePath: '/tmp/opencode-w10-a1-chain'
    });
    const chatHandle = openDatabase({
      dataDir: path.join(root, 'chat-db'),
      migrations: [{ module: 'chat', migrations: chatMigrations }]
    });
    const catalog = {
      async getRole(reference: { roleId: string }) {
        return {
          roleId: reference.roleId,
          name: 'A1 Adapter',
          description: '',
          instructions: 'Read only the selected snapshot.',
          revision: 1,
          createdAt: '2026-11-22T00:00:00.000Z',
          updatedAt: '2026-11-22T00:00:00.000Z',
          archived: false,
          resources: [],
          missing: [],
          runnable: true
        };
      },
      async resolveExecution(request: { roleRef: { roleId: string; revision: number } }) {
        return {
          role: request.roleRef,
          runtimeId: installation.runtimeId,
          scopeId: SCOPE_ID,
          settings: {
            roleRevision: request.roleRef.revision,
            scopeId: SCOPE_ID,
            model: MODEL,
            instructions: ['Read only the selected snapshot.'],
            skills: [],
            mcp: [],
            credentialIds: [CREDENTIAL_ID]
          },
          configHash: 'a1-chain',
          fieldSources: {},
          runnable: true,
          missing: []
        };
      }
    } as unknown as CatalogService;
    const chat = createChatModule({
      database: chatHandle.db as unknown as ChatDatabase,
      catalog,
      runtime: runtime.executions,
      defaultWorkspaceDirectory: project,
      projectRoots: [project],
      pollIntervalMs: 20
    }).service;
    try {
      const summary = await chat.create({ roleId: ROLE_ID, directory: project });
      const receipt = await chat.submit(summary.chatId, {
        inputId: '27272727-2727-4727-8727-272727272727',
        kind: 'message',
        text: 'explain this line',
        projectRefs: [{ relativePath: 'sample.txt', lineStart: 2, lineEnd: 2 }]
      });
      expect(receipt.status).toBe('accepted');
      await waitFor(() => native.prompts.length === 1);
      const prompt = native.prompts[0]!.body.text;
      const digest = createHash('sha256').update('ORIGINAL_LINE\r\n').digest('hex');
      expect(prompt).toBe(
        `explain this line\n\n[project-ref path="sample.txt" lines="2-2" sha256="${digest}" snapshot="submit-time"]\nORIGINAL_LINE\r\n[/project-ref]`
      );
      expect(prompt).toContain('ORIGINAL_LINE');
      expect(prompt).not.toContain('ADJACENT_BEFORE');
      expect(prompt).not.toContain('ADJACENT_AFTER');
      expect(native.prompts[0]!.body.delivery).toBe('queue');
      expect(native.promptRejections).toEqual([]);
    } finally {
      await chat.close();
      chatHandle.close();
      await runtime.close();
      runtimeDb.close();
    }
  });

  it('reconciles a persisted Chat execution through the real Runtime store after rebuild', async () => {
    const root = temporaryDirectory('workbench-a1-startup-reconcile-');
    temporaryDirectories.push(root);
    const project = path.join(root, 'project');
    mkdirSync(project, { recursive: true });
    const runtimeDb = new Database(path.join(root, 'runtime.sqlite3'));
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) runtimeDb.exec(statement);
    }
    const spawner = new FakeSpawner();
    const native = createExecutionNativeServer(root, spawner, {
      onPrompt(context) {
        const message = context.assistantMessage();
        context.addMessage(message);
        context.started();
        context.emit({
          type: 'session.text.delta',
          data: { assistantMessageID: message.id, ordinal: 0, delta: 'held open' }
        });
      }
    });
    const chatDataDir = path.join(root, 'chat-db');
    let firstChat: ReturnType<typeof createChatModule>['service'] | undefined;
    let firstHandle: ReturnType<typeof openDatabase> | undefined;
    let firstRuntime: ReturnType<typeof createRuntimeModule> | undefined;
    let secondChat: ReturnType<typeof createChatModule>['service'] | undefined;
    let secondHandle: ReturnType<typeof openDatabase> | undefined;
    let secondRuntime: ReturnType<typeof createRuntimeModule> | undefined;
    try {
      let next = 0;
      const makeRuntime = (family: string) =>
        createRuntimeModule({
          database: runtimeDb as unknown as RuntimeDatabase,
          dataRoot: path.join(root, 'runtime'),
          probeVersion: async () => 'v2.2.7',
          secretReader: {
            async read(_context, credentialId) {
              return { credentialId, version: 7, value: SECRET };
            }
          } satisfies RuntimeSecretReader,
          authorizer: new LocalOwnerRuntimeAuthorizer(),
          processSpawner: spawner,
          findFreePort: async () => spawner.nextPort(),
          fetchImpl: native.fetchImpl,
          metadataPollIntervalMs: 1,
          moveConfirmIntervalMs: 1,
          idFactory: () => `00000000-0000-4000-${family}-${String(++next).padStart(12, '0')}`
        });
      firstRuntime = makeRuntime('b000');
      const installation = await firstRuntime.installations.register({
        executablePath: '/tmp/opencode-w13-a1-chain'
      });
      const runtimeId = installation.runtimeId;
      const catalog = {
        async getRole(reference: { roleId: string }) {
          return {
            roleId: reference.roleId,
            name: 'Startup reconcile',
            description: '',
            instructions: 'Hold the original turn for recovery.',
            revision: 1,
            createdAt: '2026-11-27T00:00:00.000Z',
            updatedAt: '2026-11-27T00:00:00.000Z',
            archived: false,
            resources: [],
            missing: [],
            runnable: true
          };
        },
        async resolveExecution(request: { roleRef: { roleId: string; revision: number } }) {
          return {
            role: request.roleRef,
            runtimeId,
            scopeId: SCOPE_ID,
            settings: {
              roleRevision: request.roleRef.revision,
              scopeId: SCOPE_ID,
              model: MODEL,
              instructions: ['Hold the original turn for recovery.'],
              skills: [],
              mcp: [],
              credentialIds: [CREDENTIAL_ID]
            },
            configHash: 'w13-a1-chain',
            fieldSources: {},
            runnable: true,
            missing: []
          };
        }
      } as unknown as CatalogService;
      firstHandle = openDatabase({
        dataDir: chatDataDir,
        migrations: [{ module: 'chat', migrations: chatMigrations }]
      });
      firstChat = createChatModule({
        database: firstHandle.db as unknown as ChatDatabase,
        catalog,
        runtime: firstRuntime.executions,
        defaultWorkspaceDirectory: project,
        pollIntervalMs: 20
      }).service;
      const summary = await firstChat.create({ roleId: ROLE_ID, directory: project });
      const inputId = '70707070-7070-4070-8070-707070707070';
      const receipt = await firstChat.submit(summary.chatId, {
        inputId,
        kind: 'message',
        text: 'hold this startup turn'
      });
      expect(receipt.status).toBe('accepted');
      await waitFor(() => native.prompts.length === 1);
      const deadline = Date.now() + 6_000;
      let running: Awaited<ReturnType<typeof firstChat.read>> | undefined;
      for (;;) {
        const current = await firstChat.read(summary.chatId);
        if (
          current.currentExecutionId !== undefined &&
          current.currentExecutionState === 'running' &&
          current.nativeSessionRef !== undefined
        ) {
          running = current;
          break;
        }
        if (Date.now() >= deadline) throw new Error('chat did not reach running');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const executionId = running.currentExecutionId!;
      const nativeSessionRef = running.nativeSessionRef!;
      const inputBefore = await firstChat.readInput(summary.chatId, inputId);
      const recordsBefore = (await firstChat.records(summary.chatId, 0, 1000)).records;
      const sessionCountBefore = (
        runtimeDb.prepare('SELECT COUNT(*) AS count FROM runtime_sessions').get() as { count: number }
      ).count;
      await firstChat.close();
      firstHandle.close();
      firstHandle = undefined;
      await firstRuntime.close();

      // Simulate the durable row a hard-exited process leaves behind, while
      // keeping the original operation/input/execution/Session identities.
      runtimeDb
        .prepare(
          `UPDATE runtime_executions
           SET state = 'running', reason_code = NULL, claim_active = 1, updated_at = ?
           WHERE execution_id = ?`
        )
        .run(new Date().toISOString(), executionId);
      secondHandle = openDatabase({
        dataDir: chatDataDir,
        migrations: [{ module: 'chat', migrations: chatMigrations }]
      });
      secondHandle.db
        .prepare(
          `UPDATE chat_chats
           SET current_execution_state = 'running', queue_paused = 0, updated_at = ?
           WHERE chat_id = ? AND current_input_id = ? AND current_execution_id = ?`
        )
        .run(new Date().toISOString(), summary.chatId, inputId, executionId);
      secondHandle.db
        .prepare(
          `UPDATE chat_inputs
           SET status = 'running', reason_code = NULL, updated_at = ?
           WHERE input_id = ? AND chat_id = ? AND execution_id = ?`
        )
        .run(new Date().toISOString(), inputId, summary.chatId, executionId);
      secondRuntime = makeRuntime('a000');
      secondChat = createChatModule({
        database: secondHandle.db as unknown as ChatDatabase,
        catalog,
        runtime: secondRuntime.executions,
        defaultWorkspaceDirectory: project,
        pollIntervalMs: 20
      }).service;
      const recoveryDeadline = Date.now() + 6_000;
      let reopened: Awaited<ReturnType<typeof secondChat.read>> | undefined;
      for (;;) {
        const current = await secondChat.read(summary.chatId);
        const input = await secondChat.readInput(summary.chatId, inputId);
        if (
          current.queuePaused &&
          current.currentInputId === inputId &&
          current.currentExecutionId === executionId &&
          input.status === 'unknown'
        ) {
          reopened = current;
          break;
        }
        if (Date.now() >= recoveryDeadline) throw new Error('rebuilt chat did not settle unknown');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(reopened.nativeSessionRef).toEqual(nativeSessionRef);
      expect(inputBefore.operationId).toBe(
        (await secondChat.readInput(summary.chatId, inputId)).operationId
      );
      expect(native.prompts).toHaveLength(1);
      expect(spawner.children).toHaveLength(1);
      expect(
        (runtimeDb.prepare('SELECT COUNT(*) AS count FROM runtime_sessions').get() as { count: number })
          .count
      ).toBe(sessionCountBefore);
      const row = runtimeDb
        .prepare('SELECT state, claim_active FROM runtime_executions WHERE execution_id = ?')
        .get(executionId) as { state: string; claim_active: number };
      expect(row).toEqual({ state: 'unknown', claim_active: 1 });
      const recordsAfter = (await secondChat.records(summary.chatId, 0, 1000)).records;
      const afterSequences = new Set(recordsAfter.map((record) => record.sequence));
      for (const record of recordsBefore) expect(afterSequences.has(record.sequence)).toBe(true);
    } finally {
      await secondChat?.close();
      await firstChat?.close();
      secondHandle?.close();
      firstHandle?.close();
      await secondRuntime?.close();
      await firstRuntime?.close();
      runtimeDb.close();
    }
  });
})

import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  createRuntimeModule,
  runtimeMigrations,
  type RuntimeDatabase,
  type RuntimeSecretReader
} from '../src/index.js';
import {
  SCOPE_ID,
  SECRET,
  createScriptedOarAdapter,
  temporaryDirectory,
  waitFor,
  workspace
} from './oar-test-helpers.js';

const directories: string[] = [];

function trackedDir(prefix = 'sidera-cli-m1-rt-'): string {
  const dir = temporaryDirectory(prefix);
  directories.push(dir);
  return dir;
}

function createDb(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

function defaultSecretReader(): RuntimeSecretReader {
  return {
    async read(_ctx, credentialId) {
      return { credentialId, version: 1, value: SECRET };
    }
  };
}

afterEach(() => {
  for (const dir of directories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('CLI-M1 runtime caller env, PATH sanitization, readonly isolation & redaction', () => {
  it('injects sessionEnvironment + sanitized prependPath and redacts SIDERA_CALLER_TOKEN across events and terminal outputs', async () => {
    const root = trackedDir();
    const ws = workspace(root, 'project');
    const db = createDb();
    const callerToken = 'sidera-caller-token-secret-987654321';
    const validCliBin = path.join(root, 'cli-bin');

    const harness = createScriptedOarAdapter({
      turn: async (turn) => {
        turn.think(`thinking with ${callerToken}`);
        turn.say(`echo ${callerToken} done`);
        await turn.tool(
          'execute',
          { cmd: `sidera status --token ${callerToken}` },
          async () => `result:${callerToken}`
        );
      }
    });

    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: defaultSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });

    try {
      const installed = await runtime.installations.register({
        executablePath: '/opt/oar/codex',
        kind: 'codex'
      });

      const opId = randomUUID();
      const started = await runtime.executions.start({
        operationId: opId,
        runtimeId: installed.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'run cli command' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'codex', modelId: 'gpt-5', variant: 'high' },
          instructions: [],
          skills: [],
          mcp: []
        },
        sessionEnvironment: {
          SIDERA_CALLER_TOKEN: callerToken,
          SIDERA_CALLER_CHAT_ID: 'chat-123',
          PATH: `${path.join(root, 'extra-bin')}${path.delimiter}relative/bad${path.delimiter}`
        },
        prependPath: ['', 'relative/ignored', validCliBin, validCliBin]
      });

      expect(started.status).toBe('accepted');
      expect(started.executionId).toBeDefined();

      const openedEnv = harness.openedSessions[0]!.options.env!;
      expect(openedEnv.SIDERA_CALLER_TOKEN).toBe(callerToken);
      expect(openedEnv.SIDERA_CALLER_CHAT_ID).toBe('chat-123');
      const pathEntries = (openedEnv.PATH ?? '').split(path.delimiter);
      expect(pathEntries[0]).toBe(validCliBin);
      expect(pathEntries).toContain(path.join(root, 'extra-bin'));
      expect(pathEntries).not.toContain('');
      expect(pathEntries).not.toContain('relative/ignored');
      expect(pathEntries).not.toContain('relative/bad');

      const settled = await waitFor(
        () => runtime.executions.observe(started.executionId!),
        (snap) => snap.state === 'succeeded'
      );
      expect(settled.state).toBe('succeeded');

      const eventsPage = await runtime.executions.events(started.executionId!, 0, 100);
      const serialized = JSON.stringify({ settled, events: eventsPage.events });
      expect(serialized).not.toContain(callerToken);
      expect(serialized).toContain('[redacted]');

      // Repeating the same operationId with a rotated ephemeral caller token stays idempotent.
      const replayed = await runtime.executions.start({
        operationId: opId,
        runtimeId: installed.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'run cli command' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'codex', modelId: 'gpt-5', variant: 'high' },
          instructions: [],
          skills: [],
          mcp: []
        },
        sessionEnvironment: {
          SIDERA_CALLER_TOKEN: 'rotated-token-value-111111111'
        },
        prependPath: [validCliBin]
      });
      expect(replayed.status).toBe('accepted');
      expect(replayed.executionId).toBe(started.executionId);
    } finally {
      await runtime.close();
    }
  });

  it('never injects caller environment or prependPath into builder_readonly or verificationReadOnly sessions and isolates live handle reuse by callerEnvSignature', async () => {
    const root = trackedDir('sidera-cli-m1-ro-');
    const ws = workspace(root, 'project');
    const ws2 = workspace(root, 'project-2');
    const db = createDb();
    const token1 = 'sidera-caller-token-one-111111';
    const token2 = 'sidera-caller-token-two-222222';
    const cliBin = path.join(root, 'cli-bin');

    const harness = createScriptedOarAdapter({
      turn: async (turn) => {
        turn.say(`ok:${turn.input}`);
      }
    });

    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: defaultSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });

    try {
      const installed = await runtime.installations.register({
        executablePath: '/opt/oar/codex',
        kind: 'codex'
      });

      // 1. builder_readonly must receive zero caller env / prependPath even if supplied.
      const roRun = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: installed.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'inspect workspace' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'codex', modelId: 'gpt-5' },
          permissionProfile: 'builder_readonly',
          instructions: [],
          skills: [],
          mcp: []
        },
        sessionEnvironment: {
          SIDERA_CALLER_TOKEN: token1,
          SIDERA_SHARED_CALLER_DIR: '/tmp/caller-dir'
        },
        prependPath: [cliBin]
      });
      expect(roRun.status).toBe('accepted');
      await waitFor(
        () => runtime.executions.observe(roRun.executionId!),
        (snap) => snap.state === 'succeeded'
      );

      const roEnv = harness.openedSessions[0]!.options.env ?? {};
      expect(roEnv.SIDERA_CALLER_TOKEN).toBeUndefined();
      expect(roEnv.SIDERA_SHARED_CALLER_DIR).toBeUndefined();
      expect((roEnv.PATH ?? '').split(path.delimiter)).not.toContain(cliBin);

      // 2. Standard turn injects token1; second turn injects rotated token2 into resumed openSession.
      const firstStd = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: installed.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'turn-a' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'codex', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        },
        sessionEnvironment: { SIDERA_CALLER_TOKEN: token1 },
        prependPath: [cliBin]
      });
      expect(firstStd.status).toBe('accepted');
      await waitFor(
        () => runtime.executions.observe(firstStd.executionId!),
        (snap) => snap.state === 'succeeded'
      );
      expect(harness.openedSessions).toHaveLength(2);
      expect(harness.openedSessions[1]!.options.env?.SIDERA_CALLER_TOKEN).toBe(token1);

      // Same token across resumed turns MUST reuse the live handle without spawning a new process.
      const secondStdSameToken = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: installed.runtimeId,
        workspaceDirectory: ws,
        nativeSessionRef: firstStd.nativeSessionRef!,
        input: { text: 'turn-same-token' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'codex', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        },
        sessionEnvironment: { SIDERA_CALLER_TOKEN: token1 },
        prependPath: [cliBin]
      });
      expect(secondStdSameToken.status).toBe('accepted');
      await waitFor(
        () => runtime.executions.observe(secondStdSameToken.executionId!),
        (snap) => snap.state === 'succeeded'
      );
      expect(harness.openedSessions).toHaveLength(2);
      expect(harness.openedSessions[1]!.disposed).toBe(false);

      const secondStdNewToken = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: installed.runtimeId,
        workspaceDirectory: ws,
        nativeSessionRef: firstStd.nativeSessionRef!,
        input: { text: 'turn-b' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'codex', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        },
        sessionEnvironment: { SIDERA_CALLER_TOKEN: token2 },
        prependPath: [cliBin]
      });
      expect(secondStdNewToken.status).toBe('accepted');
      await waitFor(
        () => runtime.executions.observe(secondStdNewToken.executionId!),
        (snap) => snap.state === 'succeeded'
      );
      expect(harness.openedSessions).toHaveLength(3);
      expect(harness.openedSessions[2]!.options.env?.SIDERA_CALLER_TOKEN).toBe(token2);

      // 3. verificationReadOnly paths (moveSessionForAttempt / verifyMove) never receive caller env.
      const moveRes = await runtime.nativeSessions.moveSessionForAttempt(
        firstStd.nativeSessionRef!.sessionId,
        ws2,
        randomUUID()
      );
      expect(['confirmed', 'unresolved']).toContain(moveRes.status);
      const verifyOpens = harness.openedSessions.filter((s) => s.context?.verificationReadOnly);
      expect(verifyOpens.length).toBeGreaterThanOrEqual(1);
      for (const openCall of verifyOpens) {
        expect(openCall.options.env?.SIDERA_CALLER_TOKEN).toBeUndefined();
        expect((openCall.options.env?.PATH ?? '').split(path.delimiter)).not.toContain(cliBin);
      }
    } finally {
      await runtime.close();
    }
  });
});

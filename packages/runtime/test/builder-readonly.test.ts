import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createRuntimeModule,
  LocalOwnerRuntimeAuthorizer,
  runtimeMigrations,
  type RuntimeDatabase,
  type RuntimeResourceReader,
  type RuntimeSecretReader
} from '../src/index.js';
import {
  createScriptedOarAdapter,
  SCOPE_ID,
  temporaryDirectory,
  waitFor,
  workspace
} from './oar-test-helpers.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function trackedDir(prefix: string): string {
  const dir = temporaryDirectory(prefix);
  tempDirs.push(dir);
  return dir;
}

function createDb(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) {
      db.exec(statement);
    }
  }
  return db;
}

function defaultSecretReader(): RuntimeSecretReader {
  return {
    async read(_ctx, credentialId) {
      return { credentialId, version: 1, value: `secret-for-${credentialId}` };
    }
  };
}

describe('RUX-5 builder_readonly permission profile', () => {
  it('enforces verificationReadOnly for codex and plan+exclude+disallowedTools for claude while failing closed on unsupported runtimes/resources', async () => {
    const root = trackedDir('workbench-builder-ro-');
    const ws = workspace(root, 'builder-ws');
    const db = createDb();

    const harness = createScriptedOarAdapter({
      overrideSessionId: (_kind, _inst, opts, def) => opts.resume ?? def
    });
    const resourceReader: RuntimeResourceReader = {
      async read() {
        return { skills: [], mcp: [] };
      }
    };

    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: defaultSecretReader(),
      resourceReader,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });

    try {
      const codex = await runtime.installations.register({ executablePath: '/opt/codex', kind: 'codex' });
      const claude = await runtime.installations.register({ executablePath: '/opt/claude', kind: 'claude' });
      const opencode = await runtime.installations.register({ executablePath: '/opt/opencode', kind: 'opencode' });
      const antigravity = await runtime.installations.register({
        executablePath: '/opt/antigravity',
        kind: 'antigravity'
      });
      const pi = await runtime.installations.register({ executablePath: '/opt/pi', kind: 'pi' });
      const dsh = await runtime.installations.register({ executablePath: '/opt/dsh', kind: 'dsh' });

      expect(codex.capabilities.execution?.constraints?.builderReadOnly).toBe(true);
      expect(claude.capabilities.execution?.constraints?.builderReadOnly).toBe(true);
      expect(opencode.capabilities.execution?.constraints?.builderReadOnly).not.toBe(true);
      expect(antigravity.capabilities.execution?.constraints?.builderReadOnly).not.toBe(true);

      // Unsupported runtimes fail closed BEFORE opening any session
      for (const unsupported of [opencode, antigravity, pi, dsh]) {
        await expect(
          runtime.nativeSessions.prepare({
            runtimeId: unsupported.runtimeId,
            scopeId: SCOPE_ID,
            workspaceDirectory: ws,
            settings: {
              roleRevision: 1,
              permissionProfile: 'builder_readonly',
              authSource: 'native_current',
              model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
              instructions: ['builder prompt'],
              skills: [],
              mcp: []
            }
          })
        ).rejects.toMatchObject({ reasonCode: 'builder_readonly_unsupported' });
      }
      expect(harness.openedSessions).toHaveLength(0);

      // Non-empty skills / mcp fail closed for builder_readonly
      await expect(
        runtime.nativeSessions.prepare({
          runtimeId: codex.runtimeId,
          scopeId: SCOPE_ID,
          workspaceDirectory: ws,
          settings: {
            roleRevision: 1,
            permissionProfile: 'builder_readonly',
            authSource: 'native_current',
            model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
            instructions: ['builder prompt'],
            skills: [
              {
                name: 'bad-skill',
                resourceId: '44444444-4444-4444-8444-444444444444',
                revision: 1,
                digest: `sha256:${'a'.repeat(64)}`
              }
            ],
            mcp: []
          }
        })
      ).rejects.toMatchObject({ reasonCode: 'builder_readonly_resources_disallowed' });
      expect(harness.openedSessions).toHaveLength(0);

      // snapshotHash isolates standard vs builder_readonly preparations
      const codexStdPrep = await runtime.nativeSessions.prepare({
        runtimeId: codex.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws,
        settings: {
          roleRevision: 1,
          permissionProfile: 'standard',
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
          instructions: ['builder prompt'],
          skills: [],
          mcp: []
        }
      });
      const codexRoPrep = await runtime.nativeSessions.prepare({
        runtimeId: codex.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws,
        settings: {
          roleRevision: 1,
          permissionProfile: 'builder_readonly',
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
          instructions: ['builder prompt'],
          skills: [],
          mcp: []
        }
      });
      expect(codexRoPrep.snapshotHash).not.toBe(codexStdPrep.snapshotHash);

      // Standard execution leaves verificationReadOnly undefined; builder_readonly enforces it
      const stdStart = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: codex.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'standard turn' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
          instructions: ['standard prompt'],
          skills: [],
          mcp: []
        }
      });
      expect(stdStart.status).toBe('accepted');
      await waitFor(
        async () => (await runtime.executions.observe(stdStart.executionId!)).state,
        (s) => s === 'succeeded'
      );
      expect(harness.openedSessions[0]?.context?.verificationReadOnly).toBeUndefined();

      // Re-using same nativeSessionRef under builder_readonly disposes standard handle and reopens restricted
      const roStart = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: codex.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'builder turn' },
        nativeSessionRef: stdStart.nativeSessionRef,
        settings: {
          roleRevision: 1,
          permissionProfile: 'builder_readonly',
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
          instructions: ['builder prompt'],
          skills: [],
          mcp: []
        }
      });
      expect(roStart.status).toBe('accepted');
      await waitFor(
        async () => (await runtime.executions.observe(roStart.executionId!)).state,
        (s) => s === 'succeeded'
      );
      expect(harness.openedSessions[0]?.disposed).toBe(true);
      expect(harness.openedSessions[1]).toMatchObject({
        kind: 'codex',
        context: { verificationReadOnly: true }
      });
      expect(harness.openedSessions[1]?.options.launchArgs).toBeUndefined();

      // Claude builder_readonly enforces userConfiguration: 'exclude', plan mode launchArgs, and 13 disallowedTools
      const claudeStart = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: claude.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'claude builder turn' },
        settings: {
          roleRevision: 1,
          permissionProfile: 'builder_readonly',
          scopeId: randomUUID(),
          authSource: 'native_current',
          model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-6' },
          instructions: ['builder prompt'],
          skills: [],
          mcp: []
        }
      });
      expect(claudeStart.status).toBe('accepted');
      await waitFor(
        async () => (await runtime.executions.observe(claudeStart.executionId!)).state,
        (s) => s === 'succeeded'
      );
      expect(harness.openedSessions[2]).toMatchObject({
        kind: 'claude',
        options: {
          userConfiguration: 'exclude',
          launchArgs: ['--permission-mode', 'plan'],
          disallowedTools: [
            'Bash',
            'Edit',
            'Write',
            'NotebookEdit',
            'Read',
            'Glob',
            'Grep',
            'LS',
            'Task',
            'Agent',
            'WebFetch',
            'WebSearch',
            'TodoWrite'
          ]
        }
      });
    } finally {
      await runtime.close();
      db.close();
    }
  });
});

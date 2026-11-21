import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  RuntimeModuleError,
  createRuntimeModule,
  runtimeMigrations,
  type RuntimeAuthorizeContext,
  type RuntimeAuthorizer,
  type RuntimeChildProcess,
  type RuntimeDatabase,
  type RuntimeProcessSpawner,
  type RuntimeSecretReader
} from '../src/index.js';

const SCOPE_ID = '11111111-1111-4111-8111-111111111111';
const CREDENTIAL_ID = '22222222-2222-4222-8222-222222222222';
const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-w04a-mod-'));
  temporaryDirectories.push(directory);
  return directory;
}

function database(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

class NeverSpawner implements RuntimeProcessSpawner {
  count = 0;
  spawn(): RuntimeChildProcess {
    this.count += 1;
    throw new Error('must not spawn');
  }
}

function settings(credentialId = CREDENTIAL_ID) {
  return {
    roleRevision: 1,
    scopeId: SCOPE_ID,
    model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
    instructions: ['metadata-only'],
    skills: [],
    mcp: [],
    credentialIds: [credentialId]
  };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('W04A modularity guards', () => {
  it('rejects an unknown runtime kind before probing or spawning', async () => {
    const db = database();
    const probe = vi.fn(async () => 'v2.2.7');
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      probeVersion: probe
    });
    await expect(
      runtime.installations.register({ executablePath: '/tmp/not-opencode', kind: 'unknown-runtime' })
    ).rejects.toMatchObject({
      code: 'runtime_unavailable',
      reasonCode: 'unsupported_runtime_kind'
    });
    expect(probe).not.toHaveBeenCalled();
    expect(await runtime.installations.list()).toHaveLength(0);
    db.close();
  });

  it('selects installations per request and validates UUID/path before secrets or spawn', async () => {
    const root = temporaryDirectory();
    const workspace = path.join(root, 'workspace');
    const otherWorkspace = path.join(root, 'other');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(otherWorkspace, { recursive: true });
    const allowedWorkspace = realpathSync(workspace);
    const db = database();
    const spawner = new NeverSpawner();
    let secretReads = 0;
    let allowedRuntimeId: string | undefined;
    const authorizer: RuntimeAuthorizer = {
      authorize(_action, context: RuntimeAuthorizeContext) {
        if (
          context.runtimeId !== allowedRuntimeId ||
          (context.workspaceDirectory !== undefined && context.workspaceDirectory !== allowedWorkspace)
        ) {
          throw new RuntimeModuleError('runtime_unavailable', 'denied', 'denied_runtime');
        }
      }
    };
    const secretReader: RuntimeSecretReader = {
      async read(_context, credentialId) {
        secretReads += 1;
        return { credentialId, version: 1, value: 'fake' };
      }
    };
    let next = 0;
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: root,
      probeVersion: async () => 'v2.2.7',
      authorizer,
      secretReader,
      processSpawner: spawner,
      findFreePort: async () => 45679,
      idFactory: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`
    });
    const first = await runtime.installations.register({ executablePath: '/tmp/opencode-a' });
    const second = await runtime.installations.register({ executablePath: '/tmp/opencode-b' });
    allowedRuntimeId = first.runtimeId;

    await expect(
      runtime.nativeSessions.prepare({
        runtimeId: second.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: workspace,
        settings: settings()
      })
    ).rejects.toMatchObject({ reasonCode: 'denied_runtime' });
    expect(secretReads).toBe(0);
    expect(spawner.count).toBe(0);

    await expect(
      runtime.nativeSessions.prepare({
        runtimeId: first.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: otherWorkspace,
        settings: settings()
      })
    ).rejects.toMatchObject({ reasonCode: 'denied_runtime' });
    expect(secretReads).toBe(0);
    expect(spawner.count).toBe(0);

    await expect(
      runtime.nativeSessions.prepare({
        runtimeId: first.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: path.join(root, 'missing'),
        settings: settings()
      })
    ).rejects.toMatchObject({ reasonCode: 'workspace_unavailable' });
    expect(secretReads).toBe(0);
    expect(spawner.count).toBe(0);

    await expect(
      runtime.nativeSessions.prepare({
        runtimeId: 'not-a-uuid',
        scopeId: SCOPE_ID,
        workspaceDirectory: workspace,
        settings: settings()
      })
    ).rejects.toMatchObject({ reasonCode: 'invalid_runtime_id' });

    await expect(
      runtime.nativeSessions.prepare({
        runtimeId: first.runtimeId,
        scopeId: 'not-a-uuid',
        workspaceDirectory: workspace,
        settings: settings()
      })
    ).rejects.toMatchObject({ reasonCode: 'invalid_runtime_id' });

    await expect(
      runtime.nativeSessions.prepare({
        runtimeId: first.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: workspace,
        settings: settings('not-a-uuid')
      })
    ).rejects.toMatchObject({ reasonCode: 'invalid_runtime_id' });
    expect(secretReads).toBe(0);
    expect(spawner.count).toBe(0);
    db.close();
  });
});

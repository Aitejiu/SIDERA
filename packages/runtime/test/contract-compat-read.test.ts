import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  RuntimeStore,
  createRuntimeModule,
  runtimeMigrations,
  type RuntimeDatabase
} from '../src/index.js';
import {
  SCOPE_ID,
  createScriptedOarAdapter,
  temporaryDirectory,
  waitFor,
  workspace
} from './oar-test-helpers.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function createDb(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

describe('pre-rename persisted contract compatibility', () => {
  it('reads a historical preparation resource snapshot without crashing', () => {
    const db = createDb();
    const preparationId = randomUUID();
    db.prepare(
      `INSERT INTO runtime_preparations
       (preparation_id, auth_source, runtime_id, scope_id, snapshot_hash, process_id, agent_id,
        model_json, workspace_directory, config_path, created_at, resource_snapshot_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      preparationId,
      'native_current',
      '11111111-1111-4111-8111-111111111111',
      SCOPE_ID,
      'snapshot',
      'oar:legacy',
      'owned-test',
      JSON.stringify({ providerId: 'opencode', modelId: 'legacy-model' }),
      '/tmp/legacy-workspace',
      '/tmp/legacy-config',
      '2026-12-01T00:00:00.000Z',
      JSON.stringify({
        schema: 'workbench.runtime-preparation-resources-v1',
        deliveryVersion: 'oar-3',
        resources: []
      })
    );

    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    const preparation = store.getPreparation(preparationId);
    expect(preparation?.resourceSnapshot?.schema).toBe(
      'workbench.runtime-preparation-resources-v1'
    );
    expect(preparation?.resourceSnapshot?.resources).toEqual([]);
    db.close();
  });

  it('accepts a historical operation receipt version and rejects unknown persisted versions', async () => {
    const root = temporaryDirectory('sidera-contract-compat-');
    temporaryDirectories.push(root);
    const db = createDb();
    const harness = createScriptedOarAdapter({
      turn: async (turn) => {
        turn.say('ok');
      }
    });
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: root,
      secretReader: {
        async read(_context, credentialId) {
          return { credentialId, version: 1, value: 'synthetic-secret' };
        }
      },
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });

    try {
      const installed = await runtime.installations.register({
        executablePath: '/opt/oar/opencode',
        kind: 'opencode'
      });
      const operationId = randomUUID();
      const started = await runtime.executions.start({
        operationId,
        runtimeId: installed.runtimeId,
        workspaceDirectory: workspace(root, 'project'),
        input: { text: 'hello' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'opencode-go', modelId: 'legacy-model' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(started.status).toBe('accepted');
      await waitFor(
        () => runtime.executions.observe(started.executionId!),
        (snapshot) => snapshot.state === 'succeeded'
      );

      const current = await runtime.executions.getOperation(operationId);
      const update = db.prepare(
        'UPDATE runtime_operations SET receipt_json = ? WHERE operation_id = ?'
      );

      update.run(
        JSON.stringify({ ...current, contractVersion: 'workbench.v1' }),
        operationId
      );
      const legacy = await runtime.executions.getOperation(operationId);
      expect(legacy.contractVersion).toBe('workbench.v1');

      update.run(
        JSON.stringify({ ...current, contractVersion: 'future.v99' }),
        operationId
      );
      await expect(runtime.executions.getOperation(operationId)).rejects.toMatchObject({
        reasonCode: 'contract_version_unsupported'
      });
    } finally {
      await runtime.close();
      db.close();
    }
  });
});

import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  OarNativeSessionService,
  RUNTIME_SCHEMA_VERSION,
  RuntimeStore,
  runtimeMigrations
} from '../src/index.js';
import type { RuntimeDatabase } from '../src/index.js';
import { createScriptedOarAdapter, temporaryDirectory, workspace } from './oar-test-helpers.js';

const SESSION_ID = 'ses_store_move_test';

function databaseThrough(
  count = runtimeMigrations.length,
  file = ':memory:'
): Database.Database {
  const db = new Database(file);
  for (const migration of runtimeMigrations.slice(0, count)) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

function applyMoveAttribution(db: Database.Database): void {
  const migration = runtimeMigrations.find((item) => item.id === '0011-runtime-move-attribution');
  if (!migration) throw new Error('missing 0011-runtime-move-attribution migration');
  for (const statement of migration.statements) db.exec(statement);
}

function insertSession(db: Database.Database, directory: string): void {
  db.prepare(
    `INSERT INTO runtime_sessions
     (native_session_id, runtime_id, scope_id, snapshot_hash, preparation_id, directory,
      model_json, agent_id, title, state, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?)`
  ).run(
    SESSION_ID,
    '11111111-1111-4111-8111-111111111111',
    '22222222-2222-4222-8222-222222222222',
    'snapshot',
    '33333333-3333-4333-8333-333333333333',
    directory,
    JSON.stringify({ providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' }),
    'owned-test',
    'store move test',
    '2026-11-12T00:00:00.000Z',
    '2026-11-12T00:00:00.000Z'
  );
}

function move(
  store: RuntimeStore,
  reservationId: string,
  fromDirectory: string,
  targetDirectory: string,
  requestedAt = '2026-11-12T00:00:00.000Z'
): boolean {
  return store.tryReserveMove({
    nativeSessionId: SESSION_ID,
    runtimeId: '11111111-1111-4111-8111-111111111111',
    scopeId: '22222222-2222-4222-8222-222222222222',
    fromDirectory,
    targetDirectory,
    reservationId,
    state: 'pending',
    requestedAt,
    updatedAt: requestedAt
  });
}

describe('runtime move reservation store transitions', () => {
  it('uses non-overlapping reservation identities and conditional transitions', () => {
    const db = databaseThrough();
    insertSession(db, '/d0');
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    const first = randomUUID();
    const second = randomUUID();

    expect(move(store, first, '/d0', '/d1')).toBe(true);
    expect(move(store, second, '/d0', '/d1')).toBe(false);
    expect(store.getPendingMove(SESSION_ID)).toMatchObject({
      reservationId: first,
      targetDirectory: '/d1',
      state: 'pending'
    });

    expect(store.updatePendingMoveState(SESSION_ID, second, 'rejected')).toBe(false);
    expect(store.clearPendingMove(SESSION_ID, second)).toBe(false);
    expect(store.getPendingMove(SESSION_ID)).toMatchObject({
      reservationId: first,
      state: 'pending'
    });

    expect(store.completeMove(SESSION_ID, first, '/wrong', '/d1')).toBe(false);
    expect(store.getPendingMove(SESSION_ID)?.reservationId).toBe(first);
    const unchanged = db
      .prepare('SELECT directory FROM runtime_sessions WHERE native_session_id = ?')
      .get(SESSION_ID) as { directory: string };
    expect(unchanged.directory).toBe('/d0');

    expect(store.completeMove(SESSION_ID, first, '/d0', '/d1')).toBe(true);
    expect(store.getPendingMove(SESSION_ID)).toBeUndefined();
    const updated = db
      .prepare('SELECT directory FROM runtime_sessions WHERE native_session_id = ?')
      .get(SESSION_ID) as { directory: string };
    expect(updated.directory).toBe('/d1');
  });

  it('rolls back the directory update when the reservation delete fails', () => {
    const db = databaseThrough();
    insertSession(db, '/d0');
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    const reservation = randomUUID();
    expect(move(store, reservation, '/d0', '/d1')).toBe(true);
    db.exec(
      `CREATE TRIGGER block_move_delete BEFORE DELETE ON runtime_session_moves
       WHEN OLD.reservation_id = '${reservation}'
       BEGIN SELECT RAISE(ABORT, 'blocked delete'); END;`
    );

    expect(() => store.completeMove(SESSION_ID, reservation, '/d0', '/d1')).toThrow(
      'blocked delete'
    );
    const session = db
      .prepare('SELECT directory FROM runtime_sessions WHERE native_session_id = ?')
      .get(SESSION_ID) as { directory: string };
    expect(session.directory).toBe('/d0');
    expect(store.getPendingMove(SESSION_ID)?.reservationId).toBe(reservation);
    db.exec('DROP TRIGGER block_move_delete');
    expect(store.completeMove(SESSION_ID, reservation, '/d0', '/d1')).toBe(true);
  });

  it('converges a pre-0003 partial move whose target directory is already recorded', () => {
    const db = databaseThrough(2);
    insertSession(db, '/D1');
    db.prepare(
      `INSERT INTO runtime_session_moves
       (native_session_id, runtime_id, scope_id, from_directory, target_directory, state,
        requested_at, updated_at)
       VALUES (?, ?, ?, '/D0', '/D1', 'pending', ?, ?)`
    ).run(
      SESSION_ID,
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
      '2026-11-12T00:00:00.000Z',
      '2026-11-12T00:00:00.000Z'
    );
    for (const statement of runtimeMigrations[2]!.statements) db.exec(statement);
    applyMoveAttribution(db);
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    const pending = store.getPendingMove(SESSION_ID)!;

    expect(store.completeMove(SESSION_ID, pending.reservationId, '/D1', '/D2')).toBe(false);
    expect(store.getPendingMove(SESSION_ID)?.reservationId).toBe(pending.reservationId);
    expect(store.completeMove(SESSION_ID, randomUUID(), '/D1', '/D1')).toBe(false);
    expect(store.completeMove(SESSION_ID, pending.reservationId, '/D2', '/D1')).toBe(false);
    const before = db
      .prepare('SELECT directory FROM runtime_sessions WHERE native_session_id = ?')
      .get(SESSION_ID) as { directory: string };
    expect(before.directory).toBe('/D1');
    expect(store.getPendingMove(SESSION_ID)?.reservationId).toBe(pending.reservationId);

    expect(store.completeMove(SESSION_ID, pending.reservationId, '/D1', '/D1')).toBe(true);
    expect(store.getPendingMove(SESSION_ID)).toBeUndefined();
    const after = db
      .prepare('SELECT directory FROM runtime_sessions WHERE native_session_id = ?')
      .get(SESSION_ID) as { directory: string };
    expect(after.directory).toBe('/D1');
  });

  it('backfills reservation identity for a pre-0003 pending move without losing it', () => {
    expect(RUNTIME_SCHEMA_VERSION).toBe(14);
    const db = databaseThrough(2);
    insertSession(db, '/d0');
    db.prepare(
      `INSERT INTO runtime_session_moves
       (native_session_id, runtime_id, scope_id, from_directory, target_directory, state,
        requested_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`
    ).run(
      SESSION_ID,
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
      '/d0',
      '/d1',
      '2026-11-12T00:00:00.000Z',
      '2026-11-12T00:00:00.000Z'
    );

    for (const statement of runtimeMigrations[2]!.statements) db.exec(statement);
    applyMoveAttribution(db);
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    const upgraded = store.getPendingMove(SESSION_ID);
    expect(upgraded).toMatchObject({
      targetDirectory: '/d1',
      state: 'pending'
    });
    expect(upgraded?.reservationId).toMatch(/^[0-9a-f]{32}$/);
    expect(move(store, randomUUID(), '/d0', '/d1')).toBe(false);
    expect(store.getPendingMove(SESSION_ID)?.reservationId).toBe(upgraded?.reservationId);
    expect(store.completeMove(SESSION_ID, upgraded!.reservationId, '/d0', '/d1')).toBe(true);
    expect(store.getPendingMove(SESSION_ID)).toBeUndefined();
  });
});

describe('runtime session claims and terminal immutability', () => {
  it('upgrades through 0006 to 0007 without losing executions or claims', () => {
    const db = databaseThrough(4);
    insertSession(db, '/d0');
    const succeededId = randomUUID();
    const unknownId = randomUUID();
    const succeededOperation = randomUUID();
    const unknownOperation = randomUUID();
    const insertOperation = (operationId: string) => {
      db.prepare(
        `INSERT INTO runtime_operations
         (operation_id, request_hash, status, receipt_json, created_at, updated_at)
         VALUES (?, 'hash', 'accepted', NULL, ?, ?)`
      ).run(operationId, '2026-11-13T00:00:00.000Z', '2026-11-13T00:00:00.000Z');
    };
    insertOperation(succeededOperation);
    insertOperation(unknownOperation);
    db.prepare(
      `INSERT INTO runtime_executions
       (execution_id, operation_id, runtime_id, scope_id, native_session_id, preparation_id,
        state, reason_code, requested_model_json, native_input_id, created_at, updated_at)
       VALUES (?, ?, '11111111-1111-4111-8111-111111111111',
        '22222222-2222-4222-8222-222222222222', ?, NULL, 'succeeded',
        'native_succeeded', '{}', NULL, ?, ?)`
    ).run(succeededId, succeededOperation, SESSION_ID, '2026-11-13T00:00:00.000Z', '2026-11-13T00:00:00.000Z');
    db.prepare(
      `INSERT INTO runtime_executions
       (execution_id, operation_id, runtime_id, scope_id, native_session_id, preparation_id,
        state, reason_code, requested_model_json, native_input_id, created_at, updated_at)
       VALUES (?, ?, '11111111-1111-4111-8111-111111111111',
        '22222222-2222-4222-8222-222222222222', ?, NULL, 'unknown',
        'runtime_closed', '{}', 'msg_recovery', ?, ?)`
    ).run(unknownId, unknownOperation, SESSION_ID, '2026-11-13T00:00:01.000Z', '2026-11-13T00:00:01.000Z');
    for (const statement of runtimeMigrations[4]!.statements) db.exec(statement);
    for (const statement of runtimeMigrations[5]!.statements) db.exec(statement);
    db.prepare(
      `INSERT INTO runtime_permission_operations
       (operation_id, native_session_id, runtime_id, expected_revision, request_hash,
        status, receipt_json, created_at, updated_at)
       VALUES (?, ?, '11111111-1111-4111-8111-111111111111', 'perm_sha256:old',
               'legacy-hash', 'unknown', ?, ?, ?)`
    ).run(
      'legacy-permission-operation',
      SESSION_ID,
      JSON.stringify({ status: 'unknown', reasonCode: 'permission_readback_mismatch' }),
      '2026-11-13T00:00:02.000Z',
      '2026-11-13T00:00:02.000Z'
    );
    for (const statement of runtimeMigrations[6]!.statements) db.exec(statement);
    for (const statement of runtimeMigrations[7]!.statements) db.exec(statement);
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    expect(store.getExecution(succeededId)).toMatchObject({
      state: 'succeeded',
      claimActive: false
    });
    expect(store.getExecution(unknownId)).toMatchObject({
      state: 'unknown',
      claimActive: true
    });
    expect(db.prepare('SELECT * FROM runtime_session_claims').all()).toEqual([
      expect.objectContaining({
        native_session_id: SESSION_ID,
        claim_id: unknownId,
        kind: 'recovery'
      })
    ]);
    expect(
      db.prepare('SELECT status, phase FROM runtime_permission_operations WHERE operation_id = ?')
        .get('legacy-permission-operation')
    ).toMatchObject({ status: 'unknown', phase: 'acknowledged' });
  });

  it('returns busy on reopen when another execution still owns the Session', () => {
    const db = databaseThrough();
    insertSession(db, '/d0');
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    const now = '2026-11-13T00:00:00.000Z';
    const other = randomUUID();
    db.prepare(
      `INSERT INTO runtime_executions
       (execution_id, operation_id, runtime_id, scope_id, native_session_id, preparation_id,
        state, reason_code, requested_model_json, claim_active, created_at, updated_at)
       VALUES (?, ?, '11111111-1111-4111-8111-111111111111',
        '22222222-2222-4222-8222-222222222222', ?, NULL, 'running',
        NULL, '{}', 1, ?, ?)`
    ).run(other, randomUUID(), SESSION_ID, now, now);
    expect(
      store.tryReopenExecution({
        executionId: other,
        runtimeId: '11111111-1111-4111-8111-111111111111',
        nativeSessionId: SESSION_ID,
        maxActivePerRuntime: 4,
        now
      })
    ).toMatchObject({ status: 'not_reopenable' });
    // A failed claim that never got a native input is reopenable only when the
    // Session has no other active execution.
    const failed = randomUUID();
    db.prepare(
      `INSERT INTO runtime_executions
       (execution_id, operation_id, runtime_id, scope_id, native_session_id, preparation_id,
        state, reason_code, requested_model_json, claim_active, created_at, updated_at)
       VALUES (?, ?, '11111111-1111-4111-8111-111111111111',
        '22222222-2222-4222-8222-222222222222', ?, NULL, 'failed',
        'session_busy', '{}', 0, ?, ?)`
    ).run(failed, randomUUID(), SESSION_ID, now, now);
    expect(
      store.tryReopenExecution({
        executionId: failed,
        runtimeId: '11111111-1111-4111-8111-111111111111',
        nativeSessionId: SESSION_ID,
        maxActivePerRuntime: 4,
        now
      })
    ).toEqual({ status: 'session_busy' });
  });

  it('records a busy permission receipt atomically for replay', () => {
    const db = databaseThrough();
    insertSession(db, '/d0');
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    const now = '2026-11-13T00:00:00.000Z';
    const operation = randomUUID();
    store.recordPermissionOperation({
      operationId: operation,
      requestHash: 'hash',
      nativeSessionId: SESSION_ID,
      runtimeId: '11111111-1111-4111-8111-111111111111',
      expectedRevision: 'perm_sha256:old',
      receiptJson: '{"status":"busy","reasonCode":"session_busy"}',
      now
    });
    expect(store.getPermissionOperation(operation)).toMatchObject({
      status: 'busy',
      receiptJson: '{"status":"busy","reasonCode":"session_busy"}',
      phase: 'done'
    });
    expect(
      store.setPermissionOperationReceipt(operation, 'unknown', '{"status":"unknown"}', now)
    ).toBe(false);
  });

  it('replays a persisted approval not_pending rejection', () => {
    const db = databaseThrough();
    insertSession(db, '/d0');
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    const now = '2026-11-13T00:00:00.000Z';
    const executionId = randomUUID();
    const operationId = randomUUID();
    db.prepare(
      `INSERT INTO runtime_executions
       (execution_id, operation_id, runtime_id, scope_id, native_session_id, preparation_id,
        state, reason_code, requested_model_json, claim_active, created_at, updated_at)
       VALUES (?, ?, '11111111-1111-4111-8111-111111111111',
        '22222222-2222-4222-8222-222222222222', ?, NULL, 'unknown', 'runtime_closed',
        '{}', 1, ?, ?)`
    ).run(executionId, operationId, SESSION_ID, now, now);
    db.prepare(
      `INSERT INTO runtime_execution_approvals
       (execution_id, request_id, operation_id, decision, message, status, reason_code,
        created_at, updated_at)
       VALUES (?, 'perm_missing', ?, 'once', NULL, 'not_pending', 'approval_not_found', ?, ?)`
    ).run(executionId, operationId, now, now);
    expect(
      store.beginApprovalReply({
        executionId,
        requestId: 'perm_missing',
        operationId,
        decision: 'once',
        now
      })
    ).toEqual({ status: 'not_pending' });
  });

  it('rejects completeMove under any conflicting claim category without changing rows', () => {
    for (const claim of [
      { claimId: 'other-owner', kind: 'execution' },
      { claimId: 'other-move', kind: 'move' },
      { claimId: 'same-id-wrong-kind', kind: 'execution' }
    ]) {
      const db = databaseThrough();
      insertSession(db, '/d0');
      const store = new RuntimeStore(db as unknown as RuntimeDatabase);
      const reservation = randomUUID();
      expect(move(store, reservation, '/d0', '/d1')).toBe(true);
      const claimId =
        claim.claimId === 'same-id-wrong-kind' ? reservation : claim.claimId;
      db.prepare(
        `INSERT INTO runtime_session_claims (native_session_id, claim_id, kind, created_at)
         VALUES (?, ?, ?, ?)`
      ).run(SESSION_ID, claimId, claim.kind, '2026-11-13T00:00:00.000Z');
      expect(store.completeMove(SESSION_ID, reservation, '/d0', '/d1')).toBe(false);
      expect(
        db.prepare('SELECT directory FROM runtime_sessions WHERE native_session_id = ?').get(SESSION_ID)
      ).toMatchObject({ directory: '/d0' });
      expect(store.getPendingMove(SESSION_ID)).toMatchObject({
        reservationId: reservation,
        targetDirectory: '/d1'
      });
      expect(
        db.prepare('SELECT claim_id, kind FROM runtime_session_claims WHERE native_session_id = ?').get(SESSION_ID)
      ).toEqual({ claim_id: claimId, kind: claim.kind });
    }
  });

  it('completes a move with its own move claim and without a claim/claim table', () => {
    {
      const db = databaseThrough();
      insertSession(db, '/d0');
      const store = new RuntimeStore(db as unknown as RuntimeDatabase);
      const reservation = randomUUID();
      expect(move(store, reservation, '/d0', '/d1')).toBe(true);
      db.prepare(
        `INSERT INTO runtime_session_claims (native_session_id, claim_id, kind, created_at)
         VALUES (?, ?, 'move', ?)`
      ).run(SESSION_ID, reservation, '2026-11-13T00:00:00.000Z');
      expect(store.completeMove(SESSION_ID, reservation, '/d0', '/d1')).toBe(true);
      expect(store.getPendingMove(SESSION_ID)).toBeUndefined();
      expect(
        db.prepare('SELECT COUNT(*) AS count FROM runtime_session_claims WHERE native_session_id = ?').get(SESSION_ID)
      ).toMatchObject({ count: 0 });
    }
    {
      const db = databaseThrough();
      insertSession(db, '/d0');
      const store = new RuntimeStore(db as unknown as RuntimeDatabase);
      const reservation = randomUUID();
      expect(move(store, reservation, '/d0', '/d1')).toBe(true);
      expect(store.completeMove(SESSION_ID, reservation, '/d0', '/d1')).toBe(true);
    }
    {
      const db = databaseThrough(4);
      applyMoveAttribution(db);
      insertSession(db, '/d0');
      const store = new RuntimeStore(db as unknown as RuntimeDatabase);
      const reservation = randomUUID();
      expect(move(store, reservation, '/d0', '/d1')).toBe(true);
      expect(store.completeMove(SESSION_ID, reservation, '/d0', '/d1')).toBe(true);
    }
  });

  it('never regresses an applied permission receipt and fences one dispatch', () => {
    const db = databaseThrough();
    insertSession(db, '/d0');
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    const now = '2026-11-13T00:00:00.000Z';
    const operationId = randomUUID();
    expect(
      store.tryBeginPermissionOperation({
        operationId,
        requestHash: 'permission-hash',
        nativeSessionId: SESSION_ID,
        runtimeId: '11111111-1111-4111-8111-111111111111',
        expectedRevision: 'perm_sha256:old',
        targetRules: [],
        now
      })
    ).toMatchObject({ status: 'accepted' });
    expect(
      store.beginPermissionDispatch({
        operationId,
        nativeSessionId: SESSION_ID,
        senderProcessId: 'sender',
        targetRulesJson: '[]',
        now
      })
    ).toBe(true);
    expect(
      store.beginPermissionDispatch({
        operationId,
        nativeSessionId: SESSION_ID,
        senderProcessId: 'sender-2',
        targetRulesJson: '[]',
        now
      })
    ).toBe(false);
    expect(store.setPermissionOperationReceipt(operationId, 'applied', '{"status":"applied"}', now)).toBe(true);
    expect(store.setPermissionOperationReceipt(operationId, 'unknown', '{"status":"unknown"}', now)).toBe(false);
    expect(store.getPermissionOperation(operationId)).toMatchObject({
      status: 'applied',
      phase: 'done'
    });
  });

  it('holds exclusive session claims and never rewrites a terminal execution', () => {
    const db = databaseThrough();
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    const now = '2026-11-13T00:00:00.000Z';
    expect(store.tryClaimSession(SESSION_ID, 'move-1', 'move', now)).toBe(true);
    expect(store.tryClaimSession(SESSION_ID, 'move-2', 'move', now)).toBe(false);
    expect(store.releaseSessionClaim(SESSION_ID, 'move-1')).toBe(true);
    expect(store.tryClaimSession(SESSION_ID, 'move-2', 'move', now)).toBe(true);

    const executionId = randomUUID();
    const operationId = randomUUID();
    const claim = store.tryClaimExecution({
      operationId,
      requestHash: 'hash',
      executionId,
      runtimeId: '11111111-1111-4111-8111-111111111111',
      scopeId: '22222222-2222-4222-8222-222222222222',
      requestedModel: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
      maxActivePerRuntime: 1,
      now
    });
    expect(claim.status).toBe('accepted');
    expect(store.finishExecution(executionId, 'succeeded', 'test', now)).toBe(true);
    store.updateExecutionState(executionId, 'unknown', 'late_error', now);
    expect(store.getExecution(executionId)).toMatchObject({
      state: 'succeeded',
      claimActive: false
    });
  });

  it('adds nullable move attribution without inferring old rows', () => {
    const moveIndex = runtimeMigrations.findIndex((item) => item.id === '0011-runtime-move-attribution');
    const db = databaseThrough(moveIndex);
    insertSession(db, '/old');
    db.prepare(
      `INSERT INTO runtime_session_moves
       (native_session_id, runtime_id, scope_id, from_directory, target_directory,
        reservation_id, state, requested_at, updated_at)
       VALUES (?, ?, ?, '/old', '/new', 'old-reservation', 'pending', ?, ?)`
    ).run(
      SESSION_ID,
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
      '2026-11-12T00:00:00.000Z',
      '2026-11-12T00:00:00.000Z'
    );
    applyMoveAttribution(db);
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    expect(store.getPendingMove(SESSION_ID)?.attemptId).toBeUndefined();
    expect(store.getMoveReceipt(SESSION_ID)).toBeUndefined();

    const attemptId = randomUUID();
    const reservationId = randomUUID();
    expect(
      store.tryReserveMove({
        nativeSessionId: SESSION_ID,
        runtimeId: '11111111-1111-4111-8111-111111111111',
        scopeId: '22222222-2222-4222-8222-222222222222',
        fromDirectory: '/old',
        targetDirectory: '/new',
        reservationId,
        attemptId,
        state: 'pending',
        requestedAt: '2026-11-12T00:00:00.000Z',
        updatedAt: '2026-11-12T00:00:00.000Z'
      })
    ).toBe(false);
    expect(store.getPendingMove(SESSION_ID)?.attemptId).toBeUndefined();
  });

  it('refuses unsupported cross-cwd move in OarNativeSessionService without OAR session I/O', async () => {
    const root = temporaryDirectory('workbench-move-unsupported-');
    const oldDir = workspace(root, 'old');
    const newDir = workspace(root, 'new');
    try {
      for (const kind of ['opencode', 'pi', 'dsh'] as const) {
        const db = databaseThrough();
        insertSession(db, oldDir);
        const store = new RuntimeStore(db as unknown as RuntimeDatabase);
        store.createInstallation({
          runtimeId: '11111111-1111-4111-8111-111111111111',
          kind,
          executablePath: `/tmp/fake-${kind}-oar`,
          version: 'v2.4.3',
          capabilities: {
            session: { status: 'supported', reasonCode: 'oar_session', constraints: {} },
            execution: { status: 'supported', reasonCode: 'oar_session', constraints: {} },
            move: {
              status: 'unsupported',
              reasonCode: 'oar_resume_cwd_unsupported',
              constraints: {}
            }
          },
          registeredAt: '2026-11-12T00:00:00.000Z'
        });
        const harness = createScriptedOarAdapter();
        const service = new OarNativeSessionService({
          store,
          dataRoot: path.join(root, 'runtime'),
          secretReader: {
            async read(_context, credentialId) {
              return { credentialId, version: 1, value: 'fixture' };
            }
          },
          authorizer: new LocalOwnerRuntimeAuthorizer(),
          oarAdapter: harness.adapter
        });
        await expect(
          service.verifyMove({
            reference: {
              runtimeId: '11111111-1111-4111-8111-111111111111',
              sessionId: SESSION_ID
            },
            attemptId: randomUUID(),
            fromDirectory: oldDir,
            targetDirectory: newDir
          })
        ).resolves.toEqual({
          status: 'rejected',
          reasonCode: 'session_move_not_confirmed'
        });
        await expect(
          service.moveSessionForAttempt(SESSION_ID, newDir, randomUUID())
        ).resolves.toEqual({
          status: 'refused',
          reasonCode: 'oar_resume_cwd_unsupported'
        });
        expect(harness.openedSessions).toHaveLength(0);
        expect(
          db.prepare('SELECT COUNT(*) AS count FROM runtime_session_moves').get()
        ).toEqual({ count: 0 });
        expect(
          db
            .prepare(
              'SELECT directory, last_move_receipt_json FROM runtime_sessions WHERE native_session_id = ?'
            )
            .get(SESSION_ID)
        ).toEqual({ directory: oldDir, last_move_receipt_json: null });
        await service.dispose();
        db.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });


  it('survives close/reopen and supersedes the receipt with a new reservation', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-move-store-'));
    const file = path.join(directory, 'runtime.sqlite3');
    try {
      let db = databaseThrough(runtimeMigrations.length, file);
      insertSession(db, '/old');
      let store = new RuntimeStore(db as unknown as RuntimeDatabase);
      const attemptA = randomUUID();
      const reservationA = randomUUID();
      expect(
        store.tryReserveMove({
          nativeSessionId: SESSION_ID,
          runtimeId: '11111111-1111-4111-8111-111111111111',
          scopeId: '22222222-2222-4222-8222-222222222222',
          fromDirectory: '/old',
          targetDirectory: '/new',
          reservationId: reservationA,
          attemptId: attemptA,
          state: 'pending',
          requestedAt: '2026-11-12T00:00:00.000Z',
          updatedAt: '2026-11-12T00:00:00.000Z'
        })
      ).toBe(true);
      db.close();

      db = new Database(file);
      store = new RuntimeStore(db as unknown as RuntimeDatabase);
      expect(store.getPendingMove(SESSION_ID)).toMatchObject({
        reservationId: reservationA,
        attemptId: attemptA,
        targetDirectory: '/new'
      });
      expect(
        store.completeMove(SESSION_ID, reservationA, '/old', '/new', {
          attemptId: attemptA,
          reservationId: reservationA,
          fromDirectory: '/old',
          targetDirectory: '/new',
          completedAt: '2026-11-12T00:00:01.000Z'
        })
      ).toBe(true);
      db.close();

      db = new Database(file);
      store = new RuntimeStore(db as unknown as RuntimeDatabase);
      expect(store.getMoveReceipt(SESSION_ID)).toEqual({
        attemptId: attemptA,
        reservationId: reservationA,
        fromDirectory: '/old',
        targetDirectory: '/new',
        completedAt: '2026-11-12T00:00:01.000Z'
      });
      const attemptB = randomUUID();
      expect(
        store.tryReserveMove({
          nativeSessionId: SESSION_ID,
          runtimeId: '11111111-1111-4111-8111-111111111111',
          scopeId: '22222222-2222-4222-8222-222222222222',
          fromDirectory: '/new',
          targetDirectory: '/newer',
          reservationId: randomUUID(),
          attemptId: attemptB,
          state: 'pending',
          requestedAt: '2026-11-12T00:00:02.000Z',
          updatedAt: '2026-11-12T00:00:02.000Z'
        })
      ).toBe(true);
      expect(store.getMoveReceipt(SESSION_ID)).toBeUndefined();
      expect(store.getPendingMove(SESSION_ID)?.attemptId).toBe(attemptB);
      db.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('atomically reopens an admitted busy retry with its provisional receipt and claim', () => {
    const db = databaseThrough();
    insertSession(db, '/d0');
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    const now = '2026-11-28T00:00:00.000Z';
    const operation = randomUUID();
    const execution = randomUUID();
    const runtimeId = '11111111-1111-4111-8111-111111111111';
    const scopeId = '22222222-2222-4222-8222-222222222222';
    const nativeSessionRef = { runtimeId, sessionId: SESSION_ID };
    const busy = {
      contractVersion: 'workbench.v1',
      operationId: operation,
      status: 'busy',
      executionId: execution,
      reasonCode: 'session_busy',
      nativeSessionRef
    };
    const provisional = {
      contractVersion: 'workbench.v1',
      operationId: operation,
      status: 'unknown',
      executionId: execution,
      reasonCode: 'operation_retry_pending',
      nativeSessionRef
    };
    db.prepare(
      `INSERT INTO runtime_operations
       (operation_id, request_hash, status, receipt_json, created_at, updated_at)
       VALUES (?, 'same-hash', 'busy', ?, ?, ?)`
    ).run(operation, JSON.stringify(busy), now, now);
    db.prepare(
      `INSERT INTO runtime_executions
       (execution_id, operation_id, runtime_id, scope_id, native_session_id, preparation_id,
        state, reason_code, requested_model_json, claim_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, 'failed', 'session_busy', '{}', 0, ?, ?)`
    ).run(execution, operation, runtimeId, scopeId, SESSION_ID, now, now);

    expect(
      store.tryReopenExecution({
        executionId: execution,
        runtimeId,
        nativeSessionId: SESSION_ID,
        maxActivePerRuntime: 4,
        now,
        operationId: operation,
        requestHash: 'same-hash',
        expectedOperationReceiptJson: JSON.stringify(busy),
        provisionalReceipt: provisional
      })
    ).toEqual({ status: 'reopened' });
    expect(store.getOperation(operation)).toMatchObject({
      status: 'preparing',
      receiptJson: JSON.stringify(provisional)
    });
    expect(store.getExecution(execution)).toMatchObject({
      state: 'preparing',
      claimActive: true
    });
    expect(
      db.prepare('SELECT claim_id, kind FROM runtime_session_claims WHERE native_session_id = ?').get(SESSION_ID)
    ).toMatchObject({ claim_id: execution, kind: 'execution' });
  });

  it('does not reopen a stale busy operation after exact missing commits', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-busy-reopen-'));
    const file = path.join(directory, 'runtime.sqlite3');
    const a = databaseThrough(runtimeMigrations.length, file);
    const b = new Database(file);
    try {
      const now = '2026-11-28T00:00:00.000Z';
      const operation = randomUUID();
      const execution = randomUUID();
      const runtimeId = '11111111-1111-4111-8111-111111111111';
      const scopeId = '22222222-2222-4222-8222-222222222222';
      insertSession(a, '/d0');
      const nativeSessionRef = { runtimeId, sessionId: SESSION_ID };
      const busy = {
        contractVersion: 'workbench.v1',
        operationId: operation,
        status: 'busy',
        executionId: execution,
        reasonCode: 'session_busy',
        nativeSessionRef
      };
      const provisional = {
        contractVersion: 'workbench.v1',
        operationId: operation,
        status: 'unknown',
        executionId: execution,
        reasonCode: 'operation_retry_pending',
        nativeSessionRef
      };
      const rejected = {
        contractVersion: 'workbench.v1',
        operationId: operation,
        status: 'rejected',
        executionId: execution,
        reasonCode: 'session_resume_not_found',
        nativeSessionRef
      };
      a.prepare(
        `INSERT INTO runtime_operations
         (operation_id, request_hash, status, receipt_json, created_at, updated_at)
         VALUES (?, 'same-hash', 'busy', ?, ?, ?)`
      ).run(operation, JSON.stringify(busy), now, now);
      a.prepare(
        `INSERT INTO runtime_executions
         (execution_id, operation_id, runtime_id, scope_id, native_session_id, preparation_id,
          state, reason_code, requested_model_json, claim_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, 'failed', 'session_busy', '{}', 0, ?, ?)`
      ).run(execution, operation, runtimeId, scopeId, SESSION_ID, now, now);

      const storeA = new RuntimeStore(a as unknown as RuntimeDatabase);
      const storeB = new RuntimeStore(b as unknown as RuntimeDatabase);
      const staleBusy = storeB.getOperation(operation);
      expect(staleBusy?.receiptJson).toBe(JSON.stringify(busy));

      // A's legitimate retry reaches the existing G1 settlement state.
      a.prepare(
        `UPDATE runtime_executions
         SET state = 'preparing', reason_code = NULL, claim_active = 1, updated_at = ?
         WHERE execution_id = ?`
      ).run(now, execution);
      a.prepare(
        `INSERT INTO runtime_session_claims
         (native_session_id, claim_id, kind, created_at) VALUES (?, ?, 'execution', ?)`
      ).run(SESSION_ID, execution, now);
      a.prepare(
        `UPDATE runtime_operations
         SET status = 'preparing', receipt_json = ?, updated_at = ? WHERE operation_id = ?`
      ).run(JSON.stringify(provisional), now, operation);
      expect(
        storeA.settlePrePromptSessionMissing({
          executionId: execution,
          operationId: operation,
          runtimeId,
          scopeId,
          nativeSessionId: SESSION_ID,
          workspaceDirectory: '/d0',
          expectedSessionPreparationId: '33333333-3333-4333-8333-333333333333',
          expectedSessionSnapshotHash: 'snapshot',
          expectedSessionAuthSource: undefined,
          receipt: rejected,
          now
        })
      ).toBe(true);
      expect(storeA.getOperation(operation)?.receiptJson).toBe(JSON.stringify(rejected));

      // B resumes with the old busy observation; it must not reopen or write a
      // provisional receipt, and must return the committed rejection.
      const reopened = storeB.tryReopenExecution({
        executionId: execution,
        runtimeId,
        nativeSessionId: SESSION_ID,
        maxActivePerRuntime: 4,
        now,
        operationId: operation,
        requestHash: 'same-hash',
        expectedOperationReceiptJson: staleBusy!.receiptJson,
        provisionalReceipt: provisional
      });
      expect(reopened).toMatchObject({
        status: 'not_reopenable',
        operation: { operationId: operation, status: 'failed' }
      });
      expect(storeB.getOperation(operation)?.receiptJson).toBe(JSON.stringify(rejected));
      expect(storeB.getExecution(execution)).toMatchObject({
        state: 'failed',
        claimActive: false
      });
      expect(storeB.getExecution(execution)?.nativeInputId).toBeUndefined();
      expect(
        b.prepare('SELECT * FROM runtime_session_claims WHERE native_session_id = ?').get(SESSION_ID)
      ).toBeUndefined();
    } finally {
      a.close();
      b.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

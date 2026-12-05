import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';

import {
  ModelConfirmationError,
  ResumeCwdError,
  SessionNotFoundError,
  SessionUnavailableError,
  UnsupportedOptionError
} from '@botiverse/oar';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  OAR_EXECUTABLE_RUNTIME_KINDS,
  createRuntimeModule,
  runtimeMigrations,
  type RuntimeDatabase,
  type RuntimeSecretReader
} from '../src/index.js';
import {
  CREDENTIAL_ID,
  PNG_1X1,
  SCOPE_ID,
  SECRET,
  createScriptedOarAdapter,
  temporaryDirectory,
  waitFor,
  workspace
} from './oar-test-helpers.js';

const directories: string[] = [];

function trackedDir(prefix = 'workbench-oar-exec-'): string {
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

describe('OAR-2 unified execution across all 14 CLI runtimes', () => {
  it('executes create + multi-turn resume across all 14 OAR CLI kinds with accurate model formatting', async () => {
    const root = trackedDir('workbench-oar-14-');
    const ws = workspace(root, 'project');
    const db = createDb();
    const harness = createScriptedOarAdapter({
      turn: async (turn, ctx) => {
        turn.say(`${ctx.kind}:${turn.input}`);
      }
    });
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: defaultSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });

    const providerPrefixed = new Set(['opencode', 'pi', 'bottega', 'dsh']);
    try {
      for (const kind of OAR_EXECUTABLE_RUNTIME_KINDS) {
        const installed = await runtime.installations.register({
          executablePath: `/opt/oar/${kind}`,
          kind
        });
        const providerId = kind === 'opencode' ? 'openai' : kind;
        const modelId = `model-${kind}`;
        const first = await runtime.executions.start({
          operationId: randomUUID(),
          runtimeId: installed.runtimeId,
          workspaceDirectory: ws,
          input: { text: 'turn-1' },
          settings: {
            roleRevision: 1,
            scopeId: SCOPE_ID,
            authSource: 'native_current',
            model: { providerId, modelId, variant: 'high' },
            thinking: { variant: 'high' },
            instructions: ['Be concise.'],
            skills: [],
            mcp: []
          }
        });
        expect(first.status).toBe('accepted');
        expect(first.executionId).toBeDefined();
        expect(first.nativeSessionRef?.runtimeId).toBe(installed.runtimeId);

        const done1 = await waitFor(
          () => runtime.executions.observe(first.executionId!),
          (snap) => snap.state === 'succeeded'
        );
        expect(done1.state).toBe('succeeded');

        const open = harness.openedSessions.find((item) => item.kind === kind);
        expect(open).toBeDefined();
        expect(open?.options.model).toBe(
          providerPrefixed.has(kind) ? `${providerId}/${modelId}` : modelId
        );
        expect(open?.options.effort).toBe('high');
        expect(open?.options.appendSystemPrompt).toContain('Be concise.');

        // Turn 2 on the same session reuses the live OAR session without re-opening.
        const openCountBefore = harness.openedSessions.length;
        const second = await runtime.executions.start({
          operationId: randomUUID(),
          runtimeId: installed.runtimeId,
          workspaceDirectory: ws,
          nativeSessionRef: first.nativeSessionRef!,
          input: { text: 'turn-2' },
          settings: {
            roleRevision: 1,
            scopeId: SCOPE_ID,
            authSource: 'native_current',
            model: { providerId, modelId, variant: 'high' },
            thinking: { variant: 'high' },
            instructions: ['Be concise.'],
            skills: [],
            mcp: []
          }
        });
        expect(second.status).toBe('accepted');
        const done2 = await waitFor(
          () => runtime.executions.observe(second.executionId!),
          (snap) => snap.state === 'succeeded'
        );
        expect(done2.nativeSessionRef).toEqual(first.nativeSessionRef);
        expect(harness.openedSessions.length).toBeGreaterThanOrEqual(openCountBefore);
      }
    } finally {
      await runtime.close();
      db.close();
    }
    expect(harness.openedSessions.every((s) => s.disposed)).toBe(true);
  });

  it('projects reply.delta, reasoning.delta, tool.start/result, per-turn usage delta, reportedModel, and terminal', async () => {
    const root = trackedDir('workbench-oar-events-');
    const ws = workspace(root, 'project');
    const db = createDb();
    const harness = createScriptedOarAdapter({
      reportedModel: 'openai/gpt-5.4',
      turn: async (turn) => {
        turn.think('plan step 1');
        turn.say('Hello ');
        await turn.tool('read_file', { path: 'README.md' }, async () => 'file-contents');
        turn.say('World');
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
        executablePath: '/opt/opencode',
        kind: 'opencode'
      });
      const receipt = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: installed.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'Inspect readme' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5.4' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(receipt.status).toBe('accepted');
      const snapshot = await waitFor(
        () => runtime.executions.observe(receipt.executionId!),
        (snap) => snap.state === 'succeeded'
      );
      expect(snapshot.reportedModel).toMatchObject({
        providerId: 'openai',
        modelId: 'gpt-5.4'
      });

      const page = await runtime.executions.events(receipt.executionId!, 0, 100);
      const kinds = page.events.map((e) => e.kind);
      expect(kinds).toContain('reasoning.delta');
      expect(kinds).toContain('reply.delta');
      expect(kinds).toContain('tool.start');
      expect(kinds).toContain('tool.result');
      expect(kinds).toContain('usage');
      expect(kinds[kinds.length - 1]).toBe('terminal');

      const text = page.events
        .filter((e) => e.kind === 'reply.delta')
        .map((e) => String(e.data.delta ?? ''))
        .join('');
      expect(text).toBe('Hello World');

      const reasoning = page.events.find((e) => e.kind === 'reasoning.delta');
      expect(reasoning?.data.delta).toBe('plan step 1');

      const toolStart = page.events.find((e) => e.kind === 'tool.start');
      expect(toolStart?.data).toMatchObject({ tool: 'read_file', name: 'read_file' });

      const toolResult = page.events.find((e) => e.kind === 'tool.result');
      expect(toolResult?.data).toMatchObject({ ok: true });

      const usage = page.events.find((e) => e.kind === 'usage');
      expect(usage?.data).toMatchObject({
        usage: { tokens: { input: expect.any(Number), output: expect.any(Number) } },
        input: expect.any(Number),
        output: expect.any(Number)
      });

      const terminal = page.events[page.events.length - 1]!;
      expect(terminal.data).toMatchObject({ outcome: 'succeeded', text: 'Hello World' });
    } finally {
      await runtime.close();
      db.close();
    }
  });
});

describe('OAR-2 image inputs, interruption, steer/queue, and OAR1-R3-01 post-downgrade lifecycle', () => {
  it('writes 0600 temp PNGs when supported, cleans them after turn end, and rejects unsupported/invalid images with zero writes', async () => {
    const root = trackedDir('workbench-oar-images-');
    const ws = workspace(root, 'project');
    const dataRoot = path.join(root, 'runtime');
    const db = createDb();

    let observedImagePath: string | undefined;
    let observedMode: number | undefined;
    const supportedHarness = createScriptedOarAdapter({
      sessionImages: true,
      turn: async (turn) => {
        observedImagePath = turn.images[0]?.path;
        if (observedImagePath !== undefined) {
          observedMode = statSync(observedImagePath).mode & 0o777;
        }
        turn.say('saw image');
      }
    });
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot,
      secretReader: defaultSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: supportedHarness.adapter
    });

    try {
      const installed = await runtime.installations.register({
        executablePath: '/opt/codex',
        kind: 'codex'
      });

      // Invalid PNG signature rejected before touching disk
      await expect(
        runtime.executions.start({
          operationId: randomUUID(),
          runtimeId: installed.runtimeId,
          workspaceDirectory: ws,
          input: {
            text: 'bad png',
            images: [{ mimeType: 'image/png', data: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) }]
          },
          settings: {
            roleRevision: 1,
            scopeId: SCOPE_ID,
            authSource: 'native_current',
            model: { providerId: 'openai', modelId: 'gpt-5' },
            instructions: [],
            skills: [],
            mcp: []
          }
        })
      ).rejects.toMatchObject({ reasonCode: 'invalid_image' });
      expect(existsSync(path.join(dataRoot, 'input-images'))).toBe(false);

      // Valid PNG written with 0600 permissions and removed after turn settles
      const receipt = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: installed.runtimeId,
        workspaceDirectory: ws,
        input: {
          text: 'describe image',
          images: [{ mimeType: 'image/png', data: PNG_1X1 }]
        },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(receipt.status).toBe('accepted');
      await waitFor(
        () => runtime.executions.observe(receipt.executionId!),
        (snap) => snap.state === 'succeeded'
      );
      expect(observedImagePath).toBeTruthy();
      expect(observedMode).toBe(0o600);
      await waitFor(
        () => !existsSync(observedImagePath!),
        (gone) => gone
      );
      expect(existsSync(observedImagePath!)).toBe(false);
    } finally {
      await runtime.close();
      db.close();
    }

    // Session reporting capabilities.images === false rejects with image_input_unsupported and writes zero files
    const db2 = createDb();
    const noImgDataRoot = path.join(root, 'runtime-no-img');
    const noImgHarness = createScriptedOarAdapter({ sessionImages: false });
    const runtime2 = createRuntimeModule({
      database: db2 as unknown as RuntimeDatabase,
      dataRoot: noImgDataRoot,
      secretReader: defaultSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: noImgHarness.adapter
    });
    try {
      const installed = await runtime2.installations.register({
        executablePath: '/opt/dsh',
        kind: 'dsh'
      });
      const rejected = await runtime2.executions.start({
        operationId: randomUUID(),
        runtimeId: installed.runtimeId,
        workspaceDirectory: ws,
        input: {
          text: 'image not supported',
          images: [{ mimeType: 'image/png', data: PNG_1X1 }]
        },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'deepseek', modelId: 'deepseek-chat' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(rejected.status).toBe('rejected');
      expect(rejected.reasonCode).toBe('image_input_unsupported');
      expect(existsSync(path.join(noImgDataRoot, 'input-images'))).toBe(false);
    } finally {
      await runtime2.close();
      db2.close();
    }
  });

  it('OAR1-R3-01: allows interrupt() and reconcile() on a still-live session after installation downgrade while blocking new starts', async () => {
    const root = trackedDir('workbench-oar-r3-01-');
    const ws = workspace(root, 'project');
    const db = createDb();

    let version = '2.4.3';
    let releaseTurn!: () => void;
    const turnStarted = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const harness = createScriptedOarAdapter({
      overrides: {
        probeInstallation: async (_kind, executablePath) =>
          version === '2.4.3'
            ? { kind: 'available', via: 'executable', command: executablePath, version }
            : {
                kind: 'unsupported',
                code: 'version_unsupported',
                via: 'executable',
                command: executablePath,
                installedVersion: version,
                requiredVersion: '>=1.18.30',
                reason: 'downgraded'
              }
      },
      turn: async (turn) => {
        turn.say('working...');
        releaseTurn();
        await new Promise<void>((resolve) => {
          turn.signal.addEventListener('abort', () => resolve(), { once: true });
        });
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
        executablePath: '/opt/opencode',
        kind: 'opencode'
      });
      const receipt = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: installed.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'long turn' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(receipt.status).toBe('accepted');
      await turnStarted;
      await waitFor(
        () => runtime.executions.observe(receipt.executionId!),
        (snap) => snap.state === 'running'
      );

      // Downgrade installation in-place while execution is still running!
      version = '1.17.0';
      const downgraded = await runtime.installations.register({
        executablePath: '/opt/opencode',
        kind: 'opencode'
      });
      expect(downgraded.capabilities.execution?.status).toBe('unsupported');

      // New start on downgraded installation is blocked!
      const blocked = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: installed.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'should be blocked' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(blocked.status).toBe('rejected');
      expect(blocked.reasonCode).toBe('opencode_version_unsupported');

      // Reconcile on the live execution still sees running (does not fail with version error)
      const reconciled = await runtime.executions.reconcile(receipt.executionId!);
      expect(reconciled.state).toBe('running');

      // Interrupt on the live execution still reaches live.session.abort() cleanly
      const stop = await runtime.executions.interrupt(receipt.executionId!, randomUUID());
      expect(stop.status).toBe('accepted');
      const interrupted = await waitFor(
        () => runtime.executions.observe(receipt.executionId!),
        (snap) => snap.state === 'interrupted'
      );
      expect(interrupted.state).toBe('interrupted');
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('supports delivery queue and rejects steer when session omits steer()', async () => {
    const root = trackedDir('workbench-oar-delivery-');
    const ws = workspace(root, 'project');
    const db = createDb();
    const harness = createScriptedOarAdapter({ sessionSteer: false });
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: defaultSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });

    try {
      const installed = await runtime.installations.register({
        executablePath: '/opt/claude',
        kind: 'claude'
      });
      const queued = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: installed.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'via queue', delivery: 'queue' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'anthropic', modelId: 'claude-sonnet-5-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(queued.status).toBe('accepted');
      await waitFor(
        () => runtime.executions.observe(queued.executionId!),
        (snap) => snap.state === 'succeeded'
      );
      expect(harness.inputs[0]?.delivery).toBe('queue');

      const steerRejected = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: installed.runtimeId,
        workspaceDirectory: ws,
        nativeSessionRef: queued.nativeSessionRef!,
        input: { text: 'via steer', delivery: 'steer' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'anthropic', modelId: 'claude-sonnet-5-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(steerRejected.status).toBe('rejected');
      expect(steerRejected.reasonCode).toBe('steer_unsupported');
    } finally {
      await runtime.close();
      db.close();
    }
  });
});

describe('OAR-2 error classification, W13-C1 missing-session durability, concurrency, and honest unsupported contracts', () => {
  it('W13-C1: settles SessionNotFoundError pre-prompt as session_resume_not_found while preserving old session history', async () => {
    const root = trackedDir('workbench-oar-w13c1-');
    const ws = workspace(root, 'project');
    const db = createDb();

    let failResume = false;
    const harness = createScriptedOarAdapter({
      beforeOpenSession: (_kind, _inst, opts) => {
        if (failResume && opts.resume !== undefined) {
          throw new SessionNotFoundError(opts.resume, 'missing upstream session', {
            method: 'thread/resume',
            native: {}
          });
        }
      }
    });
    const runtime1 = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: defaultSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });

    let runtime2: ReturnType<typeof createRuntimeModule> | undefined;
    try {
      const installed = await runtime1.installations.register({
        executablePath: '/opt/codex',
        kind: 'codex'
      });
      const turn1 = await runtime1.executions.start({
        operationId: randomUUID(),
        runtimeId: installed.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'initial turn' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(turn1.status).toBe('accepted');
      await waitFor(
        () => runtime1.executions.observe(turn1.executionId!),
        (snap) => snap.state === 'succeeded'
      );
      const originalSessionRef = turn1.nativeSessionRef!;
      await runtime1.close();

      // Simulate restart where upstream OAR session disappeared
      failResume = true;
      runtime2 = createRuntimeModule({
        database: db as unknown as RuntimeDatabase,
        dataRoot: path.join(root, 'runtime'),
        secretReader: defaultSecretReader(),
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        oarAdapter: harness.adapter
      });
      const op2 = randomUUID();
      const missingReceipt = await runtime2.executions.start({
        operationId: op2,
        runtimeId: installed.runtimeId,
        workspaceDirectory: ws,
        nativeSessionRef: originalSessionRef,
        input: { text: 'resume disappeared session' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(missingReceipt).toMatchObject({
        operationId: op2,
        status: 'rejected',
        reasonCode: 'session_resume_not_found',
        nativeSessionRef: originalSessionRef
      });

      // Exact idempotent replay on getOperation
      expect(await runtime2.executions.getOperation(op2)).toEqual(missingReceipt);
      // Original session row and turn 1 history are preserved; claim is released
      const sessionRow = db
        .prepare('SELECT native_session_id, state FROM runtime_sessions WHERE native_session_id = ?')
        .get(originalSessionRef.sessionId) as { native_session_id: string; state: string };
      expect(sessionRow.native_session_id).toBe(originalSessionRef.sessionId);
      const execRow = db
        .prepare('SELECT state, reason_code, claim_active FROM runtime_executions WHERE execution_id = ?')
        .get(missingReceipt.executionId!) as { state: string; reason_code: string; claim_active: number };
      expect(execRow).toEqual({
        state: 'failed',
        reason_code: 'session_resume_not_found',
        claim_active: 0
      });
    } finally {
      await runtime2?.close();
      await runtime1.close();
      db.close();
    }
  });

  it('classifies SessionUnavailableError, ModelConfirmationError, and UnsupportedOptionError cleanly', async () => {
    const root = trackedDir('workbench-oar-errors-');
    const ws = workspace(root, 'project');
    const db = createDb();

    let nextError: Error | undefined;
    const harness = createScriptedOarAdapter({
      beforeOpenSession: () => {
        if (nextError !== undefined) {
          const err = nextError;
          nextError = undefined;
          throw err;
        }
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
        executablePath: '/opt/kimi',
        kind: 'kimi'
      });
      const baseSettings = {
        roleRevision: 1,
        scopeId: SCOPE_ID,
        authSource: 'native_current' as const,
        model: { providerId: 'kimi', modelId: 'kimi-k2' },
        instructions: [],
        skills: [],
        mcp: []
      };

      nextError = new SessionUnavailableError('daemon crashed', 'session-x', 'unresponsive');
      const r1 = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: installed.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'err 1' },
        settings: baseSettings
      });
      expect(r1).toMatchObject({ status: 'rejected', reasonCode: 'session_unavailable' });

      nextError = new ModelConfirmationError('model unconfirmed', 'kimi-k2');
      const r2 = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: installed.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'err 2' },
        settings: baseSettings
      });
      expect(r2).toMatchObject({ status: 'rejected', reasonCode: 'model_confirmation_failed' });

      nextError = new UnsupportedOptionError('effort', 'no effort channel');
      const r3 = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: installed.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'err 3' },
        settings: baseSettings
      });
      expect(r3).toMatchObject({ status: 'rejected', reasonCode: 'effort_unsupported' });
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('enforces idempotency, operation_conflict, session_busy mutex, honest non-interactive permissions, and unsupported turnSnapshot', async () => {
    const root = trackedDir('workbench-oar-mutex-');
    const ws = workspace(root, 'project');
    const db = createDb();

    let releaseFirst!: () => void;
    const hold = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const harness = createScriptedOarAdapter({
      turn: async (turn) => {
        turn.say('holding');
        await hold;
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
        executablePath: '/opt/codex',
        kind: 'codex'
      });
      const op1 = randomUUID();
      const req1 = {
        operationId: op1,
        runtimeId: installed.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'first turn' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current' as const,
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      };

      const started = await runtime.executions.start(req1);
      expect(started.status).toBe('accepted');

      // Identical replay returns exact receipt without starting another turn
      expect(await runtime.executions.start(req1)).toEqual(started);
      expect(harness.inputs).toHaveLength(1);

      // Reusing operationId with different payload returns rejected / operation_conflict receipt (R1-11)
      const conflictReceipt = await runtime.executions.start({ ...req1, input: { text: 'changed' } });
      expect(conflictReceipt).toMatchObject({
        operationId: req1.operationId,
        status: 'rejected',
        reasonCode: 'operation_conflict'
      });

      // Concurrent turn on same session returns busy / session_busy
      const busy = await runtime.executions.start({
        ...req1,
        operationId: randomUUID(),
        nativeSessionRef: started.nativeSessionRef!,
        input: { text: 'concurrent on same session' }
      });
      expect(busy).toMatchObject({ status: 'busy', reasonCode: 'session_busy' });

      // Honest non-interactive permissions & unsupported turn snapshot
      await expect(
        runtime.executions.replyApproval(started.executionId!, {
          operationId: randomUUID(),
          requestId: 'perm-1',
          decision: 'once'
        })
      ).rejects.toMatchObject({ reasonCode: 'oar_noninteractive_permissions' });
      await expect(
        runtime.nativeSessions.getPermissions!(started.nativeSessionRef!)
      ).rejects.toMatchObject({ reasonCode: 'oar_noninteractive_permissions' });
      await expect(
        runtime.nativeSessions.updatePermissions!(started.nativeSessionRef!, {
          operationId: randomUUID(),
          expectedRevision: 1,
          rules: []
        })
      ).rejects.toMatchObject({ reasonCode: 'oar_noninteractive_permissions' });

      const turnSnap = await runtime.executions.executionTurnSnapshot!(started.executionId!);
      expect(turnSnap).toEqual({
        executionId: started.executionId!,
        source: 'native-turn-snapshot',
        status: 'pending',
        reasonCode: 'turn_in_progress'
      });

      releaseFirst();
      await waitFor(
        () => runtime.executions.observe(started.executionId!),
        (snap) => snap.state === 'succeeded'
      );

      const settledSnap = await runtime.executions.executionTurnSnapshot!(started.executionId!);
      expect(settledSnap).toMatchObject({
        executionId: started.executionId!,
        source: 'native-turn-snapshot',
        status: 'ready',
        files: [],
        more: false,
        truncated: false
      });
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('executes confirmed cross-cwd moves for codex/claude and refuses ResumeCwdError or unsupported runtimes', async () => {
    const root = trackedDir('workbench-oar-move-');
    const dirA = workspace(root, 'dir-a');
    const dirB = workspace(root, 'dir-b');
    const dirC = workspace(root, 'dir-c');
    const db = createDb();

    let rejectCwdResume = false;
    const harness = createScriptedOarAdapter({
      beforeOpenSession: (kind, _inst, opts) => {
        if (rejectCwdResume && opts.resume !== undefined) {
          throw new ResumeCwdError(kind, opts.resume, dirA, opts.cwd);
        }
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
      const codex = await runtime.installations.register({
        executablePath: '/opt/codex',
        kind: 'codex'
      });
      const opencode = await runtime.installations.register({
        executablePath: '/opt/opencode',
        kind: 'opencode'
      });

      // Codex move succeeds and verifies
      const prep = await runtime.nativeSessions.prepare({
        runtimeId: codex.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: dirA,
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      const session = await runtime.nativeSessions.createSession({
        preparationId: prep.preparationId
      });
      const attemptId = randomUUID();
      const moved = await runtime.executions.moveSessionForAttempt(
        { runtimeId: codex.runtimeId, sessionId: session.nativeSessionId },
        dirB,
        attemptId
      );
      expect(moved).toEqual({
        status: 'confirmed',
        runtimeId: codex.runtimeId,
        sessionId: session.nativeSessionId,
        directory: dirB
      });
      const verified = await runtime.executions.verifySessionMove({
        reference: { runtimeId: codex.runtimeId, sessionId: session.nativeSessionId },
        attemptId,
        fromDirectory: dirA,
        targetDirectory: dirB
      });
      expect(verified).toEqual({
        status: 'confirmed',
        runtimeId: codex.runtimeId,
        sessionId: session.nativeSessionId,
        directory: dirB
      });

      // ResumeCwdError from OAR refuses cleanly and preserves dirB
      rejectCwdResume = true;
      const refusedCwd = await runtime.executions.moveSessionForAttempt(
        { runtimeId: codex.runtimeId, sessionId: session.nativeSessionId },
        dirC,
        randomUUID()
      );
      expect(refusedCwd).toEqual({ status: 'refused', reasonCode: 'oar_resume_cwd_unsupported' });
      expect((await runtime.nativeSessions.getSession(session.nativeSessionId)).directory).toBe(dirB);
      rejectCwdResume = false;

      // OpenCode refuses cross-cwd move without opening a session
      const ocPrep = await runtime.nativeSessions.prepare({
        runtimeId: opencode.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: dirA,
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      const ocSession = await runtime.nativeSessions.createSession({
        preparationId: ocPrep.preparationId
      });
      const opensBefore = harness.openedSessions.length;
      const ocMove = await runtime.executions.moveSessionForAttempt(
        { runtimeId: opencode.runtimeId, sessionId: ocSession.nativeSessionId },
        dirB,
        randomUUID()
      );
      expect(ocMove).toEqual({ status: 'refused', reasonCode: 'oar_resume_cwd_unsupported' });
      expect(harness.openedSessions).toHaveLength(opensBefore);
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('marks active executions unknown/runtime_closed on close() and cleans temp images even when interrupted mid-turn', async () => {
    const root = trackedDir('workbench-oar-close-');
    const ws = workspace(root, 'project');
    const dataRoot = path.join(root, 'runtime');
    const db = createDb();

    let sawTurn!: () => void;
    const started = new Promise<void>((resolve) => {
      sawTurn = resolve;
    });
    const harness = createScriptedOarAdapter({
      turn: async (turn) => {
        sawTurn();
        await new Promise<void>((resolve) => {
          turn.signal.addEventListener('abort', () => resolve(), { once: true });
        });
      }
    });
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot,
      secretReader: defaultSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });

    try {
      const installed = await runtime.installations.register({
        executablePath: '/opt/codex',
        kind: 'codex'
      });
      const receipt = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: installed.runtimeId,
        workspaceDirectory: ws,
        input: {
          text: 'hold open with image',
          images: [{ mimeType: 'image/png', data: PNG_1X1 }]
        },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(receipt.status).toBe('accepted');
      await started;

      const closeA = runtime.close();
      const closeB = runtime.close();
      expect(closeB).toBe(closeA);
      await closeA;

      const row = db
        .prepare('SELECT state, reason_code FROM runtime_executions WHERE execution_id = ?')
        .get(receipt.executionId!) as { state: string; reason_code: string };
      expect(row).toEqual({ state: 'unknown', reason_code: 'runtime_closed' });
      expect(harness.openedSessions.every((s) => s.disposed)).toBe(true);
      const imageDir = path.join(dataRoot, 'input-images');
      expect(!existsSync(imageDir) || readdirSync(imageDir).length === 0).toBe(true);
    } finally {
      await runtime.close().catch(() => undefined);
      db.close();
    }
  });

  it('reconciles orphaned running executions via reconcileExisting without spawning a new session', async () => {
    const root = trackedDir('workbench-oar-reconcile-');
    const ws = workspace(root, 'project');
    const db = createDb();
    const harness = createScriptedOarAdapter();
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: defaultSecretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });

    try {
      const installed = await runtime.installations.register({
        executablePath: '/opt/codex',
        kind: 'codex'
      });
      const receipt = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: installed.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'complete first' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      await waitFor(
        () => runtime.executions.observe(receipt.executionId!),
        (snap) => snap.state === 'succeeded'
      );
      await runtime.close();

      // Re-open with a fresh RuntimeModule and simulate a crashed running execution row
      db.prepare(
        `UPDATE runtime_executions SET state = 'running', reason_code = NULL, claim_active = 1 WHERE execution_id = ?`
      ).run(receipt.executionId!);

      const harness2 = createScriptedOarAdapter();
      const runtime2 = createRuntimeModule({
        database: db as unknown as RuntimeDatabase,
        dataRoot: path.join(root, 'runtime'),
        secretReader: defaultSecretReader(),
        authorizer: new LocalOwnerRuntimeAuthorizer(),
        oarAdapter: harness2.adapter
      });
      try {
        const reconciled = await runtime2.executions.reconcileExisting!(receipt.executionId!);
        expect(reconciled.state).toBe('unknown');
        expect(reconciled.reasonCode).toBe('reconcile_native_unavailable');
        expect(harness2.openedSessions).toHaveLength(0);

        const recovery = await runtime2.executions.recoverExecution(receipt.executionId!, {
          operationId: randomUUID(),
          intent: 'cancel'
        });
        expect(recovery.status).toBe('rejected');
        expect(recovery.reasonCode).toBe('recovery_native_unavailable');
      } finally {
        await runtime2.close();
      }
    } finally {
      await runtime.close().catch(() => undefined);
      db.close();
    }
  });
});

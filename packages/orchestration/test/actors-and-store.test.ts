import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAgentWorkspace, createFakeRuntime } from '@sidera/agent';
import {
  OrchestrationValidationError,
  createFakeActorHost,
  createFsOrchestrationStore,
  createL2ActorHost,
  type ActorStreamEvent,
  type ActorTurnRequest,
  type OrchestrationEvent,
  type OrchestrationRunState
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeRequest(overrides: Partial<ActorTurnRequest> = {}): ActorTurnRequest {
  return {
    runId: 'run-1',
    seatId: 'coder',
    sessionKey: 'seat-coder',
    cwd: '/tmp',
    runtimeId: 'codex',
    prompt: 'hello',
    ...overrides
  };
}

describe('L3-A fs orchestration store adapter', () => {
  it('persists run state, sequenced events, receipts, mailboxes, and channels with 0600 files', async () => {
    const dataDir = makeTempDir('sdr-l3-store-');
    const store = createFsOrchestrationStore({ dataDir });
    const now = new Date().toISOString();
    const state: OrchestrationRunState = {
      runId: 'run-1',
      objective: 'Test store',
      createdAt: now,
      updatedAt: now,
      seats: {},
      tasks: {},
      dispatches: {},
      blackboard: {},
      workspaceLeases: {},
      gates: {},
      channels: {},
      wakeItems: []
    };
    await store.saveRunState('run-1', state);
    expect(await store.loadRunState('run-1')).toEqual(state);
    expect((await store.listRuns()).map((run) => run.runId)).toEqual(['run-1']);

    const event: OrchestrationEvent = {
      seq: 1,
      runId: 'run-1',
      kind: 'test_event',
      type: 'test_event',
      payload: { ok: true },
      timestamp: now
    };
    await store.appendEvent('run-1', event);
    await store.appendEvent('run-1', { ...event, seq: 2 });
    expect((await store.readEvents('run-1')).map((entry) => entry.seq)).toEqual([1, 2]);
    expect((await store.readEvents('run-1', { afterSeq: 1 })).map((entry) => entry.seq)).toEqual([
      2
    ]);

    expect(await store.readReceipt('run-1', 'cmd-1')).toBeNull();
    await store.saveReceipt('run-1', 'cmd-1', { result: 'done' });
    expect(await store.readReceipt('run-1', 'cmd-1')).toEqual({ result: 'done' });

    await store.saveMailbox('run-1', 'coder', [
      {
        messageId: 'm1',
        fromSeatId: 'lead',
        toSeatId: 'coder',
        act: 'request',
        subject: 'Hi',
        body: 'Body',
        requiresReply: true,
        hops: 0,
        conversationId: 'conv-1',
        isHumanOrigin: false,
        status: 'active',
        createdAt: now
      }
    ]);
    expect(await store.loadMailbox('run-1', 'coder')).toHaveLength(1);
    expect(await store.listMailboxSeatIds?.('run-1')).toEqual(['coder']);

    await store.saveChannel('run-1', 'standup', null, [
      {
        channelId: 'standup',
        sequence: 1,
        messageId: 'cm1',
        fromSeatId: 'lead',
        body: 'hello',
        mentions: [],
        isHumanOrigin: false,
        wakeSeatIds: [],
        skippedHeldSeatIds: [],
        createdAt: now
      }
    ]);
    expect(await store.loadChannel('run-1', 'standup')).toHaveLength(1);

    const runDir = store.runDirectory('run-1');
    for (const file of [
      'state.json',
      'events.jsonl',
      'receipts.json',
      path.join('mailboxes', 'coder.json'),
      path.join('channels', 'standup.jsonl')
    ]) {
      const filePath = path.join(runDir, file);
      expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
      expect(path.basename(filePath).endsWith('.tmp')).toBe(false);
    }
    expect(() => store.runDirectory('../escape')).toThrow(OrchestrationValidationError);
    await expect(store.saveRunState('../escape', state)).rejects.toThrow(
      OrchestrationValidationError
    );
    await store.deleteRun('run-1');
    expect(await store.loadRunState('run-1')).toBeNull();
  });
});

describe('L3-A fake actor host adapter', () => {
  it('runs handlers, streams events, records requests, supports barriers, interrupt, and dispose', async () => {
    const host = createFakeActorHost({
      handlers: {
        coder: async (request) => ({
          assistantText: `done: ${request.prompt}`,
          outcome: 'completed'
        })
      },
      defaultHandler: () => ({ assistantText: 'default reply', outcome: 'completed' })
    });

    const streamed: ActorStreamEvent[] = [];
    const result = await host.runTurn(
      makeRequest({
        prompt: 'build it',
        onEvent: (event) => streamed.push(event)
      })
    );
    expect(result).toMatchObject({
      assistantText: 'done: build it',
      outcome: 'completed',
      sessionKey: 'seat-coder'
    });
    expect(host.getRequests()).toHaveLength(1);
    expect(host.getLastRequest('seat-coder')?.prompt).toBe('build it');
    expect(streamed.some((event) => event.kind === 'status')).toBe(true);
    expect(streamed.some((event) => event.kind === 'text_delta')).toBe(true);
    expect(streamed.some((event) => event.kind === 'turn_ended')).toBe(true);

    const fallback = await host.runTurn(makeRequest({ seatId: 'other', prompt: 'x' }));
    expect(fallback.assistantText).toBe('default reply');

    const barrierPromise = host.runTurn(
      makeRequest({ sessionKey: 'seat-barrier', barrierId: 'gate-1', prompt: 'hold' })
    );
    await host.waitForBarrier('gate-1');
    expect(host.getActiveSessionKeys()).toContain('seat-barrier');
    expect(await host.interrupt('seat-barrier')).toEqual({ accepted: true });
    const aborted = await barrierPromise;
    expect(aborted.outcome).toBe('aborted');
    expect(host.getInterruptedSessionKeys()).toContain('seat-barrier');
    expect(await host.interrupt('missing')).toEqual({
      accepted: false,
      reason: 'no_active_session'
    });

    const releasePromise = host.runTurn(
      makeRequest({ sessionKey: 'seat-release', barrierId: 'gate-2', prompt: 'release' })
    );
    await host.waitForBarrier('gate-2');
    expect(host.releaseBarrier('gate-2')).toBe(true);
    expect((await releasePromise).outcome).toBe('completed');

    await host.disposeSession('seat-coder');
    expect(host.getDisposedSessionKeys()).toContain('seat-coder');
    await host.dispose();
    await expect(host.runTurn(makeRequest())).rejects.toThrow(/disposed/i);
  });

  it('returns a failed outcome when a scripted handler throws', async () => {
    const host = createFakeActorHost({
      handlers: {
        coder: () => {
          throw new Error('injected boom');
        }
      }
    });
    const result = await host.runTurn(makeRequest());
    expect(result).toMatchObject({
      assistantText: '',
      outcome: 'failed',
      errorMessage: 'injected boom'
    });
    await host.dispose();
  });
});

describe('L3-A single-file L2 actor host adapter', () => {
  it('mounts per-session MCP servers, briefing prompts, and narrowed permissions and reuses the L2 session', async () => {
    const dataDir = makeTempDir('sdr-l3-l2-actor-');
    const cwd = makeTempDir('sdr-l3-l2-actor-cwd-');
    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: 'first turn', replyText: 'reply one' },
        { matchText: 'second turn', replyText: 'reply two' },
        { matchText: 'barrier turn', replyText: 'never', barrierId: 'l2-gate' }
      ]
    });
    const host = createL2ActorHost({
      dataDir,
      runtime: fakeRuntime,
      handoff: false
    });
    const mcpServer = {
      name: 'sidera_orchestration',
      transport: 'http' as const,
      url: 'http://127.0.0.1:4567/mcp',
      headers: { Authorization: 'Bearer test-token' }
    };
    const streamed: ActorStreamEvent[] = [];
    const first = await host.runTurn(
      makeRequest({
        seatId: 'seat-a',
        sessionKey: 'seat-a-session',
        cwd,
        runtimeId: 'claude',
        prompt: 'first turn',
        appendSystemPrompt: 'Seat briefing for seat A',
        mcpServers: [mcpServer],
        effectivePermissions: {
          mode: 'read-only',
          disallowedTools: ['bash', 'write_file'],
          writablePaths: [cwd]
        },
        onEvent: (event) => streamed.push(event)
      })
    );
    expect(first).toMatchObject({
      assistantText: 'reply one',
      outcome: 'completed',
      sessionKey: 'seat-a-session'
    });
    const opened = fakeRuntime.getLastOpenedSession('claude')!;
    expect(opened.options.instructions?.appendSystemPrompt).toContain('Seat briefing for seat A');
    expect(opened.options.mcp?.servers).toContainEqual(mcpServer);
    expect(opened.options.permissions?.mode).toBe('read-only');
    expect(opened.options.permissions?.disallowedTools).toEqual(
      expect.arrayContaining(['bash', 'write_file'])
    );
    expect(opened.options.permissions?.writablePaths ?? []).toEqual([]);
    expect(streamed.some((event) => event.kind === 'text_delta')).toBe(true);
    expect(streamed.some((event) => event.kind === 'turn_ended')).toBe(true);

    const second = await host.runTurn(
      makeRequest({
        seatId: 'seat-a',
        sessionKey: 'seat-a-session',
        cwd,
        runtimeId: 'claude',
        prompt: 'second turn',
        appendSystemPrompt: 'Seat briefing for seat A',
        mcpServers: [mcpServer],
        effectivePermissions: {
          mode: 'read-only',
          disallowedTools: ['bash', 'write_file'],
          writablePaths: [cwd]
        }
      })
    );
    expect(second).toMatchObject({ assistantText: 'reply two', outcome: 'completed' });
    expect(fakeRuntime.getOpenedSessions().filter((entry) => entry.runtimeId === 'claude')).toHaveLength(1);
    expect(fakeRuntime.getPrompts(opened.sessionId)).toEqual(['first turn', 'second turn']);

    const barrierPromise = host.runTurn(
      makeRequest({
        seatId: 'seat-a',
        sessionKey: 'seat-a-session',
        cwd,
        runtimeId: 'claude',
        prompt: 'barrier turn'
      })
    );
    await fakeRuntime.waitForBarrier('l2-gate');
    expect(await host.interrupt('seat-a-session')).toEqual({ accepted: true });
    fakeRuntime.releaseBarrier('l2-gate');
    const aborted = await barrierPromise;
    expect(aborted.outcome).toBe('aborted');

    await host.disposeSession('seat-a-session');
    expect(host.getSession('seat-a-session')).toBeUndefined();
    await host.dispose();
  });

  it('narrows L2 profile permissions monotonically and remounts when overrides are cleared', async () => {
    const dataDir = makeTempDir('sdr-l3-l2-actor-narrow-');
    const cwd = makeTempDir('sdr-l3-l2-actor-narrow-cwd-');
    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: 'reviewer turn', replyText: 'reviewer reply' },
        { matchText: 'writer turn', replyText: 'writer reply' },
        { matchText: 'override turn', replyText: 'override reply' },
        { matchText: 'cleared turn', replyText: 'cleared reply' }
      ]
    });
    const host = createL2ActorHost({ dataDir, runtime: fakeRuntime, handoff: false });
    host.workspace.profiles.upsertProfile({
      id: 'writer-profile',
      name: 'Writer',
      description: 'Full access with restricted writable path',
      skillSlugs: [],
      mcpServerNames: [],
      preferredRuntimeId: 'claude',
      permissions: { mode: 'full-access', writablePaths: ['/allowed'] }
    });

    const reviewer = await host.runTurn(
      makeRequest({
        seatId: 'reviewer',
        sessionKey: 'reviewer-session',
        cwd,
        runtimeId: 'claude',
        profileId: 'reviewer',
        prompt: 'reviewer turn',
        effectivePermissions: { mode: 'full-access', writablePaths: ['/etc'] }
      })
    );
    expect(reviewer.outcome).toBe('completed');
    const reviewerOpen = fakeRuntime.getLastOpenedSession('claude')!;
    expect(reviewerOpen.options.permissions?.mode).toBe('read-only');
    expect(reviewerOpen.options.permissions?.writablePaths ?? []).toEqual([]);

    const writer = await host.runTurn(
      makeRequest({
        seatId: 'writer',
        sessionKey: 'writer-session',
        cwd,
        runtimeId: 'claude',
        profileId: 'writer-profile',
        prompt: 'writer turn',
        effectivePermissions: {
          mode: 'full-access',
          disallowedTools: ['bash'],
          writablePaths: ['/allowed/sub', '/outside']
        }
      })
    );
    expect(writer.outcome).toBe('completed');
    const writerOpen = fakeRuntime.getLastOpenedSession('claude')!;
    expect(writerOpen.options.permissions?.mode).toBe('full-access');
    expect(writerOpen.options.permissions?.disallowedTools).toContain('bash');
    expect(writerOpen.options.permissions?.writablePaths).toEqual(['/allowed/sub']);

    const mcpServer = {
      name: 'sidera_orchestration',
      transport: 'http' as const,
      url: 'http://127.0.0.1:4568/mcp'
    };
    const overrideTurn = await host.runTurn(
      makeRequest({
        seatId: 'override',
        sessionKey: 'override-session',
        cwd,
        runtimeId: 'claude',
        prompt: 'override turn',
        appendSystemPrompt: 'Temporary seat briefing',
        mcpServers: [mcpServer],
        effectivePermissions: { mode: 'read-only' }
      })
    );
    expect(overrideTurn.outcome).toBe('completed');
    const overrideOpen = fakeRuntime.getLastOpenedSession('claude')!;
    expect(overrideOpen.options.instructions?.appendSystemPrompt).toContain(
      'Temporary seat briefing'
    );
    expect(overrideOpen.options.mcp?.servers).toContainEqual(mcpServer);
    expect(overrideOpen.options.permissions?.mode).toBe('read-only');

    const openedCountBeforeClear = fakeRuntime.getOpenedSessions().length;
    const clearedTurn = await host.runTurn(
      makeRequest({
        seatId: 'override',
        sessionKey: 'override-session',
        cwd,
        runtimeId: 'claude',
        prompt: 'cleared turn'
      })
    );
    expect(clearedTurn.outcome).toBe('completed');
    expect(fakeRuntime.getOpenedSessions().length).toBe(openedCountBeforeClear + 1);
    const clearedOpen = fakeRuntime.getLastOpenedSession('claude')!;
    expect(clearedOpen.options.instructions?.appendSystemPrompt ?? '').not.toContain(
      'Temporary seat briefing'
    );
    expect(clearedOpen.options.mcp?.servers ?? []).not.toContainEqual(mcpServer);
    expect(clearedOpen.options.permissions?.mode).not.toBe('read-only');

    await host.dispose();
  });

  it('switches L2 session when a reused sessionKey moves to a different cwd (worktree transition)', async () => {
    const dataDir = makeTempDir('sdr-l3-l2-actor-cwd-');
    const cwdA = makeTempDir('sdr-l3-l2-actor-cwd-a-');
    const cwdB = makeTempDir('sdr-l3-l2-actor-cwd-b-');
    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: 'cwd one', replyText: 'reply cwd one' },
        { matchText: 'cwd two', replyText: 'reply cwd two' }
      ]
    });
    const host = createL2ActorHost({ dataDir, runtime: fakeRuntime, handoff: false });
    const first = await host.runTurn(
      makeRequest({
        seatId: 'seat-cwd',
        sessionKey: 'seat-cwd-session',
        cwd: cwdA,
        runtimeId: 'claude',
        prompt: 'cwd one'
      })
    );
    const second = await host.runTurn(
      makeRequest({
        seatId: 'seat-cwd',
        sessionKey: 'seat-cwd-session',
        cwd: cwdB,
        runtimeId: 'claude',
        prompt: 'cwd two'
      })
    );
    expect(first.outcome).toBe('completed');
    expect(second.outcome).toBe('completed');
    expect(second.sessionId).not.toBe(first.sessionId);
    const opened = fakeRuntime.getOpenedSessions().filter((entry) => entry.runtimeId === 'claude');
    expect(opened).toHaveLength(2);
    expect(opened[0]?.options.cwd).toBe(path.resolve(cwdA));
    expect(opened[1]?.options.cwd).toBe(path.resolve(cwdB));
    expect(fakeRuntime.getPrompts(opened[1]!.sessionId)).toEqual(['cwd two']);
    await host.dispose();
  });

  it('fails closed with OrchestrationValidationError when the mount plugin cannot fire', async () => {
    const cwd = makeTempDir('sdr-l3-l2-actor-fail-cwd-');
    const externalDataDir = makeTempDir('sdr-l3-l2-actor-ext-');
    const externalRuntime = createFakeRuntime({
      turns: [{ matchText: 'should not run', replyText: 'never' }]
    });
    const externalWorkspace = createAgentWorkspace({
      dataDir: externalDataDir,
      runtime: externalRuntime,
      handoff: false
    });
    const externalHost = createL2ActorHost({ workspace: externalWorkspace });
    await expect(
      externalHost.runTurn(
        makeRequest({
          seatId: 'seat-ext',
          sessionKey: 'seat-ext-session',
          cwd,
          runtimeId: 'claude',
          prompt: 'should not run',
          appendSystemPrompt: 'L3 briefing'
        })
      )
    ).rejects.toThrow(OrchestrationValidationError);
    await externalHost.dispose();
    await externalWorkspace.dispose();

    const hostDataDir = makeTempDir('sdr-l3-l2-actor-profile-');
    const profileRuntime = createFakeRuntime({
      turns: [{ matchText: 'should not run either', replyText: 'never' }]
    });
    const host = createL2ActorHost({ dataDir: hostDataDir, runtime: profileRuntime, handoff: false });
    host.workspace.profiles.upsertProfile({
      id: 'no-mount-profile',
      name: 'No Mount',
      description: 'Excludes the L3 mount plugin',
      skillSlugs: [],
      mcpServerNames: [],
      preferredRuntimeId: 'claude',
      pluginIds: ['compaction']
    });
    await expect(
      host.runTurn(
        makeRequest({
          seatId: 'seat-profile',
          sessionKey: 'seat-profile-session',
          cwd,
          runtimeId: 'claude',
          profileId: 'no-mount-profile',
          prompt: 'should not run either',
          appendSystemPrompt: 'L3 briefing'
        })
      )
    ).rejects.toThrow(OrchestrationValidationError);
    expect(profileRuntime.getOpenedSessions()).toHaveLength(0);
    await host.dispose();
  });
});

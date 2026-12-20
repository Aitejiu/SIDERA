import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentValidationError,
  createAgentWorkspace,
  createFakeRuntime,
  createFsSessionStore,
  type AgentPlugin,
  type AgentSessionEvent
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

describe('L2-A session microkernel, ledger, queue, plugins, and crash recovery', () => {
  it('records multi-turn ledger entries, offloads >4KB tool output to blobs, filters/searches ledger, and replays events', async () => {
    const dataDir = makeTempDir('sdr-l2-sess-');
    const cwd = makeTempDir('sdr-l2-cwd-');
    const bigOutput = 'A'.repeat(5000);
    const fake = createFakeRuntime({
      turns: [
        {
          matchText: 'first',
          replyText: 'Hello turn one',
          toolCalls: [
            {
              callId: 'big-call',
              toolName: 'read_file',
              input: { path: 'a.txt' },
              outputText: bigOutput,
              fileChanges: [{ path: 'src/a.ts', kind: 'modify' }]
            }
          ],
          usage: { inputTokens: 10, outputTokens: 5 },
          contextUsage: { tokens: 15, contextWindow: 1000 }
        },
        {
          matchText: 'second',
          deltas: ['Part ', 'two'],
          usage: { inputTokens: 20, outputTokens: 8 },
          contextUsage: { tokens: 43, contextWindow: 1000 }
        }
      ]
    });
    const workspace = createAgentWorkspace({ dataDir, runtime: fake });
    const session = await workspace.openSession({ cwd, runtimeId: 'claude' });
    const events: AgentSessionEvent[] = [];
    const unsub = session.events((event) => events.push(event));

    const first = await session.send('first question');
    expect(first.turnNumber).toBe(1);
    expect(first.runtimeId).toBe('claude');
    expect(first.assistantText).toBe('Hello turn one');
    expect(first.toolSummaries).toHaveLength(1);
    expect(first.toolSummaries[0]).toMatchObject({
      callId: 'big-call',
      toolName: 'read_file',
      status: 'completed',
      blobId: 'big-call'
    });
    expect(first.toolSummaries[0]!.preview.length).toBeLessThanOrEqual(512);
    expect(first.fileChanges).toEqual([{ path: 'src/a.ts', kind: 'modify' }]);
    expect(first.usage?.total).toEqual({ inputTokens: 10, outputTokens: 5 });
    expect(first.contextUsage).toEqual({ tokens: 15, contextWindow: 1000 });
    expect(await session.readBlob('big-call')).toBe(bigOutput);

    const blobPath = path.join(dataDir, 'sessions', session.id, 'blobs', 'big-call.txt');
    expect(fs.existsSync(blobPath)).toBe(true);
    expect(fs.statSync(blobPath).mode & 0o777).toBe(0o600);

    const second = await session.send('second question');
    expect(second.turnNumber).toBe(2);
    expect(second.assistantText).toBe('Part two');
    expect(second.usage?.total).toEqual({ inputTokens: 30, outputTokens: 13 });
    const firstNativeId = fake.getLastOpenedSession('claude')!.sessionId;
    expect(session.state.turnCount).toBe(2);
    expect(session.state.nativeCursors.claude).toMatchObject({
      runtimeId: 'claude',
      nativeSessionId: firstNativeId,
      cwd: path.resolve(cwd),
      syncedThroughTurn: 2
    });

    const ledger = await session.readLedger();
    expect(ledger.map((entry) => entry.seq)).toEqual([1, 2]);
    expect(ledger.every((entry) => entry.kind === 'turn_completed')).toBe(true);
    expect(ledger[0]).toMatchObject({
      kind: 'turn_completed',
      turnNumber: 1,
      userText: 'first question',
      assistantText: 'Hello turn one'
    });
    expect(await session.readLedger({ fromTurn: 1, toTurn: 1, kinds: ['turn_completed'] })).toHaveLength(1);
    const hits = await session.searchLedger('first question');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.turnNumber).toBe(1);
    expect(hits[0]?.snippet).toContain('first question');

    const statePath = path.join(dataDir, 'sessions', session.id, 'state.json');
    const ledgerPath = path.join(dataDir, 'sessions', session.id, 'ledger.jsonl');
    expect(fs.statSync(statePath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(ledgerPath).mode & 0o777).toBe(0o600);
    const ledgerLines = fs.readFileSync(ledgerPath, 'utf8').trim().split('\n');
    expect(ledgerLines.map((line) => JSON.parse(line).seq)).toEqual([1, 2]);

    const seqs = events.map((event) => event.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(events.some((event) => event.kind === 'turn_started')).toBe(true);
    expect(events.some((event) => event.kind === 'text_delta')).toBe(true);
    expect(events.some((event) => event.kind === 'turn_ended')).toBe(true);
    const replayed: AgentSessionEvent[] = [];
    session.events((event) => replayed.push(event), { afterSeq: 0 })();
    expect(replayed.every((event) => event.seq > 0)).toBe(true);
    unsub();

    const store = createFsSessionStore(dataDir);
    expect(() => store.readLedgerEntries('../escape')).toThrow(AgentValidationError);
    expect(() => store.writeBlob(session.id, '../escape', 'x')).toThrow(AgentValidationError);
    expect(() => store.readBlob('..', 'x')).toThrow(AgentValidationError);

    await session.dispose();
    await workspace.dispose();
  });

  it('restores turnCount and nativeCursors across workspace restart and resumes the same native session', async () => {
    const dataDir = makeTempDir('sdr-l2-restart-');
    const cwd = makeTempDir('sdr-l2-restart-cwd-');
    const fake1 = createFakeRuntime({
      turns: [
        { matchText: 'one', replyText: 'reply one' },
        { matchText: 'two', replyText: 'reply two' }
      ]
    });
    const ws1 = createAgentWorkspace({ dataDir, runtime: fake1 });
    const session1 = await ws1.openSession({ cwd, runtimeId: 'claude' });
    await session1.send('one');
    await session1.send('two');
    expect(session1.state.turnCount).toBe(2);
    const sessionId = session1.id;
    const nativeSessionId = fake1.getLastOpenedSession('claude')!.sessionId;
    await session1.dispose();
    await ws1.dispose();

    const fake2 = createFakeRuntime({
      turns: [{ matchText: 'three', replyText: 'reply three' }]
    });
    const ws2 = createAgentWorkspace({ dataDir, runtime: fake2 });
    expect((await ws2.listSessions())[0]?.turnCount).toBe(2);
    const session2 = await ws2.openSession({ sessionId });
    expect(session2.id).toBe(sessionId);
    expect(session2.state.turnCount).toBe(2);
    expect(session2.state.nativeCursors.claude?.syncedThroughTurn).toBe(2);

    const third = await session2.send('three');
    expect(third.turnNumber).toBe(3);
    expect(third.assistantText).toBe('reply three');
    const opened = fake2.getOpenedSessions();
    expect(opened).toHaveLength(1);
    expect(opened[0]?.options.resume).toBe(nativeSessionId);
    expect(opened[0]?.options.cwd).toBe(path.resolve(cwd));
    expect(session2.state.nativeCursors.claude?.syncedThroughTurn).toBe(3);

    await session2.dispose();
    await ws2.dispose();
  });

  it('supports active-turn enqueue/withdraw/steer, auto-drain, and interrupt halting queue drain', async () => {
    const dataDir = makeTempDir('sdr-l2-queue-');
    const cwd = makeTempDir('sdr-l2-queue-cwd-');
    const fake = createFakeRuntime({
      turns: [
        { matchText: 'turn one', barrierId: 'gate-1', replyText: 'reply one' },
        { matchText: 'queued-two', replyText: 'reply two' },
        { matchText: 'interrupted-turn', barrierId: 'gate-int', replyText: 'never' },
        { matchText: 'should-not-drain', replyText: 'should not run' }
      ]
    });
    const workspace = createAgentWorkspace({ dataDir, runtime: fake });
    const session = await workspace.openSession({ cwd, runtimeId: 'claude' });

    const firstPromise = session.send('turn one');
    await fake.waitForBarrier('gate-1');
    const q1 = await session.enqueue('queued-one');
    const q2 = await session.enqueue('queued-two');
    expect(session.state.queuedInputs.map((item) => item.text)).toEqual(['queued-one', 'queued-two']);
    expect(await session.withdraw(q1.queueId)).toEqual({ withdrawn: true });
    expect(session.state.queuedInputs.map((item) => item.text)).toEqual(['queued-two']);
    const steerOutcome = await session.steer('side note');
    expect(steerOutcome.accepted).toBe(true);
    const nativeId = fake.getLastOpenedSession('claude')!.sessionId;
    expect(fake.getSteeredTexts(nativeId)).toContain('side note');
    await expect(session.switchRuntime('codex')).rejects.toThrow(/turn is active/i);

    fake.releaseBarrier('gate-1');
    const first = await firstPromise;
    expect(first.turnNumber).toBe(1);
    expect(first.assistantText).toContain('reply one');
    expect(session.state.turnCount).toBe(2);
    expect(session.state.queuedInputs).toEqual([]);
    const ledger = await session.readLedger();
    const turnEntries = ledger.filter((entry) => entry.kind === 'turn_completed');
    expect(turnEntries.map((entry) => entry.userText)).toEqual(['turn one', 'queued-two']);
    expect(q2.text).toBe('queued-two');

    const interruptPromise = session.send('interrupted-turn');
    await fake.waitForBarrier('gate-int');
    const queuedAfterInterrupt = await session.enqueue('should-not-drain');
    const interruptOutcome = await session.interrupt();
    expect(interruptOutcome.accepted).toBe(true);
    const interruptedResult = await interruptPromise;
    expect(interruptedResult.outcome).toBe('aborted');
    expect(session.state.queuedInputs.map((item) => item.queueId)).toContain(
      queuedAfterInterrupt.queueId
    );
    expect(fake.getPrompts(nativeId)).not.toContain('should-not-drain');
    expect(await session.withdraw(queuedAfterInterrupt.queueId)).toEqual({ withdrawn: true });
    expect(session.state.queuedInputs).toEqual([]);
    const idleInterrupt = await session.interrupt();
    expect(idleInterrupt.accepted).toBe(false);

    await session.dispose();
    await workspace.dispose();
  });

  it('runs three-stage plugins, merges profile skills/MCP into mount options, switches runtime preserving cursors, and records compaction', async () => {
    const dataDir = makeTempDir('sdr-l2-plugins-');
    const cwd = makeTempDir('sdr-l2-plugins-cwd-');
    const hookLog: string[] = [];
    const plugin: AgentPlugin = {
      id: 'test-plugin',
      onBeforeMount(ctx) {
        hookLog.push(`mount:${ctx.runtimeId}`);
        ctx.appendSystemPrompt('plugin append');
        ctx.setNativeAutoMemory('off');
        ctx.setCompaction({ autoCompactPercent: 55 });
        ctx.addMcpServer({
          name: 'plugin-mcp',
          transport: 'http',
          url: 'https://plugin.example.test/mcp'
        });
        ctx.permissions.disallowedTools.push('Bash');
      },
      onBeforePrompt(ctx) {
        hookLog.push(`prompt:${ctx.cleanUserText}:${ctx.outgoingText}`);
        return { text: `<handoff>${ctx.outgoingText}</handoff>` };
      },
      onAfterTurn(ctx) {
        hookLog.push(`after:${ctx.turn.turnNumber}:${ctx.turn.userText}`);
      },
      onDispose() {
        hookLog.push('dispose');
      }
    };
    const fake = createFakeRuntime({
      turns: [
        { matchText: 'one', replyText: 'reply one' },
        { matchText: 'two', replyText: 'reply two' }
      ]
    });
    const workspace = createAgentWorkspace({ dataDir, runtime: fake, plugins: [plugin] });
    const skill = workspace.skills.upsertSkill({
      slug: 'skill-a',
      files: { 'SKILL.md': '---\nname: skill-a\ndescription: Skill A\n---\n' }
    });
    workspace.mcps.upsertServer({
      name: 'mcp-literal',
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', ''],
      env: { LITERAL: { kind: 'literal', value: 'lit' } }
    });
    workspace.profiles.upsertProfile({
      id: 'plugin-profile',
      name: 'Plugin Profile',
      description: 'Profile used for plugin test',
      appendSystemPrompt: 'profile append',
      skillSlugs: ['skill-a'],
      mcpServerNames: ['mcp-literal'],
      permissions: { mode: 'read-only' }
    });
    const session = await workspace.openSession({
      cwd,
      runtimeId: 'claude',
      profileId: 'plugin-profile'
    });
    expect(fake.getOpenedSessions()).toHaveLength(0);

    const first = await session.send('one');
    expect(first.turnNumber).toBe(1);
    expect(hookLog).toContain('mount:claude');
    expect(hookLog).toContain('prompt:one:one');
    expect(hookLog).toContain('after:1:one');
    const claudeOpen = fake.getLastOpenedSession('claude')!;
    expect(claudeOpen.options.profileRoot).toBe(
      path.join(dataDir, 'sessions', session.id, 'runtime-profiles')
    );
    expect(claudeOpen.options.instructions?.appendSystemPrompt).toContain('profile append');
    expect(claudeOpen.options.instructions?.appendSystemPrompt).toContain('plugin append');
    expect(claudeOpen.options.instructions?.nativeAutoMemory).toBe('off');
    expect(claudeOpen.options.instructions?.compaction?.autoCompactPercent).toBe(55);
    expect(claudeOpen.options.skills?.entries).toEqual([
      { slug: 'skill-a', sourceDir: skill.sourceDir }
    ]);
    expect(claudeOpen.options.mcp?.servers.map((server) => server.name).sort()).toEqual([
      'mcp-literal',
      'plugin-mcp'
    ]);
    expect(claudeOpen.options.permissions?.mode).toBe('read-only');
    expect(claudeOpen.options.permissions?.disallowedTools).toContain('Bash');
    expect(claudeOpen.options.resume).toBeUndefined();
    expect(fake.getPrompts(claudeOpen.sessionId)).toEqual(['<handoff>one</handoff>']);
    expect((await session.readLedger())[0]).toMatchObject({
      kind: 'turn_completed',
      userText: 'one'
    });

    const compactResult = await session.compact({ customPrompt: 'focus on facts' });
    expect(compactResult.accepted).toBe(true);
    expect(compactResult.checkpoint?.visibility).toBe('plaintext');
    const compactionEntries = (await session.readLedger()).filter(
      (entry) => entry.kind === 'compaction_checkpoint'
    );
    expect(compactionEntries).toHaveLength(1);
    expect(compactionEntries[0]).toMatchObject({
      coveredThroughTurn: 1,
      visibility: 'plaintext',
      runtimeId: 'claude'
    });

    await session.switchRuntime('codex', { model: 'gpt-x', effort: 'high' });
    expect(session.state.runtimeId).toBe('codex');
    expect(session.state.model).toBe('gpt-x');
    expect(session.state.effort).toBe('high');
    expect(session.state.nativeCursors.claude?.syncedThroughTurn).toBe(1);
    expect(fake.getOpenedSessions()).toHaveLength(1);
    const afterSwitchLedger = await session.readLedger();
    expect(afterSwitchLedger.at(-1)).toMatchObject({
      kind: 'runtime_switched',
      fromRuntimeId: 'claude',
      toRuntimeId: 'codex',
      atTurnNumber: 1
    });

    const second = await session.send('two');
    expect(second.turnNumber).toBe(2);
    expect(second.runtimeId).toBe('codex');
    expect(second.model).toBe('gpt-x');
    const codexOpen = fake.getLastOpenedSession('codex')!;
    expect(codexOpen.options.model).toBe('gpt-x');
    expect(codexOpen.options.effort).toBe('high');
    expect(session.state.nativeCursors.claude?.syncedThroughTurn).toBe(1);
    expect(session.state.nativeCursors.codex?.syncedThroughTurn).toBe(2);

    await session.dispose();
    expect(hookLog).toContain('dispose');
    expect(fake.getActiveSessionCount()).toBe(0);
    await workspace.dispose();
  });
});

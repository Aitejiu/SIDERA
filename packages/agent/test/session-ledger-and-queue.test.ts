import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentNotFoundError,
  AgentValidationError,
  createAgentWorkspace,
  createFakeRuntime,
  createFsSessionStore,
  type AgentPlugin,
  type AgentSessionEvent,
  type RuntimePort
} from '../src/index.js';

const tempDirs: string[] = [];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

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
      blobId: 'turn-1-big-call'
    });
    expect(first.toolSummaries[0]!.preview.length).toBeLessThanOrEqual(512);
    expect(first.fileChanges).toEqual([{ path: 'src/a.ts', kind: 'modify' }]);
    expect(first.usage?.total).toEqual({ inputTokens: 10, outputTokens: 5 });
    expect(first.contextUsage).toEqual({ tokens: 15, contextWindow: 1000 });
    expect(await session.readBlob('turn-1-big-call')).toBe(bigOutput);

    const blobPath = path.join(dataDir, 'sessions', session.id, 'blobs', 'turn-1-big-call.txt');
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
    const steerOutcome = await session.steer('side note', { inputId: 'custom-steer-tag' });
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

  it('resumes previous native cursor on A -> B -> A return switch and retries without resume when a stale cursor fails', async () => {
    const dataDir = makeTempDir('sdr-l2-delta-');
    const cwd = makeTempDir('sdr-l2-delta-cwd-');
    const fake = createFakeRuntime({
      turns: [
        { matchText: 'turn one', replyText: 'reply one' },
        { matchText: 'turn two', replyText: 'reply two' },
        { matchText: 'turn three', replyText: 'reply three' }
      ]
    });
    const workspace = createAgentWorkspace({ dataDir, runtime: fake });
    const session = await workspace.openSession({ cwd, runtimeId: 'claude' });
    await session.send('turn one');
    const nativeClaude = fake.getLastOpenedSession('claude')!.sessionId;
    await session.switchRuntime('codex');
    await session.send('turn two');
    const nativeCodex = fake.getLastOpenedSession('codex')!.sessionId;
    expect(nativeCodex).not.toBe(nativeClaude);
    expect(session.state.turnCount).toBe(2);
    expect(session.state.nativeCursors.claude?.syncedThroughTurn).toBe(1);

    await session.switchRuntime('claude');
    const third = await session.send('turn three');
    expect(third.turnNumber).toBe(3);
    const claudeOpens = fake.getOpenedSessions().filter((opened) => opened.runtimeId === 'claude');
    expect(claudeOpens).toHaveLength(2);
    expect(claudeOpens[1]?.options.resume).toBe(nativeClaude);
    expect(session.state.nativeCursors.claude?.syncedThroughTurn).toBe(3);
    expect(session.state.nativeCursors.codex?.syncedThroughTurn).toBe(2);
    await session.dispose();
    await workspace.dispose();

    const staleDataDir = makeTempDir('sdr-l2-stale-');
    const staleCwd = makeTempDir('sdr-l2-stale-cwd-');
    const fake1 = createFakeRuntime({ turns: [{ matchText: 'one', replyText: 'r1' }] });
    const ws1 = createAgentWorkspace({ dataDir: staleDataDir, runtime: fake1 });
    const s1 = await ws1.openSession({ cwd: staleCwd, runtimeId: 'claude' });
    await s1.send('one');
    const sessionId = s1.id;
    await s1.dispose();
    await ws1.dispose();
    const statePath = path.join(staleDataDir, 'sessions', sessionId, 'state.json');
    const staleState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    staleState.nativeCursors.claude.nativeSessionId = 'stale-native-999';
    fs.writeFileSync(statePath, `${JSON.stringify(staleState, null, 2)}\n`);

    const fake2 = createFakeRuntime({ turns: [{ matchText: 'two', replyText: 'r2' }] });
    const attempts: Array<string | undefined> = [];
    const runtime: RuntimePort = {
      listDescriptors: () => fake2.listDescriptors(),
      getDescriptor: (id) => fake2.getDescriptor(id),
      probe: (id) => fake2.probe(id),
      probeAll: () => fake2.probeAll(),
      authStatus: (id) => fake2.authStatus(id),
      listModels: (id) => fake2.listModels(id),
      accountUsage: (id) => fake2.accountUsage(id),
      checkUpdate: (id) => fake2.checkUpdate(id),
      async openSession(options) {
        attempts.push(options.resume);
        if (options.resume === 'stale-native-999') {
          throw new Error('native session missing');
        }
        return fake2.openSession(options);
      }
    };
    const ws2 = createAgentWorkspace({ dataDir: staleDataDir, runtime });
    const s2 = await ws2.openSession({ sessionId });
    const second = await s2.send('two');
    expect(attempts).toEqual(['stale-native-999', undefined]);
    expect(second.turnNumber).toBe(2);
    expect(s2.state.nativeCursors.claude?.nativeSessionId).not.toBe('stale-native-999');
    expect(s2.state.nativeCursors.claude?.nativeSessionId).toBe(
      fake2.getLastOpenedSession('claude')!.sessionId
    );
    await s2.dispose();
    await ws2.dispose();
  });

  it('sanitizes unsafe callIds into turn-scoped blob ids and caps retained events at 2000', async () => {
    const dataDir = makeTempDir('sdr-l2-blob-');
    const cwd = makeTempDir('sdr-l2-blob-cwd-');
    const bigOutput = 'B'.repeat(5000);
    const fake = createFakeRuntime({
      turns: [
        {
          matchText: 'one',
          replyText: 'r1',
          toolCalls: [
            { callId: 'subagent/call:1', toolName: 'read_file', outputText: bigOutput }
          ]
        },
        {
          matchText: 'two',
          replyText: 'r2',
          toolCalls: [{ callId: 'call-1', toolName: 'read_file', outputText: bigOutput }]
        },
        {
          matchText: 'three',
          replyText: 'r3',
          deltas: Array.from({ length: 2100 }, (_, index) => `d${index}`)
        }
      ]
    });
    const workspace = createAgentWorkspace({ dataDir, runtime: fake });
    const session = await workspace.openSession({ cwd, runtimeId: 'claude' });
    const live: AgentSessionEvent[] = [];
    session.events((event) => live.push(event));

    const first = await session.send('one');
    expect(first.toolSummaries[0]?.blobId).toBe('turn-1-subagent_call_1');
    expect(await session.readBlob('turn-1-subagent_call_1')).toBe(bigOutput);
    expect(
      fs.existsSync(
        path.join(dataDir, 'sessions', session.id, 'blobs', 'turn-1-subagent_call_1.txt')
      )
    ).toBe(true);

    const second = await session.send('two');
    expect(second.toolSummaries[0]?.blobId).toBe('turn-2-call-1');
    expect(await session.readBlob('turn-2-call-1')).toBe(bigOutput);

    await session.send('three');
    expect(live.length).toBeGreaterThan(2000);
    const replayed: AgentSessionEvent[] = [];
    session.events((event) => replayed.push(event), { afterSeq: -1 })();
    expect(replayed).toHaveLength(2000);
    expect(replayed.at(-1)?.seq).toBe(live.at(-1)?.seq);
    expect(replayed[0]!.seq).toBeGreaterThan(0);

    await session.dispose();
    await workspace.dispose();
  });

  it('passes attachments and runtimeSession to onBeforePrompt, and setProfile remounts profile skills/permissions when idle', async () => {
    const dataDir = makeTempDir('sdr-l2-profile-');
    const cwd = makeTempDir('sdr-l2-profile-cwd-');
    const seenPrompts: Array<{
      readonly attachments?: readonly { readonly path: string }[];
      readonly hasRuntimeSession: boolean;
    }> = [];
    const plugin: AgentPlugin = {
      id: 'attachment-observer',
      onBeforePrompt(ctx) {
        seenPrompts.push({
          ...(ctx.attachments ? { attachments: ctx.attachments } : {}),
          hasRuntimeSession: typeof ctx.runtimeSession.injectHistory === 'function'
        });
      }
    };
    const fake = createFakeRuntime({
      turns: [
        { matchText: 'one', replyText: 'r1' },
        { matchText: 'two', replyText: 'r2' },
        { matchText: 'three', barrierId: 'gate-profile', replyText: 'r3' }
      ]
    });
    const workspace = createAgentWorkspace({ dataDir, runtime: fake, plugins: [plugin] });
    const skillA = workspace.skills.upsertSkill({
      slug: 'skill-a',
      files: { 'SKILL.md': '---\nname: skill-a\ndescription: Skill A\n---\n' }
    });
    const skillB = workspace.skills.upsertSkill({
      slug: 'skill-b',
      files: { 'SKILL.md': '---\nname: skill-b\ndescription: Skill B\n---\n' }
    });
    workspace.profiles.upsertProfile({
      id: 'profile-a',
      name: 'Profile A',
      description: 'Profile A',
      appendSystemPrompt: 'profile A prompt',
      skillSlugs: ['skill-a'],
      mcpServerNames: [],
      permissions: { mode: 'read-only' }
    });
    workspace.profiles.upsertProfile({
      id: 'profile-b',
      name: 'Profile B',
      description: 'Profile B',
      appendSystemPrompt: 'profile B prompt',
      skillSlugs: ['skill-b'],
      mcpServerNames: [],
      permissions: { mode: 'full-access' }
    });
    const session = await workspace.openSession({
      cwd,
      runtimeId: 'claude',
      profileId: 'profile-a'
    });
    const attachment = { path: '/tmp/example.txt', kind: 'text' as const };
    await session.send('one', { attachments: [attachment] });
    expect(seenPrompts[0]?.attachments).toEqual([attachment]);
    expect(seenPrompts[0]?.hasRuntimeSession).toBe(true);
    const firstOpen = fake.getLastOpenedSession('claude')!;
    expect(firstOpen.options.instructions?.appendSystemPrompt).toContain('profile A prompt');
    expect(firstOpen.options.permissions?.mode).toBe('read-only');
    expect(firstOpen.options.skills?.entries).toEqual([
      { slug: 'skill-a', sourceDir: skillA.sourceDir }
    ]);
    const nativeId = firstOpen.sessionId;

    await expect(session.setProfile('missing-profile')).rejects.toThrow(AgentNotFoundError);
    await session.setProfile('profile-b');
    expect(session.profileId).toBe('profile-b');
    expect(session.state.profileId).toBe('profile-b');
    expect(session.state.nativeCursors.claude?.syncedThroughTurn).toBe(1);

    await session.send('two');
    const claudeOpens = fake.getOpenedSessions().filter((opened) => opened.runtimeId === 'claude');
    expect(claudeOpens).toHaveLength(2);
    const secondOpen = claudeOpens[1]!;
    expect(secondOpen.options.resume).toBe(nativeId);
    expect(secondOpen.options.instructions?.appendSystemPrompt).toContain('profile B prompt');
    expect(secondOpen.options.instructions?.appendSystemPrompt).not.toContain('profile A prompt');
    expect(secondOpen.options.permissions?.mode).toBe('full-access');
    expect(secondOpen.options.skills?.entries).toEqual([
      { slug: 'skill-b', sourceDir: skillB.sourceDir }
    ]);

    const thirdPromise = session.send('three');
    await fake.waitForBarrier('gate-profile');
    await expect(session.setProfile('profile-a')).rejects.toThrow(/turn is active/i);
    fake.releaseBarrier('gate-profile');
    await thirdPromise;

    await session.dispose();
    await workspace.dispose();
  });

  it('uses RFC 4122 UUID turnIds by default and normalizes runtime prompt inputIds while preserving custom correlation tags', async () => {
    const dataDir = makeTempDir('sdr-l2-uuid-');
    const cwd = makeTempDir('sdr-l2-uuid-cwd-');
    const fake = createFakeRuntime({
      turns: [
        { matchText: 'default uuid turn', replyText: 'reply one' },
        { matchText: 'custom tag turn', replyText: 'reply two' }
      ]
    });
    const workspace = createAgentWorkspace({ dataDir, runtime: fake, handoff: false });
    const session = await workspace.openSession({ cwd, runtimeId: 'claude' });
    const runtimeTurnIds: string[] = [];
    session.events((event) => {
      if (event.kind === 'turn_started' && event.turnId !== undefined) {
        runtimeTurnIds.push(event.turnId);
      }
    });

    const first = await session.send('default uuid turn');
    expect(first.turnId).toMatch(UUID_RE);
    expect(runtimeTurnIds[0]).toBe(first.turnId);

    const second = await session.send('custom tag turn', { inputId: 'custom-tag-1' });
    expect(second.turnId).toBe('custom-tag-1');
    expect(runtimeTurnIds).toHaveLength(2);
    expect(runtimeTurnIds[1]).toMatch(UUID_RE);
    expect(runtimeTurnIds[1]).not.toBe('custom-tag-1');

    const turns = (await session.readLedger()).filter(
      (entry) => entry.kind === 'turn_completed'
    );
    expect(turns).toHaveLength(2);
    expect(turns[0]?.turnId).toBe(first.turnId);
    expect(turns[1]?.turnId).toBe('custom-tag-1');

    await session.dispose();
    await workspace.dispose();
  });

  it('FakeRuntime rejects non-UUID inputId on prompt, steer, and queue', async () => {
    const fake = createFakeRuntime({ turns: [{ matchText: 'hi', replyText: 'ok' }] });
    const opened = await fake.openSession({
      runtimeId: 'claude',
      cwd: '/tmp',
      profileRoot: '/tmp/fake-profile'
    });
    await expect(opened.prompt('hi', { inputId: 'not-a-uuid' })).rejects.toThrow(
      'inputId must be a UUID'
    );
    await expect(opened.queue('hi', { inputId: 'not-a-uuid' })).rejects.toThrow(
      'inputId must be a UUID'
    );
    await expect(opened.steer?.('hi', { inputId: 'not-a-uuid' })).rejects.toThrow(
      'inputId must be a UUID'
    );
    await opened.dispose();
  });
});

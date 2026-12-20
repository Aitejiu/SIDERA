import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildHandoffInjectionItems,
  buildHandoffPromptEnvelope,
  computeHandoffByteBudget,
  createAgentWorkspace,
  createFakeRuntime,
  createHandoffPlugin,
  createSideraRuntimeAdapter,
  DEFAULT_HANDOFF_MAX_BYTES,
  planConversationHandoff,
  renderHandoffTurn,
  selectHandoffTurns,
  type AgentSessionEvent,
  type LedgerEntry,
  type LedgerTurnCompletedEntry,
  type RuntimeCompactionCheckpoint,
  type RuntimePort,
  type SessionState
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

function makeTurn(
  turnNumber: number,
  runtimeId: string,
  userText: string,
  assistantText: string
): LedgerTurnCompletedEntry {
  return {
    kind: 'turn_completed',
    seq: turnNumber,
    turnNumber,
    turnId: `turn-${turnNumber}`,
    runtimeId,
    model: null,
    userText,
    assistantText,
    toolSummaries: [],
    timestamp: new Date(0).toISOString()
  };
}

async function mcpPost(
  url: string,
  token: string,
  body: Record<string, unknown>
): Promise<{ readonly status: number; readonly json: Record<string, any> | null }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify(body)
  });
  const text = await response.text();
  return {
    status: response.status,
    json: text.length > 0 ? (JSON.parse(text) as Record<string, any>) : null
  };
}

async function fetchFails(url: string): Promise<boolean> {
  try {
    await fetch(url, { method: 'POST', body: '{}' });
    return false;
  } catch {
    return true;
  }
}

describe('L2-B handoff planner, ledger MCP, and cross-CLI orchestration', () => {
  it('selects whole anchor turns within byte budget and computes reserved handoff budget', () => {
    expect(DEFAULT_HANDOFF_MAX_BYTES).toBe(32_000);
    expect(
      computeHandoffByteBudget({
        maxBudgetBytes: 1000,
        currentInput: 'abcd',
        imageBytes: 100,
        workspaceReserveBytes: 50
      })
    ).toBe(846);

    const turns = Array.from({ length: 6 }, (_, index) =>
      makeTurn(index + 1, 'claude', `user ${index + 1}`, `assistant ${index + 1} ${'x'.repeat(120)}`)
    );
    const size1 = Buffer.byteLength(renderHandoffTurn(turns[0]!), 'utf8');
    const size5 = Buffer.byteLength(renderHandoffTurn(turns[4]!), 'utf8');
    const size6 = Buffer.byteLength(renderHandoffTurn(turns[5]!), 'utf8');

    const firstAndLast = selectHandoffTurns(turns, size1 + size6 + 2);
    expect(firstAndLast.selectedTurns.map((turn) => turn.turnNumber)).toEqual([1, 6]);
    expect(firstAndLast.omittedTurnCount).toBe(4);
    expect(firstAndLast.selectedTurns[1]?.assistantText).toBe(turns[5]?.assistantText);

    const three = selectHandoffTurns(turns, size1 + size5 + size6 + 2);
    expect(three.selectedTurns.map((turn) => turn.turnNumber)).toEqual([1, 5, 6]);
    expect(three.omittedTurnCount).toBe(3);
  });

  it('handles A -> B native inject + ledger HTTP MCP + B -> C prompt envelope without duplicate injection', async () => {
    const dataDir = makeTempDir('sdr-l2b-handoff-');
    const cwd = makeTempDir('sdr-l2b-handoff-cwd-');
    const blobPayload = `BLOB-CANARY-${'X'.repeat(5000)}`;
    const fake = createFakeRuntime({
      turns: [
        { matchText: 'turn one', replyText: 'assistant one' },
        {
          matchText: 'turn two',
          replyText: 'assistant two',
          toolCalls: [{ callId: 'big-1', toolName: 'read_file', outputText: blobPayload }]
        },
        { matchText: 'turn three', replyText: 'assistant three' },
        { matchText: 'turn four', replyText: 'assistant four' },
        { matchText: 'turn five', replyText: 'assistant five' },
        { matchText: 'turn six', replyText: 'assistant six' },
        { matchText: 'turn seven', replyText: 'assistant seven' }
      ]
    });
    const workspace = createAgentWorkspace({ dataDir, runtime: fake });
    const session = await workspace.openSession({ cwd, runtimeId: 'antigravity' });
    const events: AgentSessionEvent[] = [];
    session.events((event) => events.push(event));

    await session.send('turn one');
    await session.send('turn two');
    await session.send('turn three');
    const nativeAntigravity = fake.getLastOpenedSession('antigravity')!.sessionId;
    expect(events.filter((event) => event.kind === 'handoff_applied')).toHaveLength(0);

    await session.switchRuntime('codex');
    const turn4 = await session.send('turn four');
    expect(turn4.turnNumber).toBe(4);
    const codexOpen = fake.getLastOpenedSession('codex')!;
    const ledgerConfig = codexOpen.options.mcp?.servers.find(
      (server) => server.name === 'sidera_ledger'
    );
    expect(ledgerConfig?.transport).toBe('http');
    if (!ledgerConfig || ledgerConfig.transport !== 'http') throw new Error('missing ledger MCP');
    const authHeader = ledgerConfig.headers?.Authorization;
    expect(authHeader).toMatch(/^Bearer [0-9a-f]{48}$/);
    const token = authHeader!.slice('Bearer '.length);

    const unauthGet = await fetch(ledgerConfig.url, { method: 'GET' });
    expect(unauthGet.status).toBe(401);
    const unauthDelete = await fetch(ledgerConfig.url, { method: 'DELETE' });
    expect(unauthDelete.status).toBe(401);
    const unauthPost = await fetch(ledgerConfig.url, { method: 'POST', body: '{}' });
    expect(unauthPost.status).toBe(401);
    const wrongBearerDelete = await fetch(ledgerConfig.url, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer wrong-token' }
    });
    expect(wrongBearerDelete.status).toBe(401);
    const authedGet = await fetch(ledgerConfig.url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(authedGet.status).toBe(405);
    const authedDelete = await fetch(ledgerConfig.url, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(authedDelete.status).toBe(204);

    const injected = fake.getInjectedHistory(codexOpen.sessionId);
    expect(injected.length).toBeGreaterThanOrEqual(6);
    const injectedText = injected.map((item) => `${item.role}:${item.text}`).join('\n');
    expect(injectedText).toContain('turn one');
    expect(injectedText).toContain('assistant one');
    expect(injectedText).toContain('turn three');
    const codexPrompts = fake.getPrompts(codexOpen.sessionId);
    expect(codexPrompts.at(-1)).toBe('turn four');
    expect(codexPrompts.at(-1)).not.toContain('<sidera_conversation_handoff>');
    const nativeEvent = events.filter((event) => event.kind === 'handoff_applied').at(-1);
    expect(nativeEvent).toMatchObject({
      kind: 'handoff_applied',
      mode: 'native_inject',
      fromRuntimeId: 'antigravity',
      toRuntimeId: 'codex',
      selectedTurnCount: 3,
      omittedTurnCount: 0
    });

    const init = await mcpPost(ledgerConfig.url, token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {}
    });
    expect(init.status).toBe(200);
    expect(init.json?.result?.protocolVersion).toBe('2024-11-05');
    const notification = await mcpPost(ledgerConfig.url, token, {
      jsonrpc: '2.0',
      method: 'notifications/initialized'
    });
    expect(notification.status).toBe(202);
    const list = await mcpPost(ledgerConfig.url, token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {}
    });
    expect(list.json?.result?.tools.map((tool: any) => tool.name).sort()).toEqual([
      'ledger_read',
      'ledger_read_blob',
      'ledger_search'
    ]);
    const read = await mcpPost(ledgerConfig.url, token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'ledger_read', arguments: { fromTurn: 1, toTurn: 3, limit: 10 } }
    });
    const readText = read.json?.result?.content?.[0]?.text as string;
    expect(readText).toContain('User: turn one');
    expect(readText).toContain('Assistant: assistant one');
    expect(readText).toContain('User: turn three');

    const search = await mcpPost(ledgerConfig.url, token, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'ledger_search', arguments: { query: 'assistant two' } }
    });
    const searchText = search.json?.result?.content?.[0]?.text as string;
    expect(searchText).toContain('Turn 2');
    expect(searchText).toContain('assistant two');

    const blob = await mcpPost(ledgerConfig.url, token, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'ledger_read_blob',
        arguments: { blobId: 'turn-2-big-1', offsetChars: 0, maxChars: 50 }
      }
    });
    const blobText = blob.json?.result?.content?.[0]?.text as string;
    expect(blobText).toContain('BLOB-CANARY');
    expect(blobText).toContain('totalLength=');

    const unauthorized = await mcpPost(ledgerConfig.url, 'wrong-token', {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/list',
      params: {}
    });
    expect(unauthorized.status).toBe(401);

    await session.send('turn five');
    expect(events.filter((event) => event.kind === 'handoff_applied')).toHaveLength(1);

    await session.switchRuntime('claude');
    await session.send('turn six');
    const claudeOpen = fake.getLastOpenedSession('claude')!;
    const claudePrompt6 = fake.getPrompts(claudeOpen.sessionId).at(-1)!;
    expect(claudePrompt6).toContain('<sidera_conversation_handoff>');
    expect(claudePrompt6).toContain('[Historical turn 1]');
    expect(claudePrompt6).toContain('User: turn five');
    expect(claudePrompt6).toContain('</sidera_conversation_handoff>');
    const turnEntries = (await session.readLedger()).filter(
      (entry) => entry.kind === 'turn_completed'
    );
    expect(turnEntries.at(-1)?.userText).toBe('turn six');
    const envelopeEvent = events.filter((event) => event.kind === 'handoff_applied').at(-1);
    expect(envelopeEvent).toMatchObject({
      kind: 'handoff_applied',
      mode: 'prompt_envelope',
      fromRuntimeId: 'codex',
      toRuntimeId: 'claude',
      selectedTurnCount: 5,
      omittedTurnCount: 0
    });

    await session.send('turn seven');
    const claudePrompts = fake.getPrompts(claudeOpen.sessionId);
    expect(claudePrompts.at(-1)).toBe('turn seven');
    expect(claudePrompts.at(-1)).not.toContain('<sidera_conversation_handoff>');
    expect(events.filter((event) => event.kind === 'handoff_applied')).toHaveLength(2);
    expect(nativeAntigravity).toBeTruthy();

    await session.dispose();
    await workspace.dispose();
  });

  it('resumes the previous native session on A -> B -> C -> A and wraps only delta turns 4..6', async () => {
    const dataDir = makeTempDir('sdr-l2b-delta-');
    const cwd = makeTempDir('sdr-l2b-delta-cwd-');
    const fake = createFakeRuntime({
      turns: [
        { matchText: 'turn one', replyText: 'assistant one' },
        { matchText: 'turn two', replyText: 'assistant two' },
        { matchText: 'turn three', replyText: 'assistant three' },
        { matchText: 'turn four', replyText: 'assistant four' },
        { matchText: 'turn five', replyText: 'assistant five' },
        { matchText: 'turn six', replyText: 'assistant six' },
        { matchText: 'turn seven', replyText: 'assistant seven' }
      ]
    });
    const workspace = createAgentWorkspace({ dataDir, runtime: fake });
    const session = await workspace.openSession({ cwd, runtimeId: 'antigravity' });
    const events: AgentSessionEvent[] = [];
    session.events((event) => events.push(event));
    await session.send('turn one');
    await session.send('turn two');
    await session.send('turn three');
    const nativeAntigravity = fake.getLastOpenedSession('antigravity')!.sessionId;

    await session.switchRuntime('codex');
    await session.send('turn four');
    await session.send('turn five');
    await session.switchRuntime('claude');
    await session.send('turn six');

    await session.switchRuntime('antigravity');
    const turn7 = await session.send('turn seven');
    expect(turn7.turnNumber).toBe(7);
    const antigravityOpens = fake
      .getOpenedSessions()
      .filter((opened) => opened.runtimeId === 'antigravity');
    expect(antigravityOpens).toHaveLength(2);
    expect(antigravityOpens[1]?.options.resume).toBe(nativeAntigravity);
    const prompt7 = fake.getPrompts(antigravityOpens[1]!.sessionId).at(-1)!;
    expect(prompt7).toContain('<sidera_conversation_delta from_turn="4" to_turn="6">');
    expect(prompt7).toContain('[Historical turn 4]');
    expect(prompt7).toContain('[Historical turn 5]');
    expect(prompt7).toContain('[Historical turn 6]');
    expect(prompt7).not.toContain('[Historical turn 1]');
    expect(prompt7).toContain('</sidera_conversation_delta>');
    const deltaEvent = events.filter((event) => event.kind === 'handoff_applied').at(-1);
    expect(deltaEvent).toMatchObject({
      kind: 'handoff_applied',
      mode: 'delta_resume',
      fromRuntimeId: 'claude',
      toRuntimeId: 'antigravity',
      selectedTurnCount: 3,
      omittedTurnCount: 0,
      syncedThroughTurn: 3
    });
    expect(session.state.nativeCursors.antigravity?.syncedThroughTurn).toBe(7);
    const lastTurn = (await session.readLedger())
      .filter((entry) => entry.kind === 'turn_completed')
      .at(-1);
    expect(lastTurn?.userText).toBe('turn seven');

    await session.dispose();
    await workspace.dispose();
  });

  it('isolates shared createHandoffPlugin ledger MCP servers across concurrent sessions', async () => {
    const dataDir = makeTempDir('sdr-l2b-handoff-shared-');
    const cwd = makeTempDir('sdr-l2b-handoff-shared-cwd-');
    const fake = createFakeRuntime({
      turns: [
        { matchText: 's1 first', replyText: 'r1' },
        { matchText: 's1 second', replyText: 'r2' },
        { matchText: 's2 first', replyText: 'r3' },
        { matchText: 's2 second', replyText: 'r4' }
      ]
    });
    const workspace = createAgentWorkspace({
      dataDir,
      runtime: fake,
      handoff: false,
      plugins: [createHandoffPlugin()]
    });
    const s1 = await workspace.openSession({ cwd, runtimeId: 'claude' });
    await s1.send('s1 first');
    await s1.switchRuntime('codex');
    await s1.send('s1 second');
    const s1Open = fake.getLastOpenedSession('codex')!;
    const ledger1Config = s1Open.options.mcp?.servers.find(
      (server) => server.name === 'sidera_ledger'
    );
    if (!ledger1Config || ledger1Config.transport !== 'http') {
      throw new Error('missing s1 ledger MCP');
    }
    const token1 = ledger1Config.headers?.Authorization?.slice('Bearer '.length);
    expect(token1).toMatch(/^[0-9a-f]{48}$/);

    const s2 = await workspace.openSession({ cwd, runtimeId: 'claude' });
    await s2.send('s2 first');
    await s2.switchRuntime('codex');
    await s2.send('s2 second');
    const s2Open = fake.getLastOpenedSession('codex')!;
    const ledger2Config = s2Open.options.mcp?.servers.find(
      (server) => server.name === 'sidera_ledger'
    );
    if (!ledger2Config || ledger2Config.transport !== 'http') {
      throw new Error('missing s2 ledger MCP');
    }
    const token2 = ledger2Config.headers?.Authorization?.slice('Bearer '.length);
    expect(token2).toMatch(/^[0-9a-f]{48}$/);
    expect(ledger1Config.url).not.toBe(ledger2Config.url);

    const [s1List, s2Read] = await Promise.all([
      mcpPost(ledger1Config.url, token1!, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {}
      }),
      mcpPost(ledger2Config.url, token2!, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'ledger_read', arguments: { limit: 10 } }
      })
    ]);
    expect(s1List.status).toBe(200);
    expect(s1List.json?.result?.tools).toHaveLength(3);
    expect(s2Read.status).toBe(200);
    expect(s2Read.json?.result?.content?.[0]?.text).toContain('User: s2 first');

    await s2.dispose();
    expect(await fetchFails(ledger2Config.url)).toBe(true);
    const s1ReadAfter = await mcpPost(ledger1Config.url, token1!, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'ledger_read', arguments: { limit: 10 } }
    });
    expect(s1ReadAfter.status).toBe(200);
    expect(s1ReadAfter.json?.result?.content?.[0]?.text).toContain('User: s1 first');

    await s1.dispose();
    expect(await fetchFails(ledger1Config.url)).toBe(true);
    await workspace.dispose();
  });

  it('uses plaintext compaction checkpoints and falls back to plaintext ledger turns for opaque checkpoints', () => {
    const turns = [
      makeTurn(1, 'claude', 'user 1', 'assistant 1'),
      makeTurn(2, 'claude', 'user 2', 'assistant 2'),
      makeTurn(3, 'claude', 'user 3', 'assistant 3')
    ];
    const baseState: SessionState = {
      sessionId: 'sess',
      runtimeId: 'codex',
      cwd: '/tmp',
      turnCount: 3,
      nativeCursors: {},
      queuedInputs: [],
      createdAt: '',
      updatedAt: ''
    };
    const plaintextCheckpoint: LedgerEntry = {
      kind: 'compaction_checkpoint',
      seq: 10,
      coveredThroughTurn: 2,
      runtimeId: 'claude',
      visibility: 'plaintext',
      summaryText: 'SUMMARY-CANARY',
      timestamp: ''
    };
    const plainPlan = planConversationHandoff({
      state: baseState,
      runtimeId: 'codex',
      ledger: [...turns, plaintextCheckpoint],
      maxBudgetBytes: 100_000
    });
    expect(plainPlan.mode).toBe('new_runtime');
    if (plainPlan.mode !== 'new_runtime') throw new Error('unexpected plan');
    expect(plainPlan.compactionSummary).toBe('SUMMARY-CANARY');
    expect(plainPlan.compactionCoveredThroughTurn).toBe(2);
    expect(plainPlan.selectedTurns.map((turn) => turn.turnNumber)).toEqual([1, 3]);
    expect(plainPlan.omittedTurnCount).toBe(0);
    expect(buildHandoffPromptEnvelope(plainPlan)).toContain(
      '[Compaction Checkpoint covering turns 1..2]: SUMMARY-CANARY'
    );

    const opaqueCheckpoint: LedgerEntry = {
      kind: 'compaction_checkpoint',
      seq: 10,
      coveredThroughTurn: 2,
      runtimeId: 'claude',
      visibility: 'encrypted_or_opaque',
      summaryText: null,
      timestamp: ''
    };
    const fallbackPlan = planConversationHandoff({
      state: baseState,
      runtimeId: 'codex',
      ledger: [...turns, opaqueCheckpoint],
      maxBudgetBytes: 100_000
    });
    expect(fallbackPlan.mode).toBe('new_runtime');
    if (fallbackPlan.mode !== 'new_runtime') throw new Error('unexpected plan');
    expect(fallbackPlan.compactionSummary).toBeUndefined();
    expect(fallbackPlan.selectedTurns.map((turn) => turn.turnNumber)).toEqual([1, 2, 3]);

    const tightPlan = planConversationHandoff({
      state: baseState,
      runtimeId: 'codex',
      ledger: turns,
      maxBudgetBytes: Buffer.byteLength(renderHandoffTurn(turns[2]!), 'utf8')
    });
    expect(tightPlan.mode).toBe('new_runtime');
    if (tightPlan.mode !== 'new_runtime') throw new Error('unexpected plan');
    expect(tightPlan.omittedTurnCount).toBeGreaterThan(0);
    const injectionItems = buildHandoffInjectionItems(tightPlan);
    expect(injectionItems.length % 2).toBe(0);
    expect(injectionItems.map((item) => item.role)).toEqual(
      injectionItems.map((_, index) => (index % 2 === 0 ? 'user' : 'assistant'))
    );
    expect(injectionItems.at(-2)?.role).toBe('user');
    expect(injectionItems.at(-2)?.text).toContain('omitted');
    expect(injectionItems.at(-1)?.role).toBe('assistant');
    expect(injectionItems.at(-1)?.text).toContain('Acknowledged omitted earlier turns');

    expect(
      planConversationHandoff({
        state: { ...baseState, turnCount: 0 },
        runtimeId: 'codex',
        ledger: []
      })
    ).toEqual({ mode: 'none' });
    expect(
      planConversationHandoff({
        state: {
          ...baseState,
          nativeCursors: {
            codex: {
              runtimeId: 'codex',
              nativeSessionId: 'native-1',
              cwd: '/tmp',
              syncedThroughTurn: 3,
              lastActiveAt: ''
            }
          }
        },
        runtimeId: 'codex',
        ledger: turns
      })
    ).toEqual({ mode: 'native_resume' });
  });

  it('clears stale plaintext checkpoints so a later opaque compact records encrypted_or_opaque/null', async () => {
    const dataDir = makeTempDir('sdr-l2b-compact-stale-');
    const cwd = makeTempDir('sdr-l2b-compact-stale-cwd-');
    const fake = createFakeRuntime({
      turns: [
        { matchText: 'turn one', replyText: 'assistant one' },
        { matchText: 'turn two', replyText: 'assistant two' },
        { matchText: 'turn three', replyText: 'assistant three' },
        { matchText: 'turn four', replyText: 'assistant four' }
      ]
    });
    let compactCount = 0;
    let currentCheckpoint: RuntimeCompactionCheckpoint | null = null;
    const runtime: RuntimePort = {
      ...fake,
      async openSession(options) {
        const session = await fake.openSession(options);
        return {
          ...session,
          async compact() {
            compactCount += 1;
            if (compactCount === 1) {
              currentCheckpoint = {
                visibility: 'plaintext',
                summaryText: 'SUMMARY-TURN-2'
              };
              return { accepted: true, checkpoint: currentCheckpoint };
            }
            currentCheckpoint = null;
            return { accepted: true };
          },
          lastCompactionCheckpoint() {
            return currentCheckpoint;
          }
        };
      }
    };
    const workspace = createAgentWorkspace({ dataDir, runtime, handoff: false });
    const session = await workspace.openSession({ cwd, runtimeId: 'claude' });
    await session.send('turn one');
    await session.send('turn two');
    const firstCompact = await session.compact();
    expect(firstCompact.accepted).toBe(true);
    expect(firstCompact.checkpoint).toMatchObject({
      visibility: 'plaintext',
      summaryText: 'SUMMARY-TURN-2'
    });

    await session.send('turn three');
    await session.send('turn four');
    const secondCompact = await session.compact();
    expect(secondCompact.accepted).toBe(true);
    expect(secondCompact.checkpoint).toBeUndefined();

    const checkpoints = (await session.readLedger()).filter(
      (entry): entry is Extract<LedgerEntry, { readonly kind: 'compaction_checkpoint' }> =>
        entry.kind === 'compaction_checkpoint'
    );
    expect(checkpoints).toHaveLength(2);
    expect(checkpoints[0]).toMatchObject({
      coveredThroughTurn: 2,
      visibility: 'plaintext',
      summaryText: 'SUMMARY-TURN-2'
    });
    expect(checkpoints[1]).toMatchObject({
      coveredThroughTurn: 4,
      visibility: 'encrypted_or_opaque',
      summaryText: null
    });

    await session.dispose();
    await workspace.dispose();
  });

  it('sidera-runtime adapter clears its cached compaction checkpoint before each compact call', async () => {
    const listeners = new Set<(event: Record<string, unknown>) => void>();
    let mode: 'plaintext' | 'opaque' = 'plaintext';
    const emit = (event: Record<string, unknown>): void => {
      for (const listener of [...listeners]) listener(event);
    };
    const l1Session = {
      id: 'l1-session',
      runtimeId: 'claude',
      profileDir: '/tmp/profile',
      effectivePermissions: { requestedMode: 'full-access', mechanism: 'bypass' },
      capabilities: { durableQueue: true, attribution: 'attributed', images: true },
      async prompt() {
        return { accepted: true };
      },
      async queue() {
        return { accepted: true };
      },
      async abort() {
        return { accepted: true };
      },
      async dispose() {},
      events(observer: (event: Record<string, unknown>) => void) {
        listeners.add(observer);
        return () => {
          listeners.delete(observer);
        };
      },
      usage: () => ({ value: { total: null }, seq: 0 }),
      contextUsage: () => ({ value: null, seq: 0 }),
      model: () => ({ value: null, seq: 0 }),
      async compact() {
        if (mode === 'plaintext') {
          const checkpoint = { visibility: 'plaintext', summaryText: 'SUMMARY-TURN-2' };
          emit({
            seq: 1,
            kind: 'compaction',
            phase: 'ended',
            checkpoint,
            agentPath: []
          });
          return { accepted: true, checkpoint };
        }
        emit({ seq: 2, kind: 'compaction', phase: 'ended', agentPath: [] });
        return { accepted: true };
      }
    };
    const adapter = createSideraRuntimeAdapter(
      { openSession: async () => l1Session } as unknown as Parameters<
        typeof createSideraRuntimeAdapter
      >[0]
    );
    const wrapped = await adapter.openSession({
      runtimeId: 'claude',
      cwd: '/tmp',
      profileRoot: '/tmp/profile'
    });
    const first = await wrapped.compact!();
    expect(first.checkpoint).toMatchObject({
      visibility: 'plaintext',
      summaryText: 'SUMMARY-TURN-2'
    });
    expect(wrapped.lastCompactionCheckpoint()).toMatchObject({
      summaryText: 'SUMMARY-TURN-2'
    });
    mode = 'opaque';
    const second = await wrapped.compact!();
    expect(second.accepted).toBe(true);
    expect(second.checkpoint).toBeUndefined();
    expect(wrapped.lastCompactionCheckpoint()).toBeNull();
    await wrapped.dispose();
  });
});

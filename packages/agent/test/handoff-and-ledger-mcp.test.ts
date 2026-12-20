import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildHandoffPromptEnvelope,
  computeHandoffByteBudget,
  createAgentWorkspace,
  createFakeRuntime,
  DEFAULT_HANDOFF_MAX_BYTES,
  planConversationHandoff,
  renderHandoffTurn,
  selectHandoffTurns,
  type AgentSessionEvent,
  type LedgerEntry,
  type LedgerTurnCompletedEntry,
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
});

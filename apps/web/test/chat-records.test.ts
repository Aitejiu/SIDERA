import { describe, expect, it } from 'vitest';

import {
  buildChatTimeline,
  contextBoundaryEntries,
  contextBoundaryEvidence,
  modelReadExecutionIds,
  localCommandEntries,
  mergeInputs,
  placeContextBoundaries,
  placeLocalCommands,
  mergeRecords,
  parseSseFrames
} from '../src/features/chat/chatRecords.js';
import type { ChatInput, ChatRecord } from '../src/features/chat/types.js';

const input = (inputId: string, queueOrder: number, executionId: string, status: ChatInput['status'] = 'succeeded'): ChatInput => ({
  inputId,
  chatId: 'chat-1',
  kind: 'message',
  text: `message ${queueOrder}`,
  status,
  queueOrder,
  revision: 1,
  operationId: `op-${queueOrder}`,
  executionId,
  createdAt: '2026-11-17T00:00:00.000Z',
  updatedAt: '2026-11-17T00:00:01.000Z'
});

const record = (
  sequence: number,
  kind: string,
  data: Record<string, unknown>,
  executionId?: string
): ChatRecord => ({
  chatId: 'chat-1',
  sequence,
  kind,
  data,
  ...(executionId ? { executionId } : {}),
  ...(executionId ? { runtimeSequence: sequence } : {}),
  createdAt: '2026-11-17T00:00:00.000Z'
});

const COMMAND_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function localRecord(
  sequence: number,
  command: 'help' | 'status',
  result: Record<string, unknown>
): ChatRecord {
  return record(sequence, 'local_command', {
    schema: 'workbench.chat-local-command.v1',
    commandId: COMMAND_ID,
    command,
    result: { command, ...result }
  });
}

describe('local command record projection', () => {
  it('projects valid help records as compact entries in sequence order without turns', () => {
    const records = [
      localRecord(3, 'help', {
        commands: [
          { name: '/help', usage: '/help' },
          { name: '/status', usage: '/status' },
          { name: '/cd', usage: '/cd <path>' }
        ]
      }),
      localRecord(2, 'status', {
        directory: '/tmp/work',
        queuePaused: true,
        pendingCount: 2,
        current: { kind: 'message', status: 'running', executionState: 'running' },
        nativeSession: 'recorded',
        modelOverride: true,
        thinkingOverride: false
      })
    ];
    const entries = localCommandEntries(records, 'chat-1');
    expect(entries.map((entry) => [entry.sequence, entry.command])).toEqual([
      [2, 'status'],
      [3, 'help']
    ]);
    expect(entries[0]).toMatchObject({
      command: 'status',
      queuePaused: true,
      pendingCount: 2,
      current: { kind: 'message', status: 'running', executionState: 'running' },
      nativeSession: 'recorded',
      modelOverride: true,
      thinkingOverride: false
    });
    expect(entries[1]).toMatchObject({
      command: 'help',
      commands: [
        { name: '/help', usage: '/help' },
        { name: '/status', usage: '/status' },
        { name: '/cd', usage: '/cd <path>' }
      ]
    });
    const timeline = buildChatTimeline([], records);
    expect(timeline.turns).toHaveLength(0);
  });

  it('deduplicates the same physical record and ignores malformed or foreign payloads', () => {
    const valid = localRecord(4, 'help', {
      commands: [
        { name: '/help', usage: '/help' },
        { name: '/status', usage: '/status' },
        { name: '/cd', usage: '/cd <path>' }
      ]
    });
    const duplicates = [valid, valid, { ...valid }];
    const malformed = [
      record(5, 'local_command', {
        schema: 'workbench.chat-local-command.v1',
        commandId: COMMAND_ID,
        command: 'help',
        result: { command: 'help', commands: [{ name: '/shell', usage: '/shell' }] }
      }),
      record(6, 'local_command', {
        schema: 'other-schema',
        commandId: COMMAND_ID,
        command: 'help',
        result: { command: 'help', commands: [] }
      }),
      record(7, 'local_command', {
        schema: 'workbench.chat-local-command.v1',
        commandId: COMMAND_ID,
        command: 'status',
        result: {
          command: 'status',
          directory: '/tmp',
          queuePaused: 'no',
          pendingCount: 0,
          current: null,
          nativeSession: 'none',
          modelOverride: false,
          thinkingOverride: false
        }
      }),
      record(8, 'local_command', {
        schema: 'workbench.chat-local-command.v1',
        commandId: COMMAND_ID,
        command: 'help',
        result: { command: 'help', commands: [{ name: '/help', usage: '/help' }] }
      }, 'exec-1')
    ];
    expect(localCommandEntries([...duplicates, ...malformed], 'chat-1')).toHaveLength(1);
    expect(localCommandEntries([...duplicates, ...malformed], 'chat-1')[0]?.sequence).toBe(4);
  });

  it('ignores foreign-chat local rows and places current rows by input.submitted anchors', () => {
    const help = localRecord(2, 'help', {
      commands: [
        { name: '/help', usage: '/help' },
        { name: '/status', usage: '/status' },
        { name: '/cd', usage: '/cd <path>' }
      ]
    });
    const status = localRecord(4, 'status', {
      directory: '/tmp',
      queuePaused: false,
      pendingCount: 0,
      current: null,
      nativeSession: 'none',
      modelOverride: false,
      thinkingOverride: false
    });
    const records = [
      record(1, 'input.submitted', { inputId: 'first' }),
      help,
      record(3, 'input.submitted', { inputId: 'second' }),
      status
    ];
    const timeline = buildChatTimeline(
      [input('first', 1, 'exec-1'), input('second', 2, 'exec-2')],
      records
    );
    const placement = placeLocalCommands(timeline.turns, records, 'chat-1');
    expect(placement.beforeInput.get('first')).toBeUndefined();
    expect(placement.beforeInput.get('second')?.map((entry) => entry.sequence)).toEqual([2]);
    expect(placement.trailing.map((entry) => entry.sequence)).toEqual([4]);

    const foreign = { ...help, chatId: 'chat-other' };
    expect(localCommandEntries([foreign], 'chat-1')).toEqual([]);
    expect(localCommandEntries([foreign], 'chat-other')).toHaveLength(1);

    const missing = records.filter(
      (row) => !(row.kind === 'input.submitted' && row.data.inputId === 'second')
    );
    const fallback = placeLocalCommands(timeline.turns, missing, 'chat-1');
    expect(fallback.beforeInput.size).toBe(0);
    expect(fallback.trailing.map((entry) => entry.sequence)).toEqual([2, 4]);
  });
});

describe('chat timeline projection', () => {
  it('uses the stream-gap finalText once when the original exchange had no reply deltas', () => {
    const timeline = buildChatTimeline(
      [input('first', 1, 'exec-1')],
      [
        record(1, 'status', { phase: 'connected' }, 'exec-1'),
        record(2, 'status', { gap: 'stream_gap', finalText: '恢复的完整回复', reconciled: true, assistantMessageId: 'msg-1' }, 'exec-1'),
        record(3, 'terminal', { outcome: 'succeeded' }, 'exec-1')
      ]
    );
    expect(timeline.turns).toHaveLength(1);
    expect(timeline.turns[0]?.assistant?.text).toBe('恢复的完整回复');
    expect(timeline.turns[0]?.assistant?.fromStreamGap).toBe(true);
    expect(timeline.turns[0]?.assistant?.terminalOutcome).toBe('succeeded');
  });

  it('joins normal reply deltas and keeps reasoning separate from the answer', () => {
    const timeline = buildChatTimeline(
      [input('second', 1, 'exec-2')],
      [
        record(1, 'reasoning.delta', { delta: '先想' }, 'exec-2'),
        record(2, 'reasoning.delta', { delta: '一下' }, 'exec-2'),
        record(3, 'reply.delta', { delta: '答案' }, 'exec-2'),
        record(4, 'reply.delta', { delta: '正文' }, 'exec-2'),
        record(5, 'terminal', { outcome: 'succeeded' }, 'exec-2')
      ]
    );
    expect(timeline.turns[0]?.assistant?.text).toBe('答案正文');
    expect(timeline.turns[0]?.assistant?.reasoning).toBe('先想一下');
    expect(timeline.turns[0]?.assistant?.fromStreamGap).toBe(false);
  });

  it('shows pending inputs without inventing an assistant turn and detects paused/unknown state', () => {
    const timeline = buildChatTimeline(
      [input('pending', 1, 'exec-3', 'pending'), input('unknown', 2, 'exec-4', 'unknown')],
      [record(1, 'queue.paused', { reasonCode: 'user_stop' })]
    );
    expect(timeline.turns[0]?.assistant).not.toBeNull();
    expect(timeline.turns[0]?.assistant?.text).toBe('');
    expect(timeline.turns[0]?.assistant?.trace.recordCount).toBe(0);
    expect(timeline.pausedReason).toBe('user_stop');
    expect(timeline.hasUnknown).toBe(true);
  });


  it('does not reuse a pause reason after an explicit resume', () => {
    const resumed = buildChatTimeline(
      [input('pending', 1, 'exec-resume', 'pending')],
      [
        record(1, 'queue.paused', { reasonCode: 'user_stop' }),
        record(2, 'queue.resumed', {}),
        record(3, 'input.rejected', { reasonCode: 'directory_not_authorized' })
      ]
    );
    expect(resumed.pausedReason).toBeNull();

    const pausedAgain = buildChatTimeline(
      [input('pending', 2, 'exec-pause', 'pending')],
      [
        record(1, 'queue.paused', { reasonCode: 'user_stop' }),
        record(2, 'queue.resumed', {}),
        record(3, 'queue.paused', { reasonCode: 'directory_not_authorized' })
      ]
    );
    expect(pausedAgain.pausedReason).toBe('directory_not_authorized');
  });

  it('replaces a partial streamed body with the reconciled final text exactly once', () => {
    const timeline = buildChatTimeline(
      [input('partial', 1, 'exec-partial')],
      [
        record(1, 'reply.delta', { delta: 'Hel' }, 'exec-partial'),
        record(2, 'status', { gap: 'stream_gap', finalText: 'Hello', reconciled: true }, 'exec-partial'),
        record(3, 'terminal', { outcome: 'succeeded' }, 'exec-partial')
      ]
    );
    expect(timeline.turns[0]?.assistant?.text).toBe('Hello');
    expect(timeline.turns[0]?.assistant?.fromStreamGap).toBe(true);
  });


  it('replaces only the matching assistant segment and keeps earlier normal output', () => {
    const timeline = buildChatTimeline(
      [input('multiseg', 1, 'exec-multiseg')],
      [
        record(1, 'reply.delta', { delta: '第一段。', assistantMessageId: 'msg-1' }, 'exec-multiseg'),
        record(2, 'reply.delta', { delta: '第二段开始', assistantMessageId: 'msg-2' }, 'exec-multiseg'),
        record(3, 'status', {
          gap: 'stream_gap',
          finalText: '第二段补全。',
          assistantMessageId: 'msg-2',
          reconciled: true
        }, 'exec-multiseg'),
        record(4, 'terminal', { outcome: 'succeeded' }, 'exec-multiseg')
      ]
    );
    expect(timeline.turns[0]?.assistant?.text).toBe('第一段。第二段补全。');
    expect(timeline.turns[0]?.assistant?.fromStreamGap).toBe(true);
  });
  it('aggregates public toolCallId activity and retains the real terminal status', () => {
    const timeline = buildChatTimeline(
      [input('tools', 1, 'exec-tools')],
      [
        record(1, 'tool.start', { toolCallId: 'call-1', name: 'read' }, 'exec-tools'),
        record(2, 'tool.update', { toolCallId: 'call-1', status: 'running' }, 'exec-tools'),
        record(3, 'tool.result', { toolCallId: 'call-1', ok: false }, 'exec-tools'),
        record(4, 'terminal', { outcome: 'failed' }, 'exec-tools')
      ]
    );
    const tools = timeline.turns[0]?.assistant?.tools ?? [];
    expect(tools).toEqual([{ id: 'call-1', name: 'read', status: 'failed', ok: false }]);
  });

  it('keeps model reads on the original loaded-record condition', () => {
    const timeline = buildChatTimeline(
      [input('empty', 1, 'exec-empty', 'accepted'), input('used', 2, 'exec-used')],
      [record(1, 'tool.start', { toolCallId: 'tc-used', name: 'read' }, 'exec-used')]
    );
    expect(modelReadExecutionIds(timeline.turns)).toEqual(['exec-used']);
  });

  it('exposes an empty execution trace entry when execution exists before records', () => {
    const timeline = buildChatTimeline([input('empty', 1, 'exec-empty', 'accepted')], []);
    const assistant = timeline.turns[0]?.assistant;
    expect(assistant).not.toBeNull();
    expect(assistant?.trace.recordCount).toBe(0);
    expect(assistant?.trace.items).toEqual([]);
    expect(assistant?.isRunning).toBe(true);
  });

  it('carries the read-only execution trace and observed usage into the assistant turn', () => {
    const timeline = buildChatTimeline(
      [input('trace', 1, 'exec-trace')],
      [
        record(
          1,
          'tool.start',
          { toolCallId: 'tc-1', name: 'read', input: { path: 'a.txt' } },
          'exec-trace'
        ),
        record(
          2,
          'tool.result',
          { toolCallId: 'tc-1', ok: true, content: [{ type: 'text', text: 'ok' }] },
          'exec-trace'
        ),
        record(
          3,
          'status',
          {
            reconciled: true,
            gap: 'stream_gap',
            usage: { tokens: { input: 3, output: 0 }, cost: 0 }
          },
          'exec-trace'
        ),
        record(4, 'terminal', { outcome: 'succeeded' }, 'exec-trace')
      ]
    );
    const assistant = timeline.turns[0]?.assistant;
    expect(assistant?.tools).toEqual([
      { id: 'tc-1', name: 'read', status: 'ok', ok: true }
    ]);
    expect(assistant?.trace.tools[0]?.output.text).toBe('ok');
    expect(assistant?.trace.usage).toEqual({
      tokens: { input: 3, output: 0 },
      cost: 0,
      source: 'reconciled',
      gap: true
    });
    expect(assistant?.trace.terminalOutcome).toBe('succeeded');
  });

  it('exposes safe approval action, resources and message while pending', () => {
    const timeline = buildChatTimeline(
      [input('approval', 1, 'exec-approval')],
      [
        record(
          1,
          'approval',
          {
            requestId: 'request-1',
            action: 'write',
            resources: ['src/example.ts'],
            message: 'Allow writing this file?',
            status: 'pending'
          },
          'exec-approval'
        )
      ]
    );
    expect(timeline.turns[0]?.assistant?.approval).toEqual({
      requestId: 'request-1',
      status: 'pending',
      action: 'write',
      resources: ['src/example.ts'],
      message: 'Allow writing this file?'
    });
  });
  it('does not expose an action for replied or unknown approval status', () => {
    const replied = buildChatTimeline(
      [input('approval-replied', 1, 'exec-replied')],
      [
        record(
          1,
          'approval',
          {
            requestId: 'request-replied',
            action: 'write',
            resources: ['src/example.ts'],
            status: 'replied'
          },
          'exec-replied'
        )
      ]
    );
    expect(replied.turns[0]?.assistant?.approval).toBeNull();
    expect(replied.turns[0]?.assistant?.approvalRecord).toMatchObject({
      requestId: 'request-replied',
      status: 'replied'
    });

    const unknown = buildChatTimeline(
      [input('approval-unknown', 1, 'exec-unknown')],
      [
        record(
          1,
          'approval',
          {
            requestId: 'request-unknown',
            action: 'write',
            resources: ['src/example.ts'],
            status: 'future'
          },
          'exec-unknown'
        )
      ]
    );
    expect(unknown.turns[0]?.assistant?.approval).toBeNull();
    expect(unknown.turns[0]?.assistant?.approvalRecord).toMatchObject({
      requestId: 'request-unknown',
      status: 'unknown'
    });
  });

  it('does not expose an action for a whitespace-only request id', () => {
    const timeline = buildChatTimeline(
      [input('approval-whitespace', 1, 'exec-whitespace')],
      [
        record(
          1,
          'approval',
          {
            requestId: '   ',
            action: 'write',
            resources: ['src/example.ts'],
            status: 'pending'
          },
          'exec-whitespace'
        )
      ]
    );
    expect(timeline.turns[0]?.assistant?.approval).toBeNull();
    expect(timeline.turns[0]?.assistant?.approvalRecord).toBeNull();
  });

  it('does not expose an action for malformed pending approval evidence', () => {
    const timeline = buildChatTimeline(
      [input('approval-malformed', 1, 'exec-malformed')],
      [
        record(
          1,
          'approval',
          {
            requestId: 'request-malformed',
            action: 'write',
            resources: { path: 'not-an-array' },
            status: 'pending'
          },
          'exec-malformed'
        )
      ]
    );
    expect(timeline.turns[0]?.assistant?.approval).toBeNull();
    expect(timeline.turns[0]?.assistant?.approvalRecord).toBeNull();
  });

  it('selects the newest approval before validating its request id', () => {
    const timeline = buildChatTimeline(
      [input('approval-newest-invalid', 1, 'exec-newest-invalid')],
      [
        record(
          1,
          'approval',
          { requestId: 'request-old', status: 'pending', action: 'read' },
          'exec-newest-invalid'
        ),
        record(
          2,
          'approval',
          { status: 'pending', action: 'write' },
          'exec-newest-invalid'
        )
      ]
    );
    expect(timeline.turns[0]?.assistant?.approval).toBeNull();
    expect(timeline.turns[0]?.assistant?.approvalRecord).toBeNull();
  });

  it('uses the latest approval record for the exact execution', () => {
    const timeline = buildChatTimeline(
      [input('approval-latest', 1, 'exec-latest')],
      [
        record(
          1,
          'approval',
          { requestId: 'request-old', status: 'pending' },
          'exec-latest'
        ),
        record(
          2,
          'approval',
          { requestId: 'request-new', status: 'pending', action: 'read' },
          'exec-latest'
        )
      ]
    );
    expect(timeline.turns[0]?.assistant?.approval).toMatchObject({
      requestId: 'request-new',
      status: 'pending',
      action: 'read'
    });
    expect(timeline.turns[0]?.assistant?.approvalRecord).toMatchObject({
      requestId: 'request-new',
      status: 'pending'
    });
  });

  it('deduplicates and orders records by sequence', () => {
    const merged = mergeRecords(
      [record(2, 'status', { phase: 'running' })],
      [record(1, 'status', { phase: 'connected' }), record(2, 'status', { phase: 'running' }), record(2, 'status', { phase: 'running' })]
    );
    expect(merged.map((item) => item.sequence)).toEqual([1, 2]);
  });

  it('merges inputs by identity and keeps the newest revision from stale refresh snapshots', () => {
    const current = [
      { ...input('first', 1, 'exec-1', 'running'), revision: 4 },
      { ...input('second', 2, 'exec-2', 'pending'), revision: 1 }
    ];
    const stale = [
      { ...input('first', 1, 'exec-1', 'accepted'), revision: 2 },
      { ...input('second', 2, 'exec-2', 'pending'), revision: 1 }
    ];
    const merged = mergeInputs(current, stale);
    expect(merged.map((row) => [row.inputId, row.status, row.revision])).toEqual([
      ['first', 'running', 4],
      ['second', 'pending', 1]
    ]);
    const newer = mergeInputs(merged, [{ ...input('first', 1, 'exec-1', 'succeeded'), revision: 5 }]);
    expect(newer[0]).toMatchObject({ inputId: 'first', status: 'succeeded', revision: 5 });
  });

  it('parses SSE id/data frames and leaves an incomplete tail buffered', () => {
    const parsed = parseSseFrames(
      'id: 4\ndata: {"chatId":"chat-1","sequence":4,"kind":"terminal","data":{},"createdAt":"x"}\n\n' +
      'id: 5\ndata: {"chatId":"chat-1","sequence":5,"k'
    );
    expect(parsed.frames).toHaveLength(1);
    expect(parsed.frames[0]?.id).toBe(4);
    expect(parsed.frames[0]?.data?.sequence).toBe(4);
    expect(parsed.rest).toContain('id: 5');
  });
});

function boundaryRecord(
  sequence: number,
  overrides: Record<string, unknown> = {}
): ChatRecord {
  return record(sequence, 'chat.context_boundary', {
    operationId: `op-boundary-${sequence}`,
    unavailableInputId: 'input-1',
    unavailableExecutionId: 'exec-failed',
    roleId: 'role-1',
    runtimeId: 'runtime-1',
    directory: '/tmp/work',
    revision: 2,
    reasonCode: 'session_resume_not_found',
    queuePaused: true,
    queueResumed: false,
    next: 'explicit_input_and_resume',
    fromNativeSessionRef: {
      runtimeId: 'runtime-1',
      sessionId: 'ses-never-render'
    },
    ...overrides
  });
}

describe('context boundary projection', () => {
  it('projects one whitelisted boundary per sequence without native session ids', () => {
    const entries = contextBoundaryEntries(
      [
        boundaryRecord(9),
        boundaryRecord(9),
        boundaryRecord(7, { queueResumed: true })
      ],
      'chat-1'
    );
    expect(entries.map((entry) => [entry.sequence, entry.queueResumed])).toEqual([
      [7, true],
      [9, false]
    ]);
    expect(JSON.stringify(entries)).not.toContain('ses-never-render');
    expect(JSON.stringify(entries)).not.toContain('fromNativeSessionRef');
  });

  it('drops malformed or partially native boundary records', () => {
    const entries = contextBoundaryEntries(
      [
        boundaryRecord(1, { directory: '' }),
        boundaryRecord(2, { queuePaused: false }),
        boundaryRecord(3, { reasonCode: 'other' }),
        boundaryRecord(4, { revision: 0 }),
        boundaryRecord(5, { unavailableExecutionId: '' }),
        {
          chatId: 'chat-1',
          sequence: 6,
          kind: 'chat.context_boundary',
          data: { sessionId: 'ses-only' },
          createdAt: '2026-11-17T00:00:00.000Z'
        }
      ],
      'chat-1'
    );
    expect(entries).toEqual([]);
  });

  it('places boundaries before their authoritative input anchor and keeps the rest trailing', () => {
    const turns = [
      { input: input('input-1', 1, 'exec-1') },
      { input: input('input-2', 2, 'exec-2') }
    ];
    const placement = placeContextBoundaries(
      turns,
      [
        record(1, 'input.submitted', { inputId: 'input-1' }),
        boundaryRecord(3),
        record(5, 'input.submitted', { inputId: 'input-2' }),
        boundaryRecord(6)
      ],
      'chat-1'
    );
    expect(placement.count).toBe(2);
    expect(placement.beforeInput.has('input-1')).toBe(false);
    expect(placement.beforeInput.get('input-2')?.map((entry) => entry.sequence)).toEqual([
      3
    ]);
    expect(placement.trailing.map((entry) => entry.sequence)).toEqual([6]);
  });

  it('keeps an observed valid boundary when a stale page repeats its sequence with malformed data', () => {
    const valid = boundaryRecord(12);
    const malformed = boundaryRecord(12, { directory: '' });
    expect(mergeRecords([valid], [malformed])).toEqual([valid]);
    expect(mergeRecords([malformed], [valid])).toEqual([valid]);
  });

  it('marks a same-sequence valid boundary conflict and never uses either proof', () => {
    const first = boundaryRecord(12);
    const second = boundaryRecord(12, {
      directory: '/tmp/other',
      unavailableExecutionId: 'exec-other'
    });
    const merged = mergeRecords([first], [second]);
    expect(contextBoundaryEntries(merged, 'chat-1')).toEqual([]);
    expect(mergeRecords(merged, [first])).toEqual(merged);
    expect(mergeRecords(merged, [second])).toEqual(merged);
  });

  it('keeps conflicted operationIds polluted across other sequences after a same-sequence conflict', () => {
    const unrelated = boundaryRecord(5, { operationId: 'op-unrelated' });
    const first = boundaryRecord(12, {
      operationId: 'op-shared',
      unavailableExecutionId: 'exec-a'
    });
    const conflicting = boundaryRecord(12, {
      operationId: 'op-shared',
      unavailableExecutionId: 'exec-b'
    });
    const duplicateAtNextSeq = boundaryRecord(13, {
      operationId: 'op-shared',
      unavailableExecutionId: 'exec-b'
    });
    const merged = mergeRecords([unrelated, first], [conflicting, duplicateAtNextSeq]);
    const evidence = contextBoundaryEvidence(merged, 'chat-1');
    expect(evidence.conflicts).toContain('op-shared');
    expect(evidence.entries.map((entry) => entry.operationId)).toEqual(['op-unrelated']);

    const thirdOpAtSameSeq = boundaryRecord(12, {
      operationId: 'op-third',
      unavailableExecutionId: 'exec-c'
    });
    const thirdOpAtNextSeq = boundaryRecord(14, {
      operationId: 'op-third',
      unavailableExecutionId: 'exec-c'
    });
    const mergedAgain = mergeRecords(merged, [thirdOpAtSameSeq, thirdOpAtNextSeq]);
    const evidenceAgain = contextBoundaryEvidence(mergedAgain, 'chat-1');
    expect(evidenceAgain.conflicts).toEqual(['op-shared', 'op-third']);
    expect(evidenceAgain.entries.map((entry) => entry.operationId)).toEqual(['op-unrelated']);
  });

  it('does not let an external literal data.conflict payload overwrite an observed valid boundary', () => {
    const valid = boundaryRecord(12);
    const spoofedConflict: ChatRecord = {
      chatId: 'chat-1',
      sequence: 12,
      kind: 'chat.context_boundary',
      data: { conflict: true },
      createdAt: '2026-11-17T00:00:00.000Z'
    };
    const afterSpoof = mergeRecords([valid], [spoofedConflict]);
    expect(afterSpoof).toEqual([valid]);
    expect(contextBoundaryEntries(afterSpoof, 'chat-1').map((entry) => entry.sequence)).toEqual([
      12
    ]);
    const repaired = mergeRecords([spoofedConflict], [valid]);
    expect(repaired).toEqual([valid]);
    expect(contextBoundaryEntries(repaired, 'chat-1').map((entry) => entry.sequence)).toEqual([
      12
    ]);
  });

  it('falls back to trailing placement when any turn lacks an anchor', () => {
    const placement = placeContextBoundaries(
      [
        { input: input('input-1', 1, 'exec-1') },
        { input: input('input-2', 2, 'exec-2') }
      ],
      [
        record(1, 'input.submitted', { inputId: 'input-1' }),
        boundaryRecord(3)
      ],
      'chat-1'
    );
    expect(placement.beforeInput.size).toBe(0);
    expect(placement.trailing.map((entry) => entry.sequence)).toEqual([3]);
  });
});

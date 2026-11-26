// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ExecutionTracePanel } from '../src/features/chat/ChatWorkspace.js';
import { chatApi } from '../src/shared/api/client.js';
import { applyExecutionSnapshot, buildExecutionTrace, previewOf } from '../src/features/chat/trace.js';
import type { ChatRecord, ExecutionSnapshot } from '../src/features/chat/types.js';

const at = '2026-11-26T00:00:00.000Z';
const executionId = 'exec-1';
const otherExecution = 'exec-2';

function record(
  runtimeSequence: number,
  kind: string,
  data: Readonly<Record<string, unknown>>,
  execution = executionId
): ChatRecord {
  return {
    chatId: 'chat-1',
    sequence: runtimeSequence,
    executionId: execution,
    runtimeSequence,
    kind,
    data,
    createdAt: at
  };
}

function legacyRecord(
  sequence: number,
  kind: string,
  data: Readonly<Record<string, unknown>>,
  execution = executionId
): ChatRecord {
  return {
    chatId: 'chat-1',
    sequence,
    executionId: execution,
    kind,
    data,
    createdAt: at
  };
}

function snapshot(overrides: Partial<ExecutionSnapshot> = {}): ExecutionSnapshot {
  return {
    contractVersion: 'workbench.v1',
    executionId,
    runtimeId: 'runtime-1',
    state: 'succeeded',
    requestedModel: { providerId: 'fixture', modelId: 'requested', variant: 'max' },
    lastEventSequence: 10,
    ...overrides
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('W12 execution trace projection', () => {
  it('merges only the exact real toolCallId and preserves terminal status', () => {
    const trace = buildExecutionTrace(
      [
        record(1, 'tool.start', {
          assistantMessageId: 'msg-1',
          toolCallId: 'tc-real',
          name: 'read',
          input: { path: 'a.txt' }
        }),
        record(2, 'tool.update', {
          assistantMessageId: 'msg-1',
          toolCallId: 'tc-real',
          metadata: { progress: 1 }
        }),
        record(3, 'tool.result', {
          assistantMessageId: 'msg-1',
          toolCallId: 'tc-real',
          ok: true,
          content: [{ type: 'text', text: 'done' }]
        })
      ],
      executionId
    );
    expect(trace.tools).toHaveLength(1);
    expect(trace.tools[0]).toMatchObject({
      toolCallId: 'tc-real',
      name: 'read',
      status: 'completed',
      ok: true,
      identity: 'exact',
      startMissing: false,
      resultMissing: false
    });
    expect(trace.tools[0]!.input).toMatchObject({ state: 'available', format: 'json' });
    expect(trace.tools[0]!.input.text).toContain('a.txt');
    expect(trace.tools[0]!.output).toMatchObject({ state: 'available', text: 'done' });
    expect(trace.tools[0]!.fragments.map((fragment) => fragment.label)).toEqual([
      '开始',
      '更新',
      '结果（成功）'
    ]);
  });

  it('keeps same-name calls with different real IDs separate', () => {
    const trace = buildExecutionTrace(
      [
        record(1, 'tool.start', { toolCallId: 'tc-a', name: 'read' }),
        record(2, 'tool.start', { toolCallId: 'tc-b', name: 'read' })
      ],
      executionId
    );
    expect(trace.tools).toHaveLength(2);
    expect(trace.tools.map((tool) => tool.toolCallId).sort()).toEqual(['tc-a', 'tc-b']);
  });

  it('does not merge the same ID across executions', () => {
    const trace = buildExecutionTrace(
      [
        record(1, 'tool.start', { toolCallId: 'tc-shared', name: 'read' }),
        record(1, 'tool.result', { toolCallId: 'tc-shared', ok: true }, otherExecution)
      ],
      executionId
    );
    expect(trace.tools).toHaveLength(1);
    expect(trace.tools[0]!.fragments).toHaveLength(1);
  });

  it('does not merge the same ID from another Chat', () => {
    const trace = buildExecutionTrace(
      [
        record(1, 'tool.start', { toolCallId: 'tc-chat', name: 'read' }),
        { ...record(1, 'tool.result', { toolCallId: 'tc-chat', ok: true }), chatId: 'chat-2' }
      ],
      executionId,
      undefined,
      'chat-1'
    );
    expect(trace.tools).toHaveLength(1);
    expect(trace.tools[0]!.fragments).toHaveLength(1);
    expect(trace.tools[0]!.resultMissing).toBe(true);
  });

  it('binds fields to the event kinds that actually project them', () => {
    const trace = buildExecutionTrace(
      [
        record(1, 'tool.start', { toolCallId: 'tc-fields', name: 'read', input: 'real input' }),
        record(2, 'tool.result', { toolCallId: 'tc-fields', ok: true, content: 'real output' }),
        record(3, 'tool.start', {
          toolCallId: 'tc-fields',
          name: 'read',
          content: 'not a result field',
          input: 'later input'
        }),
        record(4, 'tool.result', {
          toolCallId: 'tc-fields',
          ok: true,
          input: 'not an input field',
          content: 'new output',
          error: 'real error'
        })
      ],
      executionId
    );
    expect(trace.tools[0]!.input.text).toBe('later input');
    expect(trace.tools[0]!.output.text).toBe('new output');
    expect(trace.tools[0]!.error.text).toBe('real error');
    expect(trace.tools[0]!.output.text).not.toContain('not a result field');
    expect(trace.tools[0]!.input.text).not.toContain('not an input field');
  });

  it('does not mistake an ordinary structured input for a truncation envelope', () => {
    const projected = previewOf({ truncated: true, preview: '普通值', count: 0 });
    expect(projected).toMatchObject({ state: 'available', format: 'json' });
    expect(projected.text).toContain('count');
  });

  it('orders mixed persistent records by Chat sequence and keeps legacy tool rows', () => {
    const trace = buildExecutionTrace(
      [
        {
          ...legacyRecord(11, 'tool.result', {
            toolCallId: 'tc-new',
            ok: true,
            content: 'new'
          }),
          runtimeSequence: 1
        },
        legacyRecord(10, 'tool.start', { name: 'legacy-tool', input: 'old' })
      ],
      executionId,
      undefined,
      'chat-1'
    );
    expect(trace.recordCount).toBe(2);
    expect(trace.tools.map((tool) => tool.name)).toEqual(['legacy-tool', '工具']);
    expect(trace.tools.map((tool) => tool.firstSequence)).toEqual([10, 11]);
  });

  it('exposes public text/reasoning phase rows but skips no loaded record silently', () => {
    const trace = buildExecutionTrace(
      [
        record(1, 'status', { phase: 'text' }),
        record(2, 'status', { phase: 'text.ended' }),
        record(3, 'status', { phase: 'reasoning' }),
        record(4, 'status', { phase: 'reasoning.ended' }),
        record(5, 'reply.delta', { assistantMessageId: 'msg-1', delta: 'reply' })
      ],
      executionId
    );
    expect(trace.events.map((event) => event.label)).toEqual(
      expect.arrayContaining(['正文开始', '正文结束', '思考开始', '思考结束'])
    );
  });

  it('does not report an ended execution tool as still running', () => {
    const trace = buildExecutionTrace(
      [
        record(1, 'tool.start', { toolCallId: 'tc-ended', name: 'read' }),
        record(2, 'terminal', { outcome: 'failed' })
      ],
      executionId
    );
    expect(trace.tools[0]).toMatchObject({
      status: 'unknown',
      resultMissing: true,
      startMissing: false
    });
    const updateOnly = buildExecutionTrace(
      [record(1, 'tool.update', { toolCallId: 'tc-update', name: 'read' })],
      executionId
    );
    expect(updateOnly.tools[0]!.startMissing).toBe(true);
  });

  it('uses an existing terminal snapshot without treating an unfinished tool as running', () => {
    const trace = buildExecutionTrace(
      [record(1, 'tool.start', { toolCallId: 'tc-snapshot', name: 'read' })],
      executionId
    );
    const view = applyExecutionSnapshot(trace, snapshot({ state: 'failed' }));
    expect(view.tools[0]).toMatchObject({
      status: 'unknown',
      resultMissing: true
    });
    expect(view.tools[0]!.status).not.toBe('in_progress');
    const direct = buildExecutionTrace(
      [record(1, 'tool.start', { toolCallId: 'tc-direct', name: 'read' })],
      executionId,
      snapshot({ state: 'interrupted' })
    );
    expect(direct.tools[0]!.status).toBe('unknown');
    expect(direct.tools[0]!.resultMissing).toBe(true);
  });

  it('keeps delimiter-like tool identities distinct through snapshot backfill', () => {
    const trace = buildExecutionTrace(
      [
        record(1, 'tool.start', {
          assistantMessageId: 'a',
          toolCallId: 'b:c',
          name: 'first',
          input: 'only-first'
        }),
        record(2, 'tool.start', {
          assistantMessageId: 'a:b',
          toolCallId: 'c',
          name: 'second',
          input: 'second-input'
        }),
        record(3, 'tool.result', {
          assistantMessageId: 'a:b',
          toolCallId: 'c',
          ok: true,
          content: 'only-second'
        })
      ],
      executionId
    );
    expect(trace.tools).toHaveLength(2);
    expect(new Set(trace.tools.map((tool) => tool.key)).size).toBe(2);
    expect(trace.tools.map((tool) => tool.toolCallId)).toEqual(['b:c', 'c']);

    const view = applyExecutionSnapshot(trace, snapshot({ state: 'succeeded' }));
    expect(view.tools[0]).toMatchObject({
      status: 'unknown',
      resultMissing: true,
      input: { text: 'only-first' },
      output: { state: 'missing', text: null }
    });
    expect(view.tools[1]).toMatchObject({
      status: 'completed',
      resultMissing: false,
      output: { text: 'only-second' }
    });
    expect(view.tools[0]!.input.text).not.toBe('second-input');
    expect(view.tools[1]!.output.text).not.toBe('only-first');

    const itemKeys = view.items
      .filter((item): item is Extract<(typeof view.items)[number], { kind: 'tool' }> => item.kind === 'tool')
      .map((item) => item.tool.key);
    expect(itemKeys).toEqual(view.tools.map((tool) => tool.key));
    expect(new Set(itemKeys).size).toBe(2);

    render(
      createElement(ExecutionTracePanel, {
        trace: view,
        snapshot: snapshot({ state: 'succeeded' })
      })
    );
    fireEvent.click(screen.getByRole('button', { name: /执行记录/ }));
    expect(screen.getAllByText('only-first').length).toBeGreaterThan(0);
    expect(screen.getAllByText('only-second').length).toBeGreaterThan(0);
    expect(screen.getAllByText('second-input').length).toBeGreaterThan(0);
  });

  it('stops scanning a long reply once the byte limit is crossed', () => {
    let visited = 0;
    const iterator = vi
      .spyOn(String.prototype, Symbol.iterator as never)
      .mockImplementation(function* (this: string) {
        for (let index = 0; index < this.length; index += 1) {
          visited += 1;
          yield this[index]!;
        }
      } as never);
    try {
      const preview = previewOf('x'.repeat(102400));
      expect(preview.state).toBe('truncated');
      expect(new TextEncoder().encode(preview.text ?? '')).toHaveLength(8192);
      expect(visited).toBeLessThanOrEqual(8193);
      expect(visited).toBeGreaterThan(0);

      const exact = previewOf('x'.repeat(8192));
      expect(exact.state).toBe('available');
      expect(exact.text).toHaveLength(8192);
      expect(previewOf('short').state).toBe('available');
    } finally {
      iterator.mockRestore();
    }
  });

  it('bounds long aggregated replies and multibyte text in one pass', () => {
    const records = Array.from({ length: 100 }, (_, index) =>
      record(index + 1, 'reply.delta', {
        assistantMessageId: 'msg-long',
        delta: 'x'.repeat(1024)
      })
    );
    records.push(
      record(101, 'reply.delta', {
        assistantMessageId: 'msg-multi',
        delta: '你'.repeat(5000)
      })
    );
    const trace = buildExecutionTrace(records, executionId);
    for (const event of trace.events.filter((candidate) => candidate.kind === 'reply')) {
      expect(event.preview?.state).toBe('truncated');
      expect(new TextEncoder().encode(event.preview?.text ?? '').length).toBeLessThanOrEqual(8192);
      expect(event.preview?.text?.includes('�')).toBe(false);
    }
    const boundary = previewOf(`${'a'.repeat(8179)}${'😀'.repeat(10)}`);
    expect(boundary.state).toBe('truncated');
    expect(new TextEncoder().encode(boundary.text ?? '')).toHaveLength(8192);
    expect(boundary.text?.endsWith('…[truncated]')).toBe(true);
    expect(boundary.text?.includes('�')).toBe(false);
    expect(previewOf(`${'a'.repeat(8178)}${'😀'.repeat(2)}`).state).toBe('available');
  });

  it('does not re-encode long prefixes when bounding a preview', () => {
    const encoder = vi.spyOn(TextEncoder.prototype, 'encode');
    try {
      previewOf('x'.repeat(20000));
      const encodedCharacters = encoder.mock.calls.reduce(
        (total, [value]) => total + value.length,
        0
      );
      expect(encodedCharacters).toBeLessThan(100);
    } finally {
      encoder.mockRestore();
    }
  });

  it('bounds the final displayed and copyable reply preview by UTF-8 bytes', () => {
    const trace = buildExecutionTrace(
      [
        record(1, 'reply.delta', { assistantMessageId: 'msg-1', delta: 'x'.repeat(5000) }),
        record(2, 'reply.delta', { assistantMessageId: 'msg-1', delta: 'y'.repeat(5000) })
      ],
      executionId
    );
    const reply = trace.events.find((event) => event.kind === 'reply');
    expect(reply?.preview?.state).toBe('truncated');
    expect(new TextEncoder().encode(reply?.preview?.text ?? '').length).toBeLessThanOrEqual(8192);
    expect(reply?.preview?.text?.endsWith('…[truncated]')).toBe(true);
  });

  it('splits conflicting assistant identities and leaves ambiguous fragments separate', () => {
    const trace = buildExecutionTrace(
      [
        record(1, 'tool.start', { assistantMessageId: 'msg-a', toolCallId: 'tc-shared', name: 'read' }),
        record(2, 'tool.result', { assistantMessageId: 'msg-b', toolCallId: 'tc-shared', ok: true }),
        record(3, 'tool.result', { toolCallId: 'tc-shared', ok: false })
      ],
      executionId
    );
    expect(trace.tools).toHaveLength(3);
    expect(trace.tools.filter((tool) => tool.identity === 'exact')).toHaveLength(2);
    expect(trace.tools.filter((tool) => tool.identity === 'ambiguous')).toHaveLength(1);
  });

  it('uses the unique compatible assistant identity when one fragment omits it', () => {
    const trace = buildExecutionTrace(
      [
        record(1, 'tool.start', { assistantMessageId: 'msg-a', toolCallId: 'tc-one', name: 'read' }),
        record(2, 'tool.result', { toolCallId: 'tc-one', ok: true })
      ],
      executionId
    );
    expect(trace.tools).toHaveLength(1);
    expect(trace.tools[0]).toMatchObject({ identity: 'exact', assistantMessageId: 'msg-a' });
  });

  it('never invents or merges identity when the native ID is missing', () => {
    const trace = buildExecutionTrace(
      [
        record(1, 'tool.start', { name: 'read', input: 'a' }),
        record(2, 'tool.result', { name: 'read', ok: true, content: 'b' })
      ],
      executionId
    );
    expect(trace.tools).toHaveLength(2);
    expect(trace.tools.every((tool) => tool.identity === 'missing')).toBe(true);
    expect(new Set(trace.tools.map((tool) => tool.key)).size).toBe(2);
    expect(trace.tools.some((tool) => tool.toolCallId !== null)).toBe(false);
  });

  it('does not regress a result that appears before its start or duplicate page rows', () => {
    const trace = buildExecutionTrace(
      [
        record(3, 'tool.result', { toolCallId: 'tc-late', ok: false }),
        record(1, 'tool.start', { toolCallId: 'tc-late', name: 'read' }),
        record(1, 'tool.start', { toolCallId: 'tc-late', name: 'duplicate' })
      ],
      executionId
    );
    expect(trace.tools).toHaveLength(1);
    expect(trace.tools[0]).toMatchObject({
      status: 'failed',
      ok: false,
      startMissing: false,
      resultMissing: false
    });
    expect(trace.tools[0]!.fragments).toHaveLength(2);
  });

  it('distinguishes missing, available zero/false/empty, truncated, omitted and redacted previews', () => {
    expect(previewOf(undefined)).toMatchObject({ state: 'missing', text: null });
    expect(previewOf(0)).toMatchObject({ state: 'available', text: '0' });
    expect(previewOf(false)).toMatchObject({ state: 'available', text: 'false' });
    expect(previewOf('')).toMatchObject({ state: 'available', text: '' });
    expect(previewOf('abc…[truncated]')).toMatchObject({
      state: 'truncated',
      reason: 'content_truncated'
    });
    expect(previewOf({ truncated: true, preview: '{"a":1}' })).toMatchObject({
      state: 'truncated',
      format: 'json'
    });
    expect(previewOf('[OMITTED]')).toMatchObject({
      state: 'omitted',
      text: null,
      reason: 'content_omitted'
    });
    expect(previewOf('[REDACTED]')).toMatchObject({
      state: 'redacted',
      text: '[REDACTED]'
    });
    expect(previewOf({ nested: '[REDACTED]', safe: 'visible' }).text).toContain('[REDACTED]');
  });

  it('does not render unknown record data or an unprojected secret sentinel', () => {
    const trace = buildExecutionTrace(
      [
        record(1, 'unknown', { secret: 'SENTINEL_DO_NOT_RENDER', headers: 'x' }),
        record(2, 'tool.start', {
          toolCallId: 'tc-secret',
          name: 'read',
          input: '[REDACTED]'
        })
      ],
      executionId
    );
    expect(trace.hasUnknown).toBe(true);
    expect(JSON.stringify(trace)).not.toContain('SENTINEL_DO_NOT_RENDER');
    expect(trace.tools[0]!.input).toMatchObject({ state: 'redacted' });
  });

  it('reads observed usage only, preserves zero, and does not sum cumulative snapshots', () => {
    const first = buildExecutionTrace(
      [
        record(1, 'status', {
          reconciled: true,
          gap: 'stream_gap',
          usage: { tokens: { input: 10, output: 0, reasoning: 0, cache: { read: 2 } }, cost: 0 }
        })
      ],
      executionId
    );
    expect(first.usage).toEqual({
      tokens: { input: 10, output: 0, reasoning: 0, cacheRead: 2 },
      cost: 0,
      source: 'reconciled',
      gap: true
    });
    const last = buildExecutionTrace(
      [
        record(1, 'status', { usage: { tokens: { input: 10 } } }),
        record(2, 'status', { usage: { tokens: { input: 20 } } })
      ],
      executionId
    );
    expect(last.usage?.tokens?.input).toBe(20);
    expect(last.usage?.tokens).not.toHaveProperty('output');
    expect(buildExecutionTrace([record(1, 'status', {})], executionId).usage).toBeNull();
    const flat = buildExecutionTrace(
      [record(1, 'status', { usage: { tokens: { cacheRead: 0, cacheWrite: 2 } } })],
      executionId
    );
    expect(flat.usage).toEqual({
      tokens: { cacheRead: 0, cacheWrite: 2 },
      source: 'status',
      gap: false
    });
  });

  it('keeps requested and reported model separate and never backfills reported', () => {
    const missing = buildExecutionTrace([], executionId, snapshot());
    expect(missing.requestedModel).toEqual({
      providerId: 'fixture',
      modelId: 'requested',
      variant: 'max'
    });
    expect(missing.reportedModel).toBeUndefined();
    const reported = buildExecutionTrace(
      [],
      executionId,
      snapshot({ reportedModel: { providerId: 'fixture', modelId: 'reported' } })
    );
    expect(reported.reportedModel).toEqual({ providerId: 'fixture', modelId: 'reported' });
  });

  it('keeps event order, compact reply/reasoning and gap/terminal facts', () => {
    const trace = buildExecutionTrace(
      [
        record(1, 'reply.delta', { assistantMessageId: 'msg-1', delta: 'a' }),
        record(2, 'reply.delta', { assistantMessageId: 'msg-1', delta: 'b' }),
        record(3, 'reasoning.delta', { assistantMessageId: 'msg-1', delta: 'think' }),
        record(4, 'status', { phase: 'running' }),
        record(5, 'status', { reconciled: true, gap: 'stream_gap', finalText: 'final' }),
        record(6, 'terminal', { outcome: 'succeeded' })
      ],
      executionId
    );
    expect(trace.events.find((event) => event.kind === 'reply')?.preview?.text).toBe('ab');
    expect(trace.events.find((event) => event.kind === 'reasoning')?.preview?.text).toBe('think');
    expect(trace.hasGap).toBe(true);
    expect(trace.terminalOutcome).toBe('succeeded');
    expect(trace.items.map((item) => (item.kind === 'event' ? item.event.order : item.tool.firstSequence))).toEqual([
      1, 3, 4, 5, 6
    ]);
  });

  it('opens the existing execution trace without requesting a turn snapshot', () => {
    const load = vi.spyOn(chatApi, 'getChatTurnSnapshot');
    const trace = buildExecutionTrace(
      [record(1, 'tool.start', { toolCallId: 'tc-no-auto', name: 'read' })],
      executionId
    );
    render(
      createElement(ExecutionTracePanel, {
        trace,
        snapshot: snapshot(),
        chatId: 'chat-1'
      })
    );
    fireEvent.click(screen.getByRole('button', { name: /执行记录/ }));
    expect(load).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '本轮快照差异' })).toBeVisible();
    load.mockRestore();
  });

  it('shows long traces in bounded batches without losing real rows', () => {
    const records = Array.from({ length: 30 }, (_, index) =>
      record(1 + index, 'tool.start', {
        toolCallId: `tc-${index}`,
        name: `tool-${index}`
      })
    );
    const trace = buildExecutionTrace(records, executionId);
    render(createElement(ExecutionTracePanel, { trace, snapshot: snapshot() }));
    fireEvent.click(screen.getByRole('button', { name: /执行记录/ }));
    expect(screen.getByText('tool-23')).toBeVisible();
    expect(screen.queryByText('tool-24')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /显示更多/ }));
    expect(screen.getByText('tool-24')).toBeVisible();
    expect(screen.getByText('tool-29')).toBeVisible();
  });

  it('keeps unknown tool status separate from execution success', () => {
    const trace = buildExecutionTrace(
      [
        record(1, 'tool.start', { toolCallId: 'tc-unknown', name: 'check' }),
        record(2, 'tool.result', { toolCallId: 'tc-unknown', content: 'no status' }),
        record(3, 'terminal', { outcome: 'succeeded' })
      ],
      executionId
    );
    expect(trace.tools[0]).toMatchObject({ status: 'unknown', ok: null, resultMissing: false });
    expect(trace.terminalOutcome).toBe('succeeded');
  });

  it('renders a terminal-snapshot tool as unknown, not in progress', () => {
    const trace = buildExecutionTrace(
      [record(1, 'tool.start', { toolCallId: 'tc-snapshot-view', name: 'read' })],
      executionId
    );
    render(
      createElement(ExecutionTracePanel, {
        trace,
        snapshot: snapshot({ state: 'failed' })
      })
    );
    fireEvent.click(screen.getByRole('button', { name: /执行记录/ }));
    expect(screen.getByText('状态未知')).toBeVisible();
    expect(screen.queryByText('进行中')).not.toBeInTheDocument();
  });

  it('does not project fields outside each tool-kind whitelist anywhere in the trace', () => {
    const trace = buildExecutionTrace(
      [
        record(1, 'tool.mystery', {
          toolCallId: 'tc-mystery',
          name: 'mystery',
          input: 'SENTINEL_UNKNOWN_INPUT',
          content: 'SENTINEL_UNKNOWN_CONTENT',
          error: 'SENTINEL_UNKNOWN_ERROR'
        }),
        record(2, 'tool.start', {
          toolCallId: 'tc-known',
          name: 'known',
          input: 'visible input',
          content: 'SENTINEL_START_CONTENT',
          error: 'SENTINEL_START_ERROR',
          output: 'SENTINEL_START_OUTPUT'
        }),
        record(3, 'tool.result', {
          toolCallId: 'tc-known',
          ok: true,
          input: 'SENTINEL_RESULT_INPUT',
          content: 'visible output',
          error: 'SENTINEL_RESULT_ERROR'
        })
      ],
      executionId
    );
    expect(trace.tools[0]!.fragments[0]!.preview).toBeNull();
    const serialized = JSON.stringify(trace);
    for (const sentinel of [
      'SENTINEL_UNKNOWN_INPUT',
      'SENTINEL_UNKNOWN_CONTENT',
      'SENTINEL_UNKNOWN_ERROR',
      'SENTINEL_START_CONTENT',
      'SENTINEL_START_ERROR',
      'SENTINEL_START_OUTPUT',
      'SENTINEL_RESULT_INPUT'
    ]) {
      expect(serialized).not.toContain(sentinel);
    }
    expect(trace.tools[1]!.input.text).toBe('visible input');
    expect(trace.tools[1]!.output.text).toBe('visible output');
    expect(trace.tools[1]!.error.text).toBe('SENTINEL_RESULT_ERROR');
  });

  it('does not render an unknown record payload in the panel', () => {
    const trace = buildExecutionTrace(
      [record(1, 'unknown', { secret: 'SENTINEL_DOM_LEAK', headers: 'x' })],
      executionId
    );
    render(createElement(ExecutionTracePanel, { trace, snapshot: snapshot() }));
    fireEvent.click(screen.getByRole('button', { name: /执行记录/ }));
    expect(screen.queryByText(/SENTINEL_DOM_LEAK/)).not.toBeInTheDocument();
    expect(screen.getByText(/未识别执行记录/)).toBeVisible();
  });

  it('renders an accessible trace trigger and copies only the visible bounded preview', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    });
    const trace = buildExecutionTrace(
      [
        record(1, 'tool.start', {
          toolCallId: 'tc-copy',
          name: 'read',
          input: 'x'.repeat(20)
        })
      ],
      executionId
    );
    render(createElement(ExecutionTracePanel, { trace, snapshot: snapshot() }));
    const trigger = screen.getByRole('button', { name: /执行记录/ });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('region', { name: '执行记录' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '复制输入预览' }));
    expect(writeText).toHaveBeenCalledWith('x'.repeat(20));
    expect(screen.getByRole('button', { name: '收起' })).toBeVisible();
  });
});

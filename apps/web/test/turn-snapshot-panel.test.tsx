// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TurnSnapshotPanel } from '../src/features/chat/TurnSnapshotPanel.js';
import type { ChatTurnSnapshot } from '../src/features/chat/types.js';

const CHAT = '11111111-1111-4111-8111-111111111111';
const EXECUTION = '22222222-2222-4222-8222-222222222222';
const OTHER_CHAT = '33333333-3333-4333-8333-333333333333';
const OTHER_EXECUTION = '44444444-4444-4444-8444-444444444444';

function ready(executionId = EXECUTION): ChatTurnSnapshot {
  return {
    executionId,
    source: 'native-turn-snapshot',
    status: 'ready',
    observedAt: '2026-11-26T00:00:00.000Z',
    files: [
      {
        file: 'src/a.ts',
        status: 'modified',
        additions: 2,
        deletions: 1,
        patchStatus: 'available',
        patch: '@@ -1 +1 @@\n-old\n+new',
        more: false
      }
    ],
    more: false,
    truncated: false
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('W12 turn snapshot panel', () => {
  it('does not fetch on mount and fetches once on explicit open', async () => {
    const load = vi.fn(async () => ready());
    render(createTurnSnapshotPanel(load));
    expect(load).not.toHaveBeenCalled();
    expect(screen.queryByText(/读取中/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '本轮快照差异' }));
    expect(load).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('src/a.ts')).toBeVisible();
    expect(screen.getByText(/Native turn snapshot/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '收起' }));
    expect(screen.queryByText('src/a.ts')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '本轮快照差异' })).toHaveFocus();
  });

  it('shows a pending result without files or raw detail', async () => {
    const load = vi.fn(async (): Promise<ChatTurnSnapshot> => ({
      executionId: EXECUTION,
      source: 'native-turn-snapshot',
      status: 'pending',
      reasonCode: 'turn_in_progress'
    }));
    render(createTurnSnapshotPanel(load));
    fireEvent.click(screen.getByRole('button', { name: '本轮快照差异' }));
    expect(await screen.findByText('本轮仍在进行中，尚无最终快照。')).toBeVisible();
  });

  it('cancels and ignores an old Chat response after ownership changes', async () => {
    let release: ((value: ChatTurnSnapshot) => void) | undefined;
    const load = vi.fn(
      () =>
        new Promise<ChatTurnSnapshot>((resolve) => {
          release = resolve;
        })
    );
    const { rerender } = render(createTurnSnapshotPanel(load));
    fireEvent.click(screen.getByRole('button', { name: '本轮快照差异' }));
    expect(load).toHaveBeenCalledTimes(1);
    rerender(
      <TurnSnapshotPanel
        chatId={OTHER_CHAT}
        executionId={OTHER_EXECUTION}
        load={load}
      />
    );
    release?.(ready());
    await waitFor(() => expect(screen.queryByText('src/a.ts')).not.toBeInTheDocument());
    expect(load).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '本轮快照差异' })).toHaveAttribute(
      'aria-expanded',
      'false'
    );
  });

  it('states empty, omitted and truncated limits honestly', async () => {
    const load = vi.fn(async (): Promise<ChatTurnSnapshot> => ({
      executionId: EXECUTION,
      source: 'native-turn-snapshot',
      status: 'ready',
      observedAt: '2026-11-26T00:00:00.000Z',
      files: [
        {
          file: 'src/omitted.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          patchStatus: 'omitted',
          more: true
        }
      ],
      more: true,
      truncated: true
    }));
    render(createTurnSnapshotPanel(load));
    fireEvent.click(screen.getByRole('button', { name: '本轮快照差异' }));
    expect(await screen.findByText('src/omitted.ts')).toBeVisible();
    expect(screen.getByText(/无可用正文预览/)).toBeVisible();
    expect(screen.getByText(/有差异条目未显示/)).toBeVisible();
    expect(screen.getByText(/以上不是完整差异/)).toBeVisible();
  });

  it('does not claim an empty response when all entries were filtered', async () => {
    const load = vi.fn(async (): Promise<ChatTurnSnapshot> => ({
      executionId: EXECUTION,
      source: 'native-turn-snapshot',
      status: 'ready',
      observedAt: '2026-11-26T00:00:00.000Z',
      files: [],
      more: false,
      truncated: true
    }));
    render(createTurnSnapshotPanel(load));
    fireEvent.click(screen.getByRole('button', { name: '本轮快照差异' }));
    expect(await screen.findByText(/没有可安全展示的差异条目/)).toBeVisible();
    expect(screen.queryByText(/原生没有返回快照差异/)).not.toBeInTheDocument();
  });

  it('shows an explicit empty result without claiming no changes', async () => {
    const load = vi.fn(async (): Promise<ChatTurnSnapshot> => ({
      executionId: EXECUTION,
      source: 'native-turn-snapshot',
      status: 'ready',
      observedAt: '2026-11-26T00:00:00.000Z',
      files: [],
      more: false,
      truncated: false
    }));
    render(createTurnSnapshotPanel(load));
    fireEvent.click(screen.getByRole('button', { name: '本轮快照差异' }));
    expect(await screen.findByText(/这不是表示没有修改|这不表示没有修改/)).toBeVisible();
  });

  it('keeps B content and focus when A resolves after B', async () => {
    const resolvers = new Map<string, (value: ChatTurnSnapshot) => void>();
    const load = vi.fn(
      (chatId: string, executionId: string) =>
        new Promise<ChatTurnSnapshot>((resolve) => {
          resolvers.set(executionId, resolve);
        })
    );
    const { rerender } = render(createTurnSnapshotPanel(load));
    fireEvent.click(screen.getByRole('button', { name: '本轮快照差异' }));
    rerender(
      <TurnSnapshotPanel
        chatId={OTHER_CHAT}
        executionId={OTHER_EXECUTION}
        load={load}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '本轮快照差异' }));
    const bSnapshot = ready(OTHER_EXECUTION);
    resolvers.get(OTHER_EXECUTION)?.({
      ...bSnapshot,
      files: [{ ...bSnapshot.files[0]!, file: 'src/b.ts' }]
    });
    expect(await screen.findByText('src/b.ts')).toBeVisible();
    const focus = document.activeElement;
    resolvers.get(EXECUTION)?.(ready(EXECUTION));
    await waitFor(() => expect(screen.queryByText('src/a.ts')).not.toBeInTheDocument());
    expect(screen.getByText('src/b.ts')).toBeVisible();
    expect(document.activeElement).toBe(focus);
  });

  it('shows a safe error and omits native details', async () => {
    const load = vi.fn(async () => {
      throw new Error('native secret detail');
    });
    render(createTurnSnapshotPanel(load));
    fireEvent.click(screen.getByRole('button', { name: '本轮快照差异' }));
    expect(await screen.findByText(/未展示原生错误正文/)).toBeVisible();
    expect(screen.queryByText(/native secret detail/)).not.toBeInTheDocument();
  });

  it('copies only the displayed bounded patch', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    });
    const load = vi.fn(async () => ready());
    render(createTurnSnapshotPanel(load));
    fireEvent.click(screen.getByRole('button', { name: '本轮快照差异' }));
    expect(await screen.findByText('src/a.ts')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '复制 src/a.ts 快照差异' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('@@ -1 +1 @@\n-old\n+new'));
  });
});

function createTurnSnapshotPanel(
  load: (chatId: string, executionId: string, signal: AbortSignal) => Promise<ChatTurnSnapshot>
) {
  return <TurnSnapshotPanel chatId={CHAT} executionId={EXECUTION} load={load} />;
}

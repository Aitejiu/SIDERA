// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ARCHIVED_BRANCH_PREFIX,
  DIR_GIT_PREFIX,
  WORKSPACE_BACKGROUND_DELAY_MS,
  normalizeWorkspaceDirectory,
  useWorkspaceSummaries,
  type UseWorkspaceSummariesOptions,
  type WorkspaceChatLike,
  type WorkspaceSummaryMap,
  type WorkspaceSummaryRecord
} from '../panels/chats/workspace-loader';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createControlledFetcher() {
  const calls: string[] = [];
  const pending = new Map<string, Deferred<WorkspaceSummaryRecord | null>[]>();
  let inFlight = 0;
  let maxInFlight = 0;

  const fetcher = vi.fn((chatId: string) => {
    calls.push(chatId);
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    const deferred = createDeferred<WorkspaceSummaryRecord | null>();
    const list = pending.get(chatId) ?? [];
    list.push(deferred);
    pending.set(chatId, list);
    return deferred.promise.finally(() => {
      inFlight -= 1;
    });
  });

  const shift = (chatId: string): Deferred<WorkspaceSummaryRecord | null> => {
    const list = pending.get(chatId);
    const next = list?.shift();
    if (!next) throw new Error(`No pending fetch for ${chatId}`);
    return next;
  };

  return {
    fetcher,
    calls,
    get inFlight() {
      return inFlight;
    },
    get maxInFlight() {
      return maxInFlight;
    },
    resolveNext(chatId: string, value: WorkspaceSummaryRecord | null) {
      shift(chatId).resolve(value);
    },
    rejectNext(chatId: string, error: unknown) {
      shift(chatId).reject(error);
    }
  };
}

function setVisibilityState(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('useWorkspaceSummaries', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    sessionStorage.clear();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible'
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function mountHook(initial: UseWorkspaceSummariesOptions) {
    let latest: WorkspaceSummaryMap = {};
    function Harness({ props }: { props: UseWorkspaceSummariesOptions }) {
      latest = useWorkspaceSummaries(props);
      return null;
    }
    act(() => {
      root.render(<Harness props={initial} />);
    });
    return {
      get current() {
        return latest;
      },
      rerender(next: UseWorkspaceSummariesOptions) {
        act(() => {
          root.render(<Harness props={next} />);
        });
      }
    };
  }

  it('normalizes trailing slashes while preserving root slash', () => {
    expect(normalizeWorkspaceDirectory('/workspace/main///')).toBe('/workspace/main');
    expect(normalizeWorkspaceDirectory('  /workspace/main/  ')).toBe('/workspace/main');
    expect(normalizeWorkspaceDirectory('/')).toBe('/');
    expect(normalizeWorkspaceDirectory('   ')).toBe('');
    expect(normalizeWorkspaceDirectory(null)).toBe('');
  });

  it('prioritizes current chat on frame 0, deduplicates 17 chats into 4 requests, bounds P1 <= 2, and avoids SSE refresh storms', async () => {
    const mainChats: WorkspaceChatLike[] = Array.from({ length: 10 }, (_, i) => ({
      chatId: `c${i}`,
      directory: i === 9 ? '/workspace/main/' : '/workspace/main',
      status: 'active'
    }));
    const otherActive: WorkspaceChatLike[] = [
      { chatId: 'c10', directory: '/workspace/a', status: 'active' },
      { chatId: 'c11', directory: '/workspace/b', status: 'active' },
      { chatId: 'c12', directory: '/workspace/c', status: 'active' }
    ];
    const cachedArchived: WorkspaceChatLike[] = [
      { chatId: 'a1', directory: '/workspace/wt-1', status: 'archived' },
      { chatId: 'a2', directory: '/workspace/wt-2', status: 'archived' },
      { chatId: 'a3', directory: '/workspace/wt-3', status: 'archived' },
      { chatId: 'a4', directory: '/workspace/wt-4', status: 'archived' }
    ];
    localStorage.setItem(
      ARCHIVED_BRANCH_PREFIX + 'a1',
      JSON.stringify({ repoRoot: '/workspace/main', branch: 'feat/a1' })
    );
    localStorage.setItem(
      ARCHIVED_BRANCH_PREFIX + 'a2',
      JSON.stringify({ repoRoot: '/workspace/main', branch: 'feat/a2' })
    );
    sessionStorage.setItem(
      DIR_GIT_PREFIX + '/workspace/wt-3',
      JSON.stringify({ repoRoot: '/workspace/main', branch: 'feat/a3' })
    );
    sessionStorage.setItem(
      DIR_GIT_PREFIX + '/workspace/wt-4',
      JSON.stringify({ repoRoot: '/workspace/main', branch: 'feat/a4' })
    );

    const allChats = [...mainChats, ...otherActive, ...cachedArchived];
    const ctrl = createControlledFetcher();

    const view = mountHook({
      chats: allChats,
      current: mainChats[0],
      chatPulse: 0,
      resumePulse: 0,
      fetcher: ctrl.fetcher
    });

    // Frame 0: strictly 1 request for the current chat.
    expect(ctrl.calls).toEqual(['c0']);

    await act(async () => {
      ctrl.resolveNext('c0', {
        chatId: 'c0',
        workspaceDirectory: '/workspace/main',
        git: { branch: 'main', repoRoot: '/workspace/main', dirty: false }
      });
      await flushMicrotasks();
    });

    // All 10 peer chats in /workspace/main receive the fanned-out summary with their own chatId.
    for (let i = 0; i < 10; i += 1) {
      expect(view.current[`c${i}`]).toEqual({
        chatId: `c${i}`,
        workspaceDirectory: '/workspace/main',
        git: { branch: 'main', repoRoot: '/workspace/main', dirty: false }
      });
    }

    // Before 200ms: no background requests yet.
    act(() => {
      vi.advanceTimersByTime(WORKSPACE_BACKGROUND_DELAY_MS - 1);
    });
    expect(ctrl.calls).toEqual(['c0']);

    // At 200ms: P1 kicks off at most 2 concurrent requests.
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(ctrl.calls).toEqual(['c0', 'c10', 'c11']);
    expect(ctrl.inFlight).toBe(2);
    expect(ctrl.maxInFlight).toBe(2);

    await act(async () => {
      ctrl.resolveNext('c10', { chatId: 'c10', workspaceDirectory: '/workspace/a' });
      await flushMicrotasks();
    });
    expect(ctrl.calls).toEqual(['c0', 'c10', 'c11', 'c12']);
    expect(ctrl.inFlight).toBe(2);
    expect(ctrl.maxInFlight).toBe(2);

    await act(async () => {
      ctrl.resolveNext('c11', { chatId: 'c11', workspaceDirectory: '/workspace/b' });
      ctrl.resolveNext('c12', { chatId: 'c12', workspaceDirectory: '/workspace/c' });
      await flushMicrotasks();
    });
    expect(ctrl.calls).toHaveLength(4);
    expect(ctrl.inFlight).toBe(0);

    // Repeated SSE refreshes producing fresh array & chat references trigger 0 extra requests.
    for (let round = 0; round < 3; round += 1) {
      const cloned = allChats.map((chat) => ({ ...chat }));
      view.rerender({
        chats: cloned,
        current: cloned[0],
        chatPulse: 0,
        resumePulse: 0,
        fetcher: ctrl.fetcher
      });
    }
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(ctrl.calls).toHaveLength(4);

    // Adding a new chat in an already-cached directory populates synchronously with 0 network calls.
    const withNew = [
      ...allChats,
      { chatId: 'cNew', directory: '/workspace/main', status: 'active' }
    ];
    view.rerender({
      chats: withNew,
      current: withNew[0],
      chatPulse: 0,
      resumePulse: 0,
      fetcher: ctrl.fetcher
    });
    expect(view.current.cNew).toEqual({
      chatId: 'cNew',
      workspaceDirectory: '/workspace/main',
      git: { branch: 'main', repoRoot: '/workspace/main', dirty: false }
    });
    expect(ctrl.calls).toHaveLength(4);

    // chatPulse refreshes only the current chat's directory once and updates all peers.
    view.rerender({
      chats: withNew,
      current: withNew[0],
      chatPulse: 1,
      resumePulse: 0,
      fetcher: ctrl.fetcher
    });
    expect(ctrl.calls).toEqual(['c0', 'c10', 'c11', 'c12', 'c0']);
    await act(async () => {
      ctrl.resolveNext('c0', {
        chatId: 'c0',
        workspaceDirectory: '/workspace/main',
        git: { branch: 'main', repoRoot: '/workspace/main', dirty: true }
      });
      await flushMicrotasks();
    });
    expect(view.current.c5.git.dirty).toBe(true);
    expect(view.current.cNew.git.dirty).toBe(true);

    // resumePulse refreshes only the current chat's directory once.
    view.rerender({
      chats: withNew,
      current: withNew[0],
      chatPulse: 1,
      resumePulse: 1,
      fetcher: ctrl.fetcher
    });
    expect(ctrl.calls).toEqual(['c0', 'c10', 'c11', 'c12', 'c0', 'c0']);
  });

  it('pauses P1/P2 background queue while document.visibilityState is hidden and resumes when visible', async () => {
    const chats: WorkspaceChatLike[] = [
      { chatId: 'c0', directory: '/workspace/main', status: 'active' },
      { chatId: 'c1', directory: '/workspace/a', status: 'active' },
      { chatId: 'c2', directory: '/workspace/b', status: 'active' },
      { chatId: 'c3', directory: '/workspace/c', status: 'active' }
    ];
    const ctrl = createControlledFetcher();

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden'
    });

    mountHook({ chats, current: chats[0], fetcher: ctrl.fetcher });
    expect(ctrl.calls).toEqual(['c0']);

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(ctrl.calls).toEqual(['c0']);

    act(() => {
      setVisibilityState('visible');
    });
    expect(ctrl.calls).toEqual(['c0', 'c1', 'c2']);

    // Hide mid-drain: finishing c1 must not launch c3 until visible again.
    act(() => {
      setVisibilityState('hidden');
    });
    await act(async () => {
      ctrl.resolveNext('c1', { chatId: 'c1', workspaceDirectory: '/workspace/a' });
      await flushMicrotasks();
    });
    expect(ctrl.calls).toEqual(['c0', 'c1', 'c2']);

    act(() => {
      setVisibilityState('visible');
    });
    expect(ctrl.calls).toEqual(['c0', 'c1', 'c2', 'c3']);
  });

  it('drains P2 archived-only directories after P1 completes at concurrency 1 and ignores invalid cache', async () => {
    localStorage.setItem(ARCHIVED_BRANCH_PREFIX + 'arch-bad-json', '{broken');
    localStorage.setItem(
      ARCHIVED_BRANCH_PREFIX + 'arch-missing-root',
      JSON.stringify({ branch: 'feat/only-branch' })
    );
    localStorage.setItem(
      ARCHIVED_BRANCH_PREFIX + 'arch-partial-1',
      JSON.stringify({ repoRoot: '/workspace/main', branch: 'feat/p' })
    );

    const chats: WorkspaceChatLike[] = [
      { chatId: 'p1-arch', directory: '/workspace/mixed', status: 'archived' },
      { chatId: 'p1-active', directory: '/workspace/mixed', status: 'active' },
      { chatId: 'arch-bad-json', directory: '/workspace/old-1', status: 'archived' },
      { chatId: 'arch-missing-root', directory: '/workspace/old-2', status: 'archived' },
      { chatId: 'arch-partial-1', directory: '/workspace/old-3', status: 'archived' },
      { chatId: 'arch-partial-2', directory: '/workspace/old-3', status: 'archived' }
    ];
    const ctrl = createControlledFetcher();

    mountHook({ chats, current: null, fetcher: ctrl.fetcher });
    expect(ctrl.calls).toEqual([]);

    act(() => {
      vi.advanceTimersByTime(WORKSPACE_BACKGROUND_DELAY_MS);
    });
    // Mixed directory runs in P1 via its non-archived representative; P2 waits for P1 to drain.
    expect(ctrl.calls).toEqual(['p1-active']);

    await act(async () => {
      ctrl.resolveNext('p1-active', { chatId: 'p1-active', workspaceDirectory: '/workspace/mixed' });
      await flushMicrotasks();
    });
    // P1 drained -> P2 runs strictly 1 at a time.
    expect(ctrl.calls).toEqual(['p1-active', 'arch-bad-json']);
    expect(ctrl.inFlight).toBe(1);

    await act(async () => {
      ctrl.resolveNext('arch-bad-json', { chatId: 'arch-bad-json' });
      await flushMicrotasks();
    });
    expect(ctrl.calls).toEqual(['p1-active', 'arch-bad-json', 'arch-missing-root']);
    expect(ctrl.inFlight).toBe(1);

    await act(async () => {
      ctrl.resolveNext('arch-missing-root', { chatId: 'arch-missing-root' });
      await flushMicrotasks();
    });
    expect(ctrl.calls).toEqual([
      'p1-active',
      'arch-bad-json',
      'arch-missing-root',
      'arch-partial-1'
    ]);
  });

  it('refreshes immediately on /cd or chat switch, ignores stale out-of-order responses, and resets on undefined chats', async () => {
    const c0: WorkspaceChatLike = { chatId: 'c0', directory: '/workspace/a', status: 'active' };
    const c1: WorkspaceChatLike = { chatId: 'c1', directory: '/workspace/b', status: 'active' };
    const ctrl = createControlledFetcher();

    const view = mountHook({ chats: [c0, c1], current: c0, chatPulse: 0, fetcher: ctrl.fetcher });
    expect(ctrl.calls).toEqual(['c0']);

    // Trigger a newer P0 refresh before the first completes.
    view.rerender({ chats: [c0, c1], current: c0, chatPulse: 1, fetcher: ctrl.fetcher });
    expect(ctrl.calls).toEqual(['c0', 'c0']);

    await act(async () => {
      ctrl.resolveNext('c0', { chatId: 'c0', version: 1 });
      ctrl.resolveNext('c0', { chatId: 'c0', version: 2 });
      await flushMicrotasks();
    });
    expect(view.current.c0.version).toBe(2);

    // /cd to an uncached directory clears stale work for c0 and triggers immediate P0.
    const c0Moved: WorkspaceChatLike = { chatId: 'c0', directory: '/workspace/c', status: 'active' };
    view.rerender({ chats: [c0Moved, c1], current: c0Moved, chatPulse: 1, fetcher: ctrl.fetcher });
    expect(view.current.c0).toBeUndefined();
    expect(ctrl.calls).toEqual(['c0', 'c0', 'c0']);

    // Switching current chat to c1 triggers immediate P0 for c1.
    view.rerender({ chats: [c0Moved, c1], current: c1, chatPulse: 1, fetcher: ctrl.fetcher });
    expect(ctrl.calls).toEqual(['c0', 'c0', 'c0', 'c1']);

    // Logout (chats: undefined) clears work and ignores late responses from the prior session.
    view.rerender({ chats: undefined, current: null, chatPulse: 1, fetcher: ctrl.fetcher });
    expect(view.current).toEqual({});

    await act(async () => {
      ctrl.resolveNext('c0', { chatId: 'c0', version: 99 });
      ctrl.rejectNext('c1', new Error('network down'));
      await flushMicrotasks();
    });
    expect(view.current).toEqual({});
  });

  it('discards out-of-order stale response when a newer P0 request resolves first', async () => {
    const deferreds: Deferred<WorkspaceSummaryRecord>[] = [];
    const fetcher = vi.fn(() => {
      const d = createDeferred<WorkspaceSummaryRecord>();
      deferreds.push(d);
      return d.promise;
    });
    const c0: WorkspaceChatLike = { chatId: 'c0', directory: '/workspace/a', status: 'active' };
    const view = mountHook({ chats: [c0], current: c0, chatPulse: 0, fetcher });
    view.rerender({ chats: [c0], current: c0, chatPulse: 1, fetcher });
    expect(deferreds).toHaveLength(2);

    await act(async () => {
      deferreds[1]!.resolve({ chatId: 'c0', version: 2 });
      await flushMicrotasks();
      deferreds[0]!.resolve({ chatId: 'c0', version: 1 });
      await flushMicrotasks();
    });
    expect(view.current.c0.version).toBe(2);
  });

  it('fetches /api/chats/:chatId/workspace through the default api fetcher', async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request) =>
      new Response(JSON.stringify({ data: { chatId: 'c0', workspaceDirectory: '/workspace/a' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const c0: WorkspaceChatLike = { chatId: 'c0', directory: '/workspace/a', status: 'active' };
    const view = mountHook({ chats: [c0], current: c0 });
    await act(async () => {
      await flushMicrotasks();
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/chats/c0/workspace');
    expect(view.current.c0).toEqual({ chatId: 'c0', workspaceDirectory: '/workspace/a' });
  });
});

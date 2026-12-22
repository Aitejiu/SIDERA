import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../shared/core';

export const WORKSPACE_BACKGROUND_DELAY_MS = 200;
export const WORKSPACE_P1_CONCURRENCY = 2;
export const WORKSPACE_P2_CONCURRENCY = 1;
export const ARCHIVED_BRANCH_PREFIX = 'astra:archived-branch:';
export const DIR_GIT_PREFIX = 'astra:dir-git:';

export interface WorkspaceChatLike {
  readonly chatId: string;
  readonly directory?: string | null;
  readonly status?: string | null;
}

export type WorkspaceSummaryRecord = Record<string, any>;
export type WorkspaceSummaryMap = Record<string, WorkspaceSummaryRecord>;
export type WorkspaceFetcher = (
  chatId: string
) => Promise<WorkspaceSummaryRecord | null | undefined>;

export interface UseWorkspaceSummariesOptions {
  readonly chats: readonly WorkspaceChatLike[] | undefined;
  readonly current?: WorkspaceChatLike | null | false;
  readonly chatPulse?: number;
  readonly resumePulse?: number;
  readonly fetcher?: WorkspaceFetcher;
}

interface QueueEntry {
  readonly dir: string;
  readonly chatId: string;
}

interface DirectoryGroup {
  readonly dir: string;
  readonly chats: WorkspaceChatLike[];
  readonly firstRep: string;
  activeRep?: string;
}

interface SchedulerState {
  disposed: boolean;
  sessionId: number;
  bgDelayElapsed: boolean;
  bgTimer: ReturnType<typeof setTimeout> | null;
  prevP0Key: string;
  p1Active: number;
  p2Active: number;
  p1Queue: QueueEntry[];
  p2Queue: QueueEntry[];
  inFlightCount: Map<string, number>;
  latestSeq: Map<string, number>;
  dirCache: Map<string, WorkspaceSummaryRecord>;
  fetcher: WorkspaceFetcher;
  pump: () => void;
}

const EMPTY_WORK: WorkspaceSummaryMap = {};

function defaultWorkspaceFetcher(chatId: string): Promise<WorkspaceSummaryRecord> {
  return api('chats/' + chatId + '/workspace');
}

export function normalizeWorkspaceDirectory(directory: string | null | undefined): string {
  if (typeof directory !== 'string') return '';
  const trimmed = directory.trim();
  if (!trimmed) return '';
  const stripped = trimmed.replace(/\/+$/, '');
  return stripped || '/';
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function hasValidRepoBranchJson(raw: string | null): boolean {
  if (!raw) return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const record = parsed as { repoRoot?: unknown; branch?: unknown };
    return (
      typeof record.repoRoot === 'string' &&
      record.repoRoot.trim().length > 0 &&
      typeof record.branch === 'string' &&
      record.branch.trim().length > 0
    );
  } catch {
    return false;
  }
}

export function hasCachedArchivedGit(chat: WorkspaceChatLike, normalizedDir: string): boolean {
  try {
    if (
      typeof localStorage !== 'undefined' &&
      hasValidRepoBranchJson(localStorage.getItem(ARCHIVED_BRANCH_PREFIX + chat.chatId))
    ) {
      return true;
    }
  } catch {
    // Ignore restricted storage access and fall through to sessionStorage / network.
  }
  try {
    if (typeof sessionStorage !== 'undefined') {
      if (
        typeof chat.directory === 'string' &&
        hasValidRepoBranchJson(sessionStorage.getItem(DIR_GIT_PREFIX + chat.directory))
      ) {
        return true;
      }
      if (
        normalizedDir !== chat.directory &&
        hasValidRepoBranchJson(sessionStorage.getItem(DIR_GIT_PREFIX + normalizedDir))
      ) {
        return true;
      }
    }
  } catch {
    // Ignore restricted storage access.
  }
  return false;
}

function buildBackgroundQueues(
  chats: readonly WorkspaceChatLike[],
  dirCache: ReadonlyMap<string, WorkspaceSummaryRecord>,
  inFlightCount: ReadonlyMap<string, number>
): { p1: QueueEntry[]; p2: QueueEntry[] } {
  const groups = new Map<string, DirectoryGroup>();
  for (const chat of chats) {
    const dir = normalizeWorkspaceDirectory(chat.directory);
    if (!dir) continue;
    let group = groups.get(dir);
    if (!group) {
      group = { dir, chats: [], firstRep: chat.chatId };
      groups.set(dir, group);
    }
    group.chats.push(chat);
    if (chat.status !== 'archived' && group.activeRep === undefined) {
      group.activeRep = chat.chatId;
    }
  }

  const p1: QueueEntry[] = [];
  const p2: QueueEntry[] = [];
  for (const group of groups.values()) {
    if (dirCache.has(group.dir) || (inFlightCount.get(group.dir) ?? 0) > 0) {
      continue;
    }
    if (group.activeRep !== undefined) {
      p1.push({ dir: group.dir, chatId: group.activeRep });
    } else if (!group.chats.every((chat) => hasCachedArchivedGit(chat, group.dir))) {
      p2.push({ dir: group.dir, chatId: group.firstRep });
    }
  }
  return { p1, p2 };
}

function createInitialState(fetcher: WorkspaceFetcher): SchedulerState {
  return {
    disposed: false,
    sessionId: 0,
    bgDelayElapsed: false,
    bgTimer: null,
    prevP0Key: '',
    p1Active: 0,
    p2Active: 0,
    p1Queue: [],
    p2Queue: [],
    inFlightCount: new Map(),
    latestSeq: new Map(),
    dirCache: new Map(),
    fetcher,
    pump: () => undefined
  };
}

/**
 * Loads `/api/chats/:chatId/workspace` summaries deduplicated by normalized
 * directory and fanned out to every chat sharing that directory:
 * - P0: `current` chat's directory immediately on mount, chat/directory switch,
 *   `chatPulse`, or `resumePulse`.
 * - P1: uncached unique directories with at least one non-archived chat, delayed
 *   by 200ms and bounded to concurrency 2.
 * - P2: uncached archived-only directories lacking valid `{ repoRoot, branch }`
 *   storage cache, drained after P1 finishes at concurrency 1.
 * Background P1/P2 consumption pauses while `document.visibilityState === 'hidden'`.
 */
export function useWorkspaceSummaries({
  chats,
  current,
  chatPulse = 0,
  resumePulse = 0,
  fetcher = defaultWorkspaceFetcher
}: UseWorkspaceSummariesOptions): WorkspaceSummaryMap {
  const [dirCache, setDirCache] = useState<ReadonlyMap<string, WorkspaceSummaryRecord>>(
    () => new Map()
  );
  const stateRef = useRef<SchedulerState | null>(null);
  if (stateRef.current === null) {
    stateRef.current = createInitialState(fetcher);
  }

  const currentChatId = current && typeof current === 'object' ? current.chatId : '';
  const currentDir =
    current && typeof current === 'object' ? normalizeWorkspaceDirectory(current.directory) : '';

  useEffect(() => {
    const state = stateRef.current!;
    state.disposed = false;
    const onVisibilityChange = () => {
      if (!isDocumentHidden()) {
        state.pump();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    return () => {
      state.disposed = true;
      if (state.bgTimer !== null) {
        clearTimeout(state.bgTimer);
        state.bgTimer = null;
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, []);

  useEffect(() => {
    stateRef.current!.fetcher = fetcher;
  }, [fetcher]);

  useEffect(() => {
    const state = stateRef.current!;

    const clearBgTimer = () => {
      if (state.bgTimer !== null) {
        clearTimeout(state.bgTimer);
        state.bgTimer = null;
      }
    };

    const startFetch = (dir: string, chatId: string, tier: 'p0' | 'p1' | 'p2') => {
      const sessionId = state.sessionId;
      const seq = (state.latestSeq.get(dir) ?? 0) + 1;
      state.latestSeq.set(dir, seq);
      state.inFlightCount.set(dir, (state.inFlightCount.get(dir) ?? 0) + 1);
      if (tier === 'p1') state.p1Active += 1;
      if (tier === 'p2') state.p2Active += 1;

      let request: Promise<WorkspaceSummaryRecord | null | undefined>;
      try {
        request = Promise.resolve(state.fetcher(chatId));
      } catch {
        request = Promise.resolve(null);
      }

      request
        .then(
          (summary) => {
            if (state.disposed || state.sessionId !== sessionId) return;
            if (summary && state.latestSeq.get(dir) === seq) {
              state.dirCache.set(dir, summary);
              setDirCache(new Map(state.dirCache));
            }
          },
          () => undefined
        )
        .finally(() => {
          if (state.disposed || state.sessionId !== sessionId) return;
          const remaining = (state.inFlightCount.get(dir) ?? 1) - 1;
          if (remaining <= 0) state.inFlightCount.delete(dir);
          else state.inFlightCount.set(dir, remaining);
          if (tier === 'p1') state.p1Active = Math.max(0, state.p1Active - 1);
          if (tier === 'p2') state.p2Active = Math.max(0, state.p2Active - 1);
          if (tier !== 'p0') {
            pumpBackground();
          }
        });
    };

    const pumpBackground = () => {
      if (state.disposed || !state.bgDelayElapsed || isDocumentHidden()) return;
      while (state.p1Active + state.p2Active < WORKSPACE_P1_CONCURRENCY && state.p1Queue.length > 0) {
        const entry = state.p1Queue.shift()!;
        if (state.dirCache.has(entry.dir) || (state.inFlightCount.get(entry.dir) ?? 0) > 0) {
          continue;
        }
        startFetch(entry.dir, entry.chatId, 'p1');
      }
      if (state.p1Active === 0 && state.p1Queue.length === 0) {
        while (state.p2Active < WORKSPACE_P2_CONCURRENCY && state.p2Queue.length > 0) {
          const entry = state.p2Queue.shift()!;
          if (state.dirCache.has(entry.dir) || (state.inFlightCount.get(entry.dir) ?? 0) > 0) {
            continue;
          }
          startFetch(entry.dir, entry.chatId, 'p2');
        }
      }
    };

    state.pump = pumpBackground;

    if (!chats) {
      clearBgTimer();
      state.bgDelayElapsed = false;
      state.prevP0Key = '';
      state.p1Queue = [];
      state.p2Queue = [];
      state.sessionId += 1;
      state.p1Active = 0;
      state.p2Active = 0;
      state.inFlightCount.clear();
      state.latestSeq.clear();
      if (state.dirCache.size > 0) {
        state.dirCache.clear();
        setDirCache(new Map());
      }
      return;
    }

    const p0Key =
      currentChatId && currentDir
        ? `${currentChatId}\0${currentDir}\0${chatPulse}\0${resumePulse}`
        : '';
    if (p0Key !== state.prevP0Key) {
      state.prevP0Key = p0Key;
      if (p0Key !== '') {
        startFetch(currentDir, currentChatId, 'p0');
      }
    }

    const { p1, p2 } = buildBackgroundQueues(chats, state.dirCache, state.inFlightCount);
    state.p1Queue = p1;
    state.p2Queue = p2;

    if (p1.length > 0 || p2.length > 0) {
      if (state.bgDelayElapsed) {
        pumpBackground();
      } else if (state.bgTimer === null) {
        const sessionId = state.sessionId;
        state.bgTimer = setTimeout(() => {
          state.bgTimer = null;
          if (state.disposed || state.sessionId !== sessionId) return;
          state.bgDelayElapsed = true;
          pumpBackground();
        }, WORKSPACE_BACKGROUND_DELAY_MS);
      }
    }
  }, [chats, currentChatId, currentDir, chatPulse, resumePulse]);

  return useMemo(() => {
    if (!chats || chats.length === 0 || dirCache.size === 0) return EMPTY_WORK;
    const next: WorkspaceSummaryMap = {};
    let count = 0;
    for (const chat of chats) {
      const dir = normalizeWorkspaceDirectory(chat.directory);
      if (!dir) continue;
      const summary = dirCache.get(dir);
      if (summary !== undefined) {
        next[chat.chatId] = { ...summary, chatId: chat.chatId };
        count += 1;
      }
    }
    return count > 0 ? next : EMPTY_WORK;
  }, [chats, dirCache]);
}

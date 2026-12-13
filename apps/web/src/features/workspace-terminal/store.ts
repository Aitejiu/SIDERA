import { useSyncExternalStore } from 'react';

import { chatApi } from '../../shared/api/client.js';
import type { LocalAppDescriptor } from '../chat/types.js';
import {
  WorkspaceTerminalApiError,
  workspaceTerminalApi,
  type WorkspaceTerminalSessionSummary
} from './api.js';

export const WORKSPACE_TERMINAL_HEIGHT_STORAGE_KEY = 'sidera.workspace-terminal.height';
export const OPEN_IN_TERMINAL_CHOICE_STORAGE_KEY = 'sidera.open-in-terminal.choice';

export const WORKSPACE_TERMINAL_MIN_HEIGHT = 180;
export const WORKSPACE_TERMINAL_MAX_HEIGHT = 560;
export const WORKSPACE_TERMINAL_DEFAULT_HEIGHT = 260;
export const WORKSPACE_TERMINAL_MAX_TABS = 8;

const MAX_CLIENT_BUFFER_CHARS = 512 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface ChatTerminalDrawerState {
  readonly open: boolean;
  readonly sessions: readonly WorkspaceTerminalSessionSummary[];
  readonly activeTerminalId: string | null;
  readonly loading: boolean;
  readonly creating: boolean;
  readonly hydrated: boolean;
  readonly error: string | null;
}

export interface TerminalClientBuffer {
  readonly latestSeq: number;
  readonly text: string;
}

const DEFAULT_CHAT_STATE: ChatTerminalDrawerState = {
  open: false,
  sessions: [],
  activeTerminalId: null,
  loading: false,
  creating: false,
  hydrated: false,
  error: null
};

const EMPTY_BUFFER: TerminalClientBuffer = {
  latestSeq: 0,
  text: ''
};

const chatStates = new Map<string, ChatTerminalDrawerState>();
const inflightRefresh = new Map<string, Promise<readonly WorkspaceTerminalSessionSummary[]>>();
const terminalBuffers = new Map<string, TerminalClientBuffer>();
const listeners = new Set<() => void>();

let cachedTerminalApps: readonly LocalAppDescriptor[] | null = null;
let inflightTerminalApps: Promise<readonly LocalAppDescriptor[]> | null = null;
let cachedHeight: number | null = null;
let cachedPreferredExternalId: string | null | undefined = undefined;

function emitChange(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

function subscribeStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resolveTerminalDrawerMaxHeight(): number {
  const viewportCap =
    typeof window !== 'undefined' && Number.isFinite(window.innerHeight) && window.innerHeight > 0
      ? Math.floor(window.innerHeight * 0.6)
      : WORKSPACE_TERMINAL_MAX_HEIGHT;
  return Math.max(
    WORKSPACE_TERMINAL_MIN_HEIGHT,
    Math.min(WORKSPACE_TERMINAL_MAX_HEIGHT, viewportCap)
  );
}

export function clampTerminalDrawerHeight(height: number): number {
  const safe = Number.isFinite(height) ? Math.round(height) : WORKSPACE_TERMINAL_DEFAULT_HEIGHT;
  return Math.max(
    WORKSPACE_TERMINAL_MIN_HEIGHT,
    Math.min(resolveTerminalDrawerMaxHeight(), safe)
  );
}

function readStoredDrawerHeight(): number {
  if (cachedHeight !== null) return clampTerminalDrawerHeight(cachedHeight);
  try {
    if (typeof window !== 'undefined') {
      const raw = window.localStorage.getItem(WORKSPACE_TERMINAL_HEIGHT_STORAGE_KEY);
      if (raw !== null) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) {
          cachedHeight = clampTerminalDrawerHeight(parsed);
          return cachedHeight;
        }
      }
    }
  } catch {
    // Ignore storage denial.
  }
  cachedHeight = WORKSPACE_TERMINAL_DEFAULT_HEIGHT;
  return cachedHeight;
}

export function setWorkspaceTerminalDrawerHeight(height: number): void {
  const clamped = clampTerminalDrawerHeight(height);
  cachedHeight = clamped;
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(WORKSPACE_TERMINAL_HEIGHT_STORAGE_KEY, String(clamped));
    }
  } catch {
    // Ignore storage denial.
  }
  emitChange();
}

function readPreferredExternalTerminalId(): string | null {
  if (cachedPreferredExternalId !== undefined) return cachedPreferredExternalId;
  try {
    if (typeof window !== 'undefined') {
      const raw = window.localStorage.getItem(OPEN_IN_TERMINAL_CHOICE_STORAGE_KEY);
      cachedPreferredExternalId =
        typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;
      return cachedPreferredExternalId;
    }
  } catch {
    // Ignore storage denial.
  }
  cachedPreferredExternalId = null;
  return null;
}

export function setPreferredExternalTerminalId(appId: string): void {
  const normalized = appId.trim();
  if (normalized === '') return;
  cachedPreferredExternalId = normalized;
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(OPEN_IN_TERMINAL_CHOICE_STORAGE_KEY, normalized);
    }
  } catch {
    // Ignore storage denial.
  }
  emitChange();
}

export function getChatTerminalState(chatId: string): ChatTerminalDrawerState {
  return chatStates.get(chatId) ?? DEFAULT_CHAT_STATE;
}

function updateChatState(
  chatId: string,
  updater: (current: ChatTerminalDrawerState) => ChatTerminalDrawerState
): ChatTerminalDrawerState {
  const current = chatStates.get(chatId) ?? DEFAULT_CHAT_STATE;
  const next = updater(current);
  chatStates.set(chatId, next);
  emitChange();
  return next;
}

export function getTerminalClientBuffer(terminalId: string): TerminalClientBuffer {
  return terminalBuffers.get(terminalId) ?? EMPTY_BUFFER;
}

export function resetTerminalClientBuffer(
  terminalId: string,
  seq: number,
  data: string
): void {
  const trimmed =
    data.length > MAX_CLIENT_BUFFER_CHARS
      ? data.slice(data.length - MAX_CLIENT_BUFFER_CHARS)
      : data;
  terminalBuffers.set(terminalId, { latestSeq: seq, text: trimmed });
}

export function appendTerminalClientBuffer(
  terminalId: string,
  seq: number,
  data: string
): void {
  const current = terminalBuffers.get(terminalId) ?? EMPTY_BUFFER;
  const combined = current.text + data;
  const trimmed =
    combined.length > MAX_CLIENT_BUFFER_CHARS
      ? combined.slice(combined.length - MAX_CLIENT_BUFFER_CHARS)
      : combined;
  terminalBuffers.set(terminalId, {
    latestSeq: Math.max(current.latestSeq, seq),
    text: trimmed
  });
}

function describeTerminalError(error: unknown): string {
  if (error instanceof WorkspaceTerminalApiError) {
    switch (error.code) {
      case 'chat_directory_missing':
        return '当前对话尚未关联工作区目录，无法打开终端。';
      case 'terminal_owner_only':
        return '工作区终端仅限本机用户直接操作。';
      case 'workspace_symlink_refused':
        return '出于安全限制，无法在符号链接越界目录启动终端。';
      case 'workspace_root_unauthorized':
        return '当前工作区目录不在已授权范围内。';
      case 'terminal_limit_reached':
        return '已达到同时运行的终端数量上限，请先关闭闲置标签页。';
      case 'terminal_exited':
        return '终端进程已退出，可新建标签页继续操作。';
      default:
        return error.message;
    }
  }
  return error instanceof Error ? error.message : String(error);
}

export async function refreshChatTerminals(
  chatId: string,
  options: { readonly silent?: boolean } = {}
): Promise<readonly WorkspaceTerminalSessionSummary[]> {
  if (!UUID_RE.test(chatId)) return [];
  const existing = inflightRefresh.get(chatId);
  if (existing !== undefined) return existing;

  if (!options.silent) {
    updateChatState(chatId, (current) => ({ ...current, loading: true, error: null }));
  }

  const task = workspaceTerminalApi
    .list(chatId)
    .then((items) => {
      updateChatState(chatId, (current) => {
        const activeStillPresent =
          current.activeTerminalId !== null &&
          items.some((item) => item.terminalId === current.activeTerminalId);
        const nextActive = activeStillPresent
          ? current.activeTerminalId
          : items.find((item) => item.status === 'running')?.terminalId ??
            items[0]?.terminalId ??
            null;
        return {
          ...current,
          sessions: items,
          activeTerminalId: nextActive,
          loading: false,
          hydrated: true,
          error: null
        };
      });
      return items;
    })
    .catch((error: unknown) => {
      updateChatState(chatId, (current) => ({
        ...current,
        loading: false,
        ...(options.silent ? {} : { error: describeTerminalError(error) })
      }));
      return getChatTerminalState(chatId).sessions;
    })
    .finally(() => {
      inflightRefresh.delete(chatId);
    });

  inflightRefresh.set(chatId, task);
  return task;
}

export async function createWorkspaceTerminal(
  chatId: string,
  size?: { readonly cols: number; readonly rows: number }
): Promise<WorkspaceTerminalSessionSummary | null> {
  if (!UUID_RE.test(chatId)) return null;
  const current = getChatTerminalState(chatId);
  if (current.creating) return null;

  updateChatState(chatId, (state) => ({ ...state, creating: true, error: null }));
  try {
    const created = await workspaceTerminalApi.create(
      chatId,
      size === undefined ? {} : { cols: size.cols, rows: size.rows }
    );
    updateChatState(chatId, (state) => {
      const exists = state.sessions.some((item) => item.terminalId === created.terminalId);
      const sessions = exists
        ? state.sessions.map((item) =>
            item.terminalId === created.terminalId ? created : item
          )
        : [...state.sessions, created];
      return {
        ...state,
        open: true,
        sessions,
        activeTerminalId: created.terminalId,
        creating: false,
        hydrated: true,
        error: null
      };
    });
    return created;
  } catch (error: unknown) {
    updateChatState(chatId, (state) => ({
      ...state,
      creating: false,
      error: describeTerminalError(error)
    }));
    return null;
  }
}

export async function openWorkspaceTerminalDrawer(chatId: string): Promise<void> {
  if (!UUID_RE.test(chatId)) return;
  updateChatState(chatId, (state) => ({ ...state, open: true, error: null }));
  const items = await refreshChatTerminals(chatId);
  const latest = getChatTerminalState(chatId);
  if (!latest.open) return;
  if (items.length === 0 && latest.error === null && !latest.creating) {
    await createWorkspaceTerminal(chatId);
  }
}

export function collapseWorkspaceTerminalDrawer(chatId: string): void {
  updateChatState(chatId, (state) => ({ ...state, open: false }));
}

export async function toggleWorkspaceTerminalDrawer(chatId: string): Promise<void> {
  if (getChatTerminalState(chatId).open) {
    collapseWorkspaceTerminalDrawer(chatId);
    return;
  }
  await openWorkspaceTerminalDrawer(chatId);
}

export function selectWorkspaceTerminalTab(chatId: string, terminalId: string): void {
  updateChatState(chatId, (state) => {
    if (!state.sessions.some((item) => item.terminalId === terminalId)) return state;
    return { ...state, activeTerminalId: terminalId, error: null };
  });
}

export async function closeWorkspaceTerminalTab(
  chatId: string,
  terminalId: string
): Promise<void> {
  try {
    await workspaceTerminalApi.close(terminalId);
  } catch (error: unknown) {
    if (!(error instanceof WorkspaceTerminalApiError && error.status === 404)) {
      updateChatState(chatId, (state) => ({
        ...state,
        error: describeTerminalError(error)
      }));
      return;
    }
  }

  terminalBuffers.delete(terminalId);
  updateChatState(chatId, (state) => {
    const idx = state.sessions.findIndex((item) => item.terminalId === terminalId);
    const nextSessions = state.sessions.filter((item) => item.terminalId !== terminalId);
    let nextActive = state.activeTerminalId;
    if (nextActive === terminalId) {
      nextActive =
        nextSessions[idx]?.terminalId ??
        nextSessions[Math.max(0, idx - 1)]?.terminalId ??
        null;
    }
    return {
      ...state,
      open: nextSessions.length > 0 ? state.open : false,
      sessions: nextSessions,
      activeTerminalId: nextActive,
      error: null
    };
  });
}

export function markWorkspaceTerminalExited(
  chatId: string,
  terminalId: string,
  exit: {
    readonly exitCode: number | null;
    readonly signal: string | null;
    readonly exitedAt: string;
  }
): void {
  updateChatState(chatId, (state) => {
    const matched = state.sessions.some((item) => item.terminalId === terminalId);
    if (!matched) return state;
    return {
      ...state,
      sessions: state.sessions.map((item) =>
        item.terminalId === terminalId
          ? {
              ...item,
              status: 'exited',
              exitCode: exit.exitCode,
              signal: exit.signal,
              exitedAt: exit.exitedAt
            }
          : item
      )
    };
  });
}

export function loadExternalTerminalApps(): Promise<readonly LocalAppDescriptor[]> {
  if (cachedTerminalApps !== null) return Promise.resolve(cachedTerminalApps);
  if (inflightTerminalApps !== null) return inflightTerminalApps;
  inflightTerminalApps = chatApi
    .getLocalApps()
    .then((result) => {
      const terminals = (result.apps ?? []).filter(
        (app) => app.kind === 'terminal' && app.available
      );
      cachedTerminalApps = terminals;
      emitChange();
      return terminals;
    })
    .catch(() => [])
    .finally(() => {
      inflightTerminalApps = null;
    });
  return inflightTerminalApps;
}

const EMPTY_TERMINAL_APPS: readonly LocalAppDescriptor[] = [];

export function useChatTerminalState(chatId: string): ChatTerminalDrawerState {
  return useSyncExternalStore(
    subscribeStore,
    () => getChatTerminalState(chatId),
    () => DEFAULT_CHAT_STATE
  );
}

export function useWorkspaceTerminalHeight(): number {
  return useSyncExternalStore(
    subscribeStore,
    readStoredDrawerHeight,
    () => WORKSPACE_TERMINAL_DEFAULT_HEIGHT
  );
}

export function useExternalTerminalApps(): readonly LocalAppDescriptor[] {
  return useSyncExternalStore(
    subscribeStore,
    () => cachedTerminalApps ?? EMPTY_TERMINAL_APPS,
    () => EMPTY_TERMINAL_APPS
  );
}

export function usePreferredExternalTerminalId(): string | null {
  return useSyncExternalStore(
    subscribeStore,
    readPreferredExternalTerminalId,
    () => null
  );
}

export function resetWorkspaceTerminalStoreForTests(): void {
  chatStates.clear();
  inflightRefresh.clear();
  terminalBuffers.clear();
  cachedTerminalApps = null;
  inflightTerminalApps = null;
  cachedHeight = null;
  cachedPreferredExternalId = undefined;
  emitChange();
}

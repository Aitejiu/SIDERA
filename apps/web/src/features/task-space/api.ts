import { useCallback, useEffect, useRef, useState } from 'react';

import type {
  ConversationSharePreview,
  CreateConversationShareInput,
  CreateConversationShareResult,
  CreateTaskInput,
  HandoffTaskInput,
  HandoffTaskResult,
  ProjectTaskBoardView,
  ProjectTaskSpace,
  ProjectTaskSpaceSummary,
  ProjectTasksListView,
  ReadSharedTurnsResult,
  SearchSharedConversationResult,
  TaskDetailView,
  TaskItemView,
  TaskShare,
  TaskSpaceNavigateTarget,
  TaskSpaceUpdateEvent,
  TaskStatus,
  UpdateProjectBoardInput,
  UpdateTaskInput
} from './types.js';

export class TaskSpaceApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'TaskSpaceApiError';
    this.status = status;
    this.code = code;
  }
}

function parseErrorPayload(
  status: number,
  body: unknown
): { readonly code: string; readonly message: string } {
  if (typeof body === 'object' && body !== null) {
    const record = body as Record<string, unknown>;
    const nested = record.error;
    if (typeof nested === 'object' && nested !== null) {
      const errObj = nested as Record<string, unknown>;
      const code = typeof errObj.code === 'string' && errObj.code !== ''
        ? errObj.code
        : `http_${status}`;
      const message = typeof errObj.message === 'string' && errObj.message !== ''
        ? errObj.message
        : `请求失败 (${status})`;
      return { code, message };
    }
    if (typeof nested === 'string' && nested !== '') {
      const code = typeof record.code === 'string' && record.code !== ''
        ? record.code
        : nested;
      const message = typeof record.message === 'string' && record.message !== ''
        ? record.message
        : nested;
      return { code, message };
    }
    if (typeof record.message === 'string' && record.message !== '') {
      return { code: `http_${status}`, message: record.message };
    }
  }
  return { code: `http_${status}`, message: `请求失败 (${status})` };
}

async function requestTaskSpace<T>(
  path: string,
  init: RequestInit = {}
): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  const response = await fetch(path, {
    ...init,
    headers,
    cache: 'no-store'
  });
  let parsed: unknown = null;
  const text = await response.text();
  if (text !== '') {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = null;
    }
  }
  if (!response.ok) {
    const { code, message } = parseErrorPayload(response.status, parsed);
    throw new TaskSpaceApiError(response.status, code, message);
  }
  if (typeof parsed === 'object' && parsed !== null) {
    const envelope = parsed as Record<string, unknown>;
    if (envelope.ok === false) {
      const { code, message } = parseErrorPayload(response.status, envelope);
      throw new TaskSpaceApiError(response.status, code, message);
    }
    if ('data' in envelope) {
      return envelope.data as T;
    }
  }
  return parsed as T;
}

export function normalizeProjectPath(value: string | null | undefined): string {
  if (value === undefined || value === null) return '';
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === '/') return trimmed;
  return trimmed.replace(/[\\/]+$/, '');
}

export function createOperationId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `op-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export const taskSpaceApi = {
  listSummaries(): Promise<readonly ProjectTaskSpaceSummary[]> {
    return requestTaskSpace<readonly ProjectTaskSpaceSummary[]>('/api/task-space/summaries');
  },

  getBoard(project: string): Promise<ProjectTaskBoardView> {
    return requestTaskSpace<ProjectTaskBoardView>(
      `/api/task-space/board?project=${encodeURIComponent(project)}`
    );
  },

  updateBoard(input: UpdateProjectBoardInput): Promise<ProjectTaskSpace> {
    return requestTaskSpace<ProjectTaskSpace>('/api/task-space/board', {
      method: 'PATCH',
      body: JSON.stringify(input)
    });
  },

  listTasks(
    project: string,
    options?: { readonly status?: TaskStatus; readonly includeArchived?: boolean }
  ): Promise<ProjectTasksListView> {
    const params = new URLSearchParams({ project });
    if (options?.status !== undefined) params.set('status', options.status);
    if (options?.includeArchived === true) params.set('includeArchived', 'true');
    return requestTaskSpace<ProjectTasksListView>(`/api/task-space/tasks?${params.toString()}`);
  },

  createTask(input: CreateTaskInput): Promise<TaskItemView> {
    return requestTaskSpace<TaskItemView>('/api/task-space/tasks', {
      method: 'POST',
      body: JSON.stringify(input)
    });
  },

  getTaskDetail(taskId: string): Promise<TaskDetailView> {
    return requestTaskSpace<TaskDetailView>(
      `/api/task-space/tasks/${encodeURIComponent(taskId)}`
    );
  },

  updateTask(taskId: string, input: UpdateTaskInput): Promise<TaskItemView> {
    return requestTaskSpace<TaskItemView>(
      `/api/task-space/tasks/${encodeURIComponent(taskId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(input)
      }
    );
  },

  handoffTask(taskId: string, input: HandoffTaskInput): Promise<HandoffTaskResult> {
    return requestTaskSpace<HandoffTaskResult>(
      `/api/task-space/tasks/${encodeURIComponent(taskId)}/handoff`,
      {
        method: 'POST',
        body: JSON.stringify(input)
      }
    );
  },

  previewShare(input: {
    readonly chatId: string;
    readonly generateSummary?: boolean;
  }): Promise<ConversationSharePreview> {
    return requestTaskSpace<ConversationSharePreview>('/api/task-space/shares/preview', {
      method: 'POST',
      body: JSON.stringify(input)
    });
  },

  createShare(input: CreateConversationShareInput): Promise<CreateConversationShareResult> {
    return requestTaskSpace<CreateConversationShareResult>('/api/task-space/shares', {
      method: 'POST',
      body: JSON.stringify(input)
    });
  },

  getShare(shareId: string): Promise<TaskShare> {
    return requestTaskSpace<TaskShare>(`/api/task-space/shares/${encodeURIComponent(shareId)}`);
  },

  revokeShare(shareId: string): Promise<TaskShare> {
    return requestTaskSpace<TaskShare>(
      `/api/task-space/shares/${encodeURIComponent(shareId)}/revoke`,
      {
        method: 'POST',
        body: JSON.stringify({})
      }
    );
  },

  searchShare(shareId: string, query: string, limit = 10): Promise<SearchSharedConversationResult> {
    const params = new URLSearchParams({ q: query, limit: String(limit) });
    return requestTaskSpace<SearchSharedConversationResult>(
      `/api/task-space/shares/${encodeURIComponent(shareId)}/search?${params.toString()}`
    );
  },

  readShareTurns(
    shareId: string,
    turn: number,
    windowRadius = 1
  ): Promise<ReadSharedTurnsResult> {
    const params = new URLSearchParams({
      turn: String(turn),
      window: String(windowRadius)
    });
    return requestTaskSpace<ReadSharedTurnsResult>(
      `/api/task-space/shares/${encodeURIComponent(shareId)}/turns?${params.toString()}`
    );
  }
};

// Lightweight in-process pub/sub bridging /api/ui-events SSE & local mutations.
const updateListeners = new Set<(event: TaskSpaceUpdateEvent) => void>();
const navigateListeners = new Set<(target: TaskSpaceNavigateTarget) => void>();

export function notifyTaskSpaceUpdated(
  event: TaskSpaceUpdateEvent = { reason: 'local_mutation' }
): void {
  summariesMutationSeq += 1;
  summariesDirty = true;
  for (const listener of updateListeners) {
    listener(event);
  }
  if (summarySubscribers.size > 0) {
    void refreshSharedSummaries();
  }
}

export function subscribeTaskSpaceUpdated(
  listener: (event: TaskSpaceUpdateEvent) => void
): () => void {
  updateListeners.add(listener);
  return () => {
    updateListeners.delete(listener);
  };
}

export function dispatchTaskSpaceNavigate(target: TaskSpaceNavigateTarget): void {
  for (const listener of navigateListeners) {
    listener(target);
  }
}

export function subscribeTaskSpaceNavigate(
  listener: (target: TaskSpaceNavigateTarget) => void
): () => void {
  navigateListeners.add(listener);
  return () => {
    navigateListeners.delete(listener);
  };
}

// Coalesced shared summaries store so N mounted sidebar slots issue only 1 fetch.
let summariesCache: readonly ProjectTaskSpaceSummary[] = [];
let summariesLoaded = false;
let summariesDirty = false;
let summariesMutationSeq = 0;
let summariesInFlight: Promise<void> | null = null;
const summarySubscribers = new Set<(items: readonly ProjectTaskSpaceSummary[]) => void>();

function summariesEqual(
  left: readonly ProjectTaskSpaceSummary[],
  right: readonly ProjectTaskSpaceSummary[]
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      a.projectKey !== b.projectKey ||
      a.total !== b.total ||
      a.backlog !== b.backlog ||
      a.inProgress !== b.inProgress ||
      a.needsMe !== b.needsMe ||
      a.done !== b.done ||
      a.hasBlackboard !== b.hasBlackboard ||
      a.managerRoleId !== b.managerRoleId
    ) {
      return false;
    }
  }
  return true;
}

async function refreshSharedSummaries(): Promise<void> {
  if (summariesInFlight !== null) return summariesInFlight;
  const startedSeq = summariesMutationSeq;
  const promise = (async () => {
    try {
      const raw = await taskSpaceApi.listSummaries();
      const next = Array.isArray(raw) ? raw : [];
      summariesLoaded = true;
      if (summariesMutationSeq === startedSeq) {
        summariesDirty = false;
      }
      if (!summariesEqual(summariesCache, next)) {
        summariesCache = next;
        for (const subscriber of summarySubscribers) {
          subscriber(next);
        }
      }
    } catch {
      // Sidebar slot degrades silently if summaries endpoint is unreachable.
    }
  })();
  summariesInFlight = promise;
  void promise.finally(() => {
    if (summariesInFlight === promise) {
      summariesInFlight = null;
    }
    if (summariesMutationSeq !== startedSeq && summarySubscribers.size > 0) {
      void refreshSharedSummaries();
    }
  });
  return promise;
}

export function resetTaskSpaceClientCacheForTests(): void {
  summariesCache = [];
  summariesLoaded = false;
  summariesDirty = false;
  summariesMutationSeq = 0;
  summariesInFlight = null;
}

export function useProjectTaskSummaries(): readonly ProjectTaskSpaceSummary[] {
  const [summaries, setSummaries] = useState<readonly ProjectTaskSpaceSummary[]>(() => summariesCache);

  useEffect(() => {
    summarySubscribers.add(setSummaries);
    if (!summariesLoaded || summariesDirty) {
      void refreshSharedSummaries();
    } else if (!summariesEqual(summaries, summariesCache)) {
      setSummaries(summariesCache);
    }
    return () => {
      summarySubscribers.delete(setSummaries);
    };
  }, []);

  return summaries;
}

export function findSummaryForProject(
  summaries: readonly ProjectTaskSpaceSummary[],
  projectPath: string
): ProjectTaskSpaceSummary | undefined {
  const normalized = normalizeProjectPath(projectPath);
  if (normalized === '') return undefined;
  return summaries.find((item) => normalizeProjectPath(item.projectKey) === normalized);
}

export interface UseProjectTaskBoardResult {
  readonly board: ProjectTaskBoardView | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly reload: () => Promise<void>;
}

export function useProjectTaskBoard(project: string): UseProjectTaskBoardResult {
  const [board, setBoard] = useState<ProjectTaskBoardView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const reqIdRef = useRef(0);
  const mountedRef = useRef(true);
  const resolvedProjectKeyRef = useRef('');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(
    async (silent = false) => {
      const reqId = ++reqIdRef.current;
      if (!silent) {
        setLoading(true);
      }
      try {
        const next = await taskSpaceApi.getBoard(project);
        if (!mountedRef.current || reqId !== reqIdRef.current) return;
        resolvedProjectKeyRef.current = normalizeProjectPath(next.space.projectKey);
        setBoard(next);
        setError(null);
      } catch (err) {
        if (!mountedRef.current || reqId !== reqIdRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (mountedRef.current && reqId === reqIdRef.current) {
          setLoading(false);
        }
      }
    },
    [project]
  );

  useEffect(() => {
    resolvedProjectKeyRef.current = '';
    setBoard(null);
    void load(false);
  }, [load]);

  useEffect(() => {
    const normalized = normalizeProjectPath(project);
    return subscribeTaskSpaceUpdated((event) => {
      if (event.projectKey !== undefined) {
        const eventKey = normalizeProjectPath(event.projectKey);
        const resolvedKey = resolvedProjectKeyRef.current;
        if (eventKey !== normalized && (resolvedKey === '' || eventKey !== resolvedKey)) {
          return;
        }
      }
      void load(true);
    });
  }, [load, project]);

  const reload = useCallback(() => load(true), [load]);

  return { board, loading, error, reload };
}

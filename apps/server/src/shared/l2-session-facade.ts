import path from 'node:path';
import type { AgentWorkspace, SessionState } from '@sidera/agent';
import type {
  AutonomyMode,
  ChatMetadata,
  ChatMetadataStore,
  ChatModelOverride,
  ChatPermissionMode,
  ChatShareDeliveryRecord,
  ChatThinkingOverride,
  ChatTodoSummary,
  RuntimeSwitchNotice,
  ShellRecord
} from './session-meta-ports.js';

export interface L2SessionFacade extends ChatMetadataStore {
  flush(): Promise<void>;
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((value, index) => deepEqual(value, right[index]));
  }
  if (typeof left === 'object' && typeof right === 'object') {
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    const leftKeys = Object.keys(leftRecord).filter((key) => leftRecord[key] !== undefined);
    const rightKeys = Object.keys(rightRecord).filter((key) => rightRecord[key] !== undefined);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every(
      (key) => Object.hasOwn(rightRecord, key) && deepEqual(leftRecord[key], rightRecord[key])
    );
  }
  return false;
}

function normalizeRuntimeSwitchNotice(raw: unknown): RuntimeSwitchNotice | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.fromRuntimeId === 'string' &&
    typeof record.toRuntimeId === 'string' &&
    (record.handoffStrategy === 'native_inject_or_delta' ||
      record.handoffStrategy === 'budgeted_envelope') &&
    typeof record.message === 'string' &&
    typeof record.at === 'string'
  ) {
    return {
      fromRuntimeId: record.fromRuntimeId,
      toRuntimeId: record.toRuntimeId,
      handoffStrategy: record.handoffStrategy,
      message: record.message,
      at: record.at
    };
  }
  return null;
}

function normalizeShellRecord(raw: unknown): ShellRecord | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.id !== 'string' || typeof record.command !== 'string') return null;
  return {
    id: record.id,
    command: record.command,
    cwd: typeof record.cwd === 'string' ? record.cwd : '',
    exitCode: typeof record.exitCode === 'number' ? record.exitCode : null,
    stdout: typeof record.stdout === 'string' ? record.stdout : '',
    stderr: typeof record.stderr === 'string' ? record.stderr : '',
    truncated: record.truncated === true,
    timedOut: record.timedOut === true,
    startedAt: typeof record.startedAt === 'string' ? record.startedAt : '',
    completedAt: typeof record.completedAt === 'string' ? record.completedAt : '',
    durationMs: typeof record.durationMs === 'number' ? record.durationMs : 0
  };
}

function normalizeDelivery(raw: unknown): ChatShareDeliveryRecord | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.shareId !== 'string' ||
    typeof record.envelope !== 'string' ||
    (record.deliveryMode !== 'stage_draft' && record.deliveryMode !== 'send_now') ||
    (record.targetKind !== 'chat' && record.targetKind !== 'demand_brief')
  ) {
    return null;
  }
  return {
    shareId: record.shareId,
    envelope: record.envelope,
    deliveryMode: record.deliveryMode,
    targetKind: record.targetKind,
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : new Date().toISOString(),
    ...(typeof record.sourceChatId === 'string' ? { sourceChatId: record.sourceChatId } : {}),
    ...(typeof record.title === 'string' ? { title: record.title } : {})
  };
}

function normalizeModelOverride(raw: unknown): ChatModelOverride | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.modelId !== 'string' || record.modelId.trim().length === 0) return null;
  return {
    ...(typeof record.providerId === 'string' && record.providerId.trim().length > 0
      ? { providerId: record.providerId.trim() }
      : {}),
    modelId: record.modelId.trim()
  };
}

function normalizeThinkingOverride(raw: unknown): ChatThinkingOverride | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  return {
    ...(typeof record.variant === 'string' && record.variant.trim().length > 0
      ? { variant: record.variant.trim() }
      : {})
  };
}

function normalizeTodoSummary(raw: unknown): ChatTodoSummary | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const items = Array.isArray(record.items)
    ? record.items
        .map((entry) => {
          if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
          const item = entry as Record<string, unknown>;
          const content = typeof item.content === 'string' ? item.content : '';
          const status = typeof item.status === 'string' ? item.status : 'pending';
          return { content, status };
        })
        .filter(
          (entry): entry is { readonly content: string; readonly status: string } => entry !== null
        )
    : [];
  const total = items.length;
  const completed = items.filter((item) => item.status === 'completed').length;
  const active = items.find((item) => item.status !== 'completed');
  return {
    total,
    completed,
    ...(active?.content ? { activeText: active.content } : {}),
    items
  };
}

export function normalizeChatMetadataEntry(
  sessionId: string,
  raw: unknown,
  fallbackTime: string
): ChatMetadata {
  const record =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const stringOrNull = (value: unknown): string | null =>
    typeof value === 'string' && value.length > 0 ? value : null;
  const autonomy: AutonomyMode | null =
    record.autonomyMode === 'plan_then_merge_gate' ||
    record.autonomyMode === 'auto_until_merge_gate' ||
    record.autonomyMode === 'full_local_auto'
      ? record.autonomyMode
      : null;
  const permissionMode: ChatPermissionMode | null =
    record.permissionMode === 'full-access' ||
    record.permissionMode === 'read-only' ||
    record.permissionMode === 'inherit'
      ? record.permissionMode
      : null;
  const shellRecords = Array.isArray(record.shellRecords)
    ? record.shellRecords
        .map(normalizeShellRecord)
        .filter((entry): entry is ShellRecord => entry !== null)
    : [];
  const stagedShares = Array.isArray(record.stagedShares)
    ? record.stagedShares
        .map(normalizeDelivery)
        .filter((entry): entry is ChatShareDeliveryRecord => entry !== null)
    : [];
  const deliveredShares = Array.isArray(record.deliveredShares)
    ? record.deliveredShares
        .map(normalizeDelivery)
        .filter((entry): entry is ChatShareDeliveryRecord => entry !== null)
    : [];
  const pinnedAt = typeof record.pinnedAt === 'string' ? record.pinnedAt : null;
  return {
    sessionId,
    title: typeof record.title === 'string' ? record.title : '',
    pinned: record.pinned === true || pinnedAt !== null,
    pinnedAt,
    archived: record.archived === true,
    unbound: record.unbound === true,
    workspaceCwd: stringOrNull(record.workspaceCwd),
    parentChatId: stringOrNull(record.parentChatId),
    spaceId: stringOrNull(record.spaceId),
    demandId: stringOrNull(record.demandId),
    subtopicId: stringOrNull(record.subtopicId),
    subtopic: stringOrNull(record.subtopic),
    branch: stringOrNull(record.branch),
    worktreePath: stringOrNull(record.worktreePath),
    repoRoot: stringOrNull(record.repoRoot),
    isWorktree: record.isWorktree === true,
    roleKind: stringOrNull(record.roleKind),
    baseProfileId: stringOrNull(record.baseProfileId),
    permissionMode,
    autonomyMode: autonomy,
    lastReadAt: stringOrNull(record.lastReadAt),
    unreadCompletedAt: stringOrNull(record.unreadCompletedAt),
    lastRuntimeSwitchNotice: normalizeRuntimeSwitchNotice(record.lastRuntimeSwitchNotice),
    shellRecords,
    stagedShares,
    deliveredShares,
    ...(typeof record.forkContext === 'string' ? { forkContext: record.forkContext } : {}),
    revision:
      typeof record.revision === 'number' &&
      Number.isInteger(record.revision) &&
      record.revision >= 1
        ? record.revision
        : 1,
    topic: stringOrNull(record.topic),
    queuePaused: record.queuePaused === true,
    modelOverride: normalizeModelOverride(record.modelOverride),
    thinkingOverride: normalizeThinkingOverride(record.thinkingOverride),
    todoSummary: normalizeTodoSummary(record.todoSummary),
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : fallbackTime,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : fallbackTime
  };
}

export function chatMetadataFromSessionState(state: SessionState): ChatMetadata {
  const metadata = state.metadata ?? {};
  const merged: Record<string, unknown> = {
    ...metadata,
    title: state.title ?? '',
    archived: state.archived === true,
    pinnedAt: state.pinnedAt ?? null,
    pinned: Boolean(state.pinnedAt),
    permissionMode:
      state.permissionMode ??
      (metadata.permissionMode as ChatPermissionMode | null | undefined) ??
      null,
    queuePaused: state.queuePaused === true,
    revision: state.revision ?? 1,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt
  };
  return normalizeChatMetadataEntry(state.sessionId, merged, state.createdAt);
}

export function sessionExtensionMetadataFromChatMetadata(
  metadata: ChatMetadata
): Record<string, unknown> {
  return {
    unbound: metadata.unbound,
    workspaceCwd: metadata.workspaceCwd,
    parentChatId: metadata.parentChatId,
    spaceId: metadata.spaceId,
    demandId: metadata.demandId,
    subtopicId: metadata.subtopicId,
    subtopic: metadata.subtopic,
    branch: metadata.branch,
    worktreePath: metadata.worktreePath,
    repoRoot: metadata.repoRoot,
    isWorktree: metadata.isWorktree,
    roleKind: metadata.roleKind,
    baseProfileId: metadata.baseProfileId,
    permissionMode: metadata.permissionMode,
    autonomyMode: metadata.autonomyMode,
    lastReadAt: metadata.lastReadAt,
    unreadCompletedAt: metadata.unreadCompletedAt,
    lastRuntimeSwitchNotice: metadata.lastRuntimeSwitchNotice,
    shellRecords: metadata.shellRecords.map((record) => ({ ...record })),
    stagedShares: metadata.stagedShares.map((record) => ({ ...record })),
    deliveredShares: metadata.deliveredShares.map((record) => ({ ...record })),
    forkContext: metadata.forkContext ?? null,
    topic: metadata.topic,
    modelOverride: metadata.modelOverride ? { ...metadata.modelOverride } : null,
    thinkingOverride: metadata.thinkingOverride ? { ...metadata.thinkingOverride } : null,
    todoSummary: metadata.todoSummary
      ? { ...metadata.todoSummary, items: metadata.todoSummary.items.map((item) => ({ ...item })) }
      : null
  };
}

export async function createL2SessionFacade(
  workspace: Pick<AgentWorkspace, 'dataDir' | 'sessionStore' | 'openSession'>
): Promise<L2SessionFacade> {
  const cache = new Map<string, ChatMetadata>();
  const persistChains = new Map<string, Promise<void>>();
  const dirty = new Set<string>();
  const mutationSeq = new Map<string, number>();

  const states = await workspace.sessionStore.listSessions();
  for (const state of states) {
    if (state && typeof state.sessionId === 'string') {
      cache.set(state.sessionId, chatMetadataFromSessionState(state));
    }
  }

  const bumpCachedRevision = (
    sessionId: string,
    revision: number,
    updatedAt?: string
  ): void => {
    const current = cache.get(sessionId);
    if (!current || typeof revision !== 'number') return;
    const nextRevision = Math.max(current.revision, revision);
    const nextUpdatedAt =
      typeof updatedAt === 'string' ? updatedAt : current.updatedAt;
    if (nextRevision === current.revision && nextUpdatedAt === current.updatedAt) return;
    cache.set(sessionId, {
      ...current,
      revision: nextRevision,
      updatedAt: nextUpdatedAt
    });
  };

  const syncFromSessionState = (state: {
    readonly sessionId: string;
    readonly revision?: number;
    readonly updatedAt?: string;
  }): ChatMetadata | null => {
    const current = cache.get(state.sessionId);
    if (!current) return null;
    if (typeof state.revision !== 'number') return current;
    const nextRevision = Math.max(current.revision, state.revision);
    const alignUpdatedAt =
      !dirty.has(state.sessionId) && typeof state.updatedAt === 'string';
    const nextUpdatedAt = alignUpdatedAt ? state.updatedAt! : current.updatedAt;
    if (nextRevision === current.revision && nextUpdatedAt === current.updatedAt) {
      return current;
    }
    const next: ChatMetadata = {
      ...current,
      revision: nextRevision,
      updatedAt: nextUpdatedAt
    };
    cache.set(state.sessionId, next);
    return next;
  };

  const metadataNeedsPersist = (
    state: SessionState,
    metadata: ChatMetadata
  ): boolean => {
    if ((state.title ?? '') !== metadata.title) return true;
    if ((state.archived === true) !== metadata.archived) return true;
    if ((state.pinnedAt ?? null) !== metadata.pinnedAt) return true;
    if ((state.queuePaused === true) !== metadata.queuePaused) return true;
    const extension = sessionExtensionMetadataFromChatMetadata(metadata);
    const stateMetadata = state.metadata ?? {};
    return !Object.entries(extension).every(([key, value]) =>
      deepEqual(stateMetadata[key], value)
    );
  };

  const persistNow = async (sessionId: string): Promise<boolean> => {
    let current = cache.get(sessionId);
    if (!current) return false;
    const state = await workspace.sessionStore.loadSessionState(sessionId);
    if (!state) return false;
    current = cache.get(sessionId);
    if (!current) return false;
    const session = await workspace.openSession({ sessionId });
    current = cache.get(sessionId);
    if (!current) return false;
    const extension = sessionExtensionMetadataFromChatMetadata(current);
    if (!metadataNeedsPersist(session.state, current)) {
      let stateRevision = session.state.revision ?? 1;
      let attempts = 0;
      while (stateRevision < current.revision && attempts < 4) {
        const changedState = await session.updateMetadata(
          {
            title: current.title,
            archived: current.archived,
            pinnedAt: current.pinnedAt,
            metadata: extension
          },
          { mergeMetadata: true }
        );
        if (!cache.has(sessionId)) return false;
        const changedRevision =
          typeof changedState.revision === 'number' ? changedState.revision : stateRevision + 1;
        stateRevision = changedRevision;
        bumpCachedRevision(sessionId, changedRevision, changedState.updatedAt);
        attempts += 1;
      }
      bumpCachedRevision(sessionId, stateRevision);
      return true;
    }
    let updatedState = await session.updateMetadata(
      {
        title: current.title,
        archived: current.archived,
        pinnedAt: current.pinnedAt,
        metadata: extension
      },
      { mergeMetadata: true }
    );
    if (!cache.has(sessionId)) return false;
    const updatedRevision =
      typeof updatedState.revision === 'number' ? updatedState.revision : current.revision + 1;
    bumpCachedRevision(sessionId, updatedRevision, updatedState.updatedAt);
    const latest = cache.get(sessionId);
    if (!latest) return false;
    if ((session.state.queuePaused === true) !== latest.queuePaused) {
      updatedState = await session.setQueuePaused(latest.queuePaused);
      if (!cache.has(sessionId)) return false;
      const pausedRevision =
        typeof updatedState.revision === 'number' ? updatedState.revision : latest.revision + 1;
      bumpCachedRevision(sessionId, pausedRevision, updatedState.updatedAt);
    }
    return true;
  };

  const schedulePersist = (sessionId: string): void => {
    dirty.add(sessionId);
    mutationSeq.set(sessionId, (mutationSeq.get(sessionId) ?? 0) + 1);
    const previous = persistChains.get(sessionId) ?? Promise.resolve();
    const run = async (): Promise<void> => {
      if (!cache.has(sessionId)) {
        dirty.delete(sessionId);
        return;
      }
      const seqBefore = mutationSeq.get(sessionId) ?? 0;
      try {
        await persistNow(sessionId);
        if (!cache.has(sessionId) || (mutationSeq.get(sessionId) ?? 0) === seqBefore) {
          dirty.delete(sessionId);
        }
      } catch {
        if (!cache.has(sessionId)) {
          dirty.delete(sessionId);
        }
      }
    };
    const next = previous.then(run, run);
    persistChains.set(sessionId, next);
    void next.then(() => {
      if (persistChains.get(sessionId) === next) {
        persistChains.delete(sessionId);
      }
    });
  };

  const ensureDefault = (
    sessionId: string,
    defaults?: Partial<ChatMetadata>
  ): ChatMetadata => {
    const existing = cache.get(sessionId);
    if (existing) return existing;
    const timestamp = new Date().toISOString();
    const created = normalizeChatMetadataEntry(
      sessionId,
      {
        ...(defaults ?? {}),
        sessionId,
        createdAt: defaults?.createdAt ?? timestamp,
        updatedAt: defaults?.updatedAt ?? timestamp
      },
      timestamp
    );
    cache.set(sessionId, created);
    return created;
  };

  const upsert = (sessionId: string, patch: Partial<ChatMetadata>): ChatMetadata => {
    const existing = cache.get(sessionId);
    const timestamp = new Date().toISOString();
    const base: ChatMetadata =
      existing ??
      normalizeChatMetadataEntry(
        sessionId,
        {
          sessionId,
          createdAt: patch.createdAt ?? timestamp,
          updatedAt: timestamp
        },
        timestamp
      );
    const mergedRaw: Record<string, unknown> = { ...base };
    for (const [key, value] of Object.entries(patch)) {
      if (key === 'sessionId' || value === undefined) continue;
      mergedRaw[key] = value;
    }
    if (patch.pinned === true && !base.pinned && patch.pinnedAt === undefined) {
      mergedRaw.pinnedAt = timestamp;
    } else if (patch.pinned === false && patch.pinnedAt === undefined) {
      mergedRaw.pinnedAt = null;
    }
    mergedRaw.updatedAt = patch.updatedAt ?? timestamp;
    const next = normalizeChatMetadataEntry(sessionId, mergedRaw, base.createdAt);
    cache.set(sessionId, next);
    schedulePersist(sessionId);
    return next;
  };

  const facade: L2SessionFacade = {
    get(sessionId: string): ChatMetadata | null {
      return cache.get(sessionId) ?? null;
    },

    list(): readonly ChatMetadata[] {
      return [...cache.values()]
        .map((entry) => ({ ...entry }))
        .sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    },

    ensureDefault,

    upsert,

    remove(sessionId: string): boolean {
      if (!cache.has(sessionId)) return false;
      cache.delete(sessionId);
      dirty.delete(sessionId);
      mutationSeq.delete(sessionId);
      return true;
    },

    clearParentReferences(parentChatId: string): readonly string[] {
      const changed: string[] = [];
      const now = new Date().toISOString();
      for (const [sessionId, entry] of [...cache.entries()]) {
        if (entry.parentChatId !== parentChatId) continue;
        const next: ChatMetadata = {
          ...entry,
          parentChatId: null,
          updatedAt: now
        };
        cache.set(sessionId, next);
        schedulePersist(sessionId);
        changed.push(sessionId);
      }
      return changed;
    },

    appendShellRecord(sessionId: string, record: ShellRecord): ChatMetadata {
      const existing = ensureDefault(sessionId);
      const nextRecords = [...existing.shellRecords, record].slice(-50);
      return upsert(sessionId, { shellRecords: nextRecords });
    },

    appendShareDelivery(
      sessionId: string,
      record: ChatShareDeliveryRecord,
      delivered: boolean
    ): ChatMetadata {
      const existing = ensureDefault(sessionId);
      if (delivered) {
        return upsert(sessionId, {
          deliveredShares: [...existing.deliveredShares, record].slice(-100)
        });
      }
      return upsert(sessionId, {
        stagedShares: [...existing.stagedShares, record].slice(-100)
      });
    },

    filePath(): string {
      return path.join(workspace.dataDir, 'sessions');
    },

    syncFromSessionState,

    async flush(): Promise<void> {
      for (let round = 0; round < 2; round += 1) {
        for (const sessionId of [...dirty]) {
          if (!persistChains.has(sessionId)) schedulePersist(sessionId);
        }
        const pendingChains = [...persistChains.values()];
        if (pendingChains.length === 0) break;
        await Promise.all(pendingChains.map((chain) => chain.catch(() => undefined)));
        await Promise.resolve();
        if (dirty.size === 0) break;
      }
    }
  };

  return facade;
}

export function createInMemoryChatMetadataStore(): ChatMetadataStore {
  const cache = new Map<string, ChatMetadata>();

  const ensureDefault = (
    sessionId: string,
    defaults?: Partial<ChatMetadata>
  ): ChatMetadata => {
    const existing = cache.get(sessionId);
    if (existing) return existing;
    const timestamp = new Date().toISOString();
    const created = normalizeChatMetadataEntry(
      sessionId,
      {
        ...(defaults ?? {}),
        sessionId,
        createdAt: defaults?.createdAt ?? timestamp,
        updatedAt: defaults?.updatedAt ?? timestamp
      },
      timestamp
    );
    cache.set(sessionId, created);
    return created;
  };

  const upsert = (sessionId: string, patch: Partial<ChatMetadata>): ChatMetadata => {
    const existing = cache.get(sessionId);
    const timestamp = new Date().toISOString();
    const base: ChatMetadata =
      existing ??
      normalizeChatMetadataEntry(
        sessionId,
        { sessionId, createdAt: patch.createdAt ?? timestamp, updatedAt: timestamp },
        timestamp
      );
    const mergedRaw: Record<string, unknown> = { ...base };
    for (const [key, value] of Object.entries(patch)) {
      if (key === 'sessionId' || value === undefined) continue;
      mergedRaw[key] = value;
    }
    if (patch.pinned === true && !base.pinned && patch.pinnedAt === undefined) {
      mergedRaw.pinnedAt = timestamp;
    } else if (patch.pinned === false && patch.pinnedAt === undefined) {
      mergedRaw.pinnedAt = null;
    }
    mergedRaw.updatedAt = patch.updatedAt ?? timestamp;
    const next = normalizeChatMetadataEntry(sessionId, mergedRaw, base.createdAt);
    cache.set(sessionId, next);
    return next;
  };

  return {
    get(sessionId: string): ChatMetadata | null {
      return cache.get(sessionId) ?? null;
    },
    list(): readonly ChatMetadata[] {
      return [...cache.values()]
        .map((entry) => ({ ...entry }))
        .sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    },
    ensureDefault,
    upsert,
    remove(sessionId: string): boolean {
      return cache.delete(sessionId);
    },
    clearParentReferences(parentChatId: string): readonly string[] {
      const changed: string[] = [];
      const now = new Date().toISOString();
      for (const [sessionId, entry] of [...cache.entries()]) {
        if (entry.parentChatId !== parentChatId) continue;
        cache.set(sessionId, { ...entry, parentChatId: null, updatedAt: now });
        changed.push(sessionId);
      }
      return changed;
    },
    appendShellRecord(sessionId: string, record: ShellRecord): ChatMetadata {
      const existing = ensureDefault(sessionId);
      return upsert(sessionId, { shellRecords: [...existing.shellRecords, record].slice(-50) });
    },
    appendShareDelivery(
      sessionId: string,
      record: ChatShareDeliveryRecord,
      delivered: boolean
    ): ChatMetadata {
      const existing = ensureDefault(sessionId);
      if (delivered) {
        return upsert(sessionId, {
          deliveredShares: [...existing.deliveredShares, record].slice(-100)
        });
      }
      return upsert(sessionId, {
        stagedShares: [...existing.stagedShares, record].slice(-100)
      });
    },
    filePath(): string {
      return ':memory:';
    }
  };
}

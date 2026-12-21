import path from 'node:path';
import { readJsonFile, writeJsonAtomic0600 } from './atomic-json.js';

export type AutonomyMode = 'plan_then_merge_gate' | 'auto_until_merge_gate' | 'full_local_auto';
export type ChatPermissionMode = 'full-access' | 'read-only' | 'inherit';

export interface RuntimeSwitchNotice {
  readonly fromRuntimeId: string;
  readonly toRuntimeId: string;
  readonly handoffStrategy: 'native_inject_or_delta' | 'budgeted_envelope';
  readonly message: string;
  readonly at: string;
}

export interface ShellRecord {
  readonly id: string;
  readonly command: string;
  readonly cwd: string;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly timedOut: boolean;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly durationMs: number;
}

export interface ChatShareDeliveryRecord {
  readonly shareId: string;
  readonly envelope: string;
  readonly deliveryMode: 'stage_draft' | 'send_now';
  readonly targetKind: 'chat' | 'demand_brief';
  readonly createdAt: string;
  readonly sourceChatId?: string;
  readonly title?: string;
}

export interface ChatMetadata {
  readonly sessionId: string;
  title: string;
  pinned: boolean;
  pinnedAt: string | null;
  archived: boolean;
  unbound: boolean;
  workspaceCwd: string | null;
  parentChatId: string | null;
  spaceId: string | null;
  demandId: string | null;
  subtopicId: string | null;
  subtopic: string | null;
  branch: string | null;
  worktreePath: string | null;
  repoRoot: string | null;
  isWorktree: boolean;
  roleKind: string | null;
  baseProfileId: string | null;
  permissionMode: ChatPermissionMode | null;
  autonomyMode: AutonomyMode | null;
  lastReadAt: string | null;
  unreadCompletedAt: string | null;
  lastRuntimeSwitchNotice: RuntimeSwitchNotice | null;
  shellRecords: ShellRecord[];
  stagedShares: ChatShareDeliveryRecord[];
  deliveredShares: ChatShareDeliveryRecord[];
  forkContext?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChatMetadataStore {
  get(sessionId: string): ChatMetadata | null;
  list(): readonly ChatMetadata[];
  ensureDefault(
    sessionId: string,
    defaults?: Partial<ChatMetadata>
  ): ChatMetadata;
  upsert(sessionId: string, patch: Partial<ChatMetadata>): ChatMetadata;
  remove(sessionId: string): boolean;
  clearParentReferences(parentChatId: string): readonly string[];
  appendShellRecord(sessionId: string, record: ShellRecord): ChatMetadata;
  appendShareDelivery(
    sessionId: string,
    record: ChatShareDeliveryRecord,
    delivered: boolean
  ): ChatMetadata;
  filePath(): string;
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

function normalizeEntry(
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
  const autonomy =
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
  return {
    sessionId,
    title: typeof record.title === 'string' ? record.title : '',
    pinned: record.pinned === true,
    pinnedAt: typeof record.pinnedAt === 'string' ? record.pinnedAt : null,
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
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : fallbackTime,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : fallbackTime
  };
}

export function createChatMetadataStore(dataDir: string): ChatMetadataStore {
  const rootDir = path.resolve(dataDir);
  const indexPath = path.join(rootDir, 'l4', 'chat-index.json');
  const loaded = readJsonFile<{ readonly chats?: Record<string, unknown> } | null>(
    indexPath,
    null
  );
  const chats: Record<string, ChatMetadata> = {};
  const now = new Date().toISOString();
  if (loaded?.chats && typeof loaded.chats === 'object') {
    for (const [sessionId, raw] of Object.entries(loaded.chats)) {
      chats[sessionId] = normalizeEntry(sessionId, raw, now);
    }
  }

  const save = (): void => {
    writeJsonAtomic0600(indexPath, { version: 2, chats });
  };
  save();

  const ensureDefault = (
    sessionId: string,
    defaults?: Partial<ChatMetadata>
  ): ChatMetadata => {
    const existing = chats[sessionId];
    if (existing) return existing;
    const timestamp = new Date().toISOString();
    const created: ChatMetadata = normalizeEntry(
      sessionId,
      {
        ...(defaults ?? {}),
        sessionId,
        createdAt: defaults?.createdAt ?? timestamp,
        updatedAt: defaults?.updatedAt ?? timestamp
      },
      timestamp
    );
    chats[sessionId] = created;
    save();
    return created;
  };

  return {
    get(sessionId: string): ChatMetadata | null {
      return chats[sessionId] ?? null;
    },

    list(): readonly ChatMetadata[] {
      return Object.values(chats)
        .map((entry) => ({ ...entry }))
        .sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    },

    ensureDefault,

    upsert(sessionId: string, patch: Partial<ChatMetadata>): ChatMetadata {
      const existing = chats[sessionId];
      const timestamp = new Date().toISOString();
      const base: ChatMetadata =
        existing ??
        normalizeEntry(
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
      const next = normalizeEntry(sessionId, mergedRaw, base.createdAt);
      chats[sessionId] = next;
      save();
      return next;
    },

    remove(sessionId: string): boolean {
      if (!Object.hasOwn(chats, sessionId)) return false;
      delete chats[sessionId];
      save();
      return true;
    },

    clearParentReferences(parentChatId: string): readonly string[] {
      const changed: string[] = [];
      for (const [sessionId, entry] of Object.entries(chats)) {
        if (entry.parentChatId !== parentChatId) continue;
        chats[sessionId] = {
          ...entry,
          parentChatId: null,
          updatedAt: new Date().toISOString()
        };
        changed.push(sessionId);
      }
      if (changed.length > 0) save();
      return changed;
    },

    appendShellRecord(sessionId: string, record: ShellRecord): ChatMetadata {
      const existing = ensureDefault(sessionId);
      const nextRecords = [...existing.shellRecords, record].slice(-50);
      return this.upsert(sessionId, { shellRecords: nextRecords });
    },

    appendShareDelivery(
      sessionId: string,
      record: ChatShareDeliveryRecord,
      delivered: boolean
    ): ChatMetadata {
      const existing = ensureDefault(sessionId);
      if (delivered) {
        return this.upsert(sessionId, {
          deliveredShares: [...existing.deliveredShares, record].slice(-100)
        });
      }
      return this.upsert(sessionId, {
        stagedShares: [...existing.stagedShares, record].slice(-100)
      });
    },

    filePath(): string {
      return indexPath;
    }
  };
}

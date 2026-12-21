import fs from 'node:fs';
import path from 'node:path';
import { readJsonFile, writeJsonAtomic0600 } from '../../shared/atomic-json.js';

export type UiInputKind = 'message' | 'compact';

export type UiInputStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'interrupted'
  | 'rejected'
  | 'withdrawn';

export interface UiInputRecord {
  readonly inputId: string;
  readonly kind: UiInputKind;
  readonly text: string;
  readonly queueOrder: number;
  readonly revision: number;
  readonly executionId?: string;
  readonly status: UiInputStatus;
  readonly reasonCode?: string;
  readonly errorMessage?: string;
  readonly responsibleRole?: { readonly roleId: string };
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type UiChatRecordKind =
  | 'input.submitted'
  | 'input.accepted'
  | 'input.finished'
  | 'input.rejected'
  | 'reply.delta'
  | 'reasoning.delta'
  | 'tool.start'
  | 'tool.update'
  | 'tool.result'
  | 'status'
  | 'terminal'
  | 'chat.shell_command'
  | 'directory.changed'
  | 'queue.paused'
  | 'queue.resumed';

export interface UiChatRecord {
  readonly sequence: number;
  readonly executionId?: string;
  readonly kind: UiChatRecordKind;
  readonly createdAt: string;
  readonly data: Record<string, unknown>;
}

export interface UiRecordStore {
  filePath(chatId: string): string;
  hasPersisted(chatId: string): boolean;
  isBackfilled(chatId: string): boolean;
  markInitialized(chatId: string): void;
  listInputs(
    chatId: string,
    afterOrder?: number,
    limit?: number
  ): readonly UiInputRecord[];
  getInput(chatId: string, inputId: string): UiInputRecord | null;
  createInput(
    chatId: string,
    input: {
      readonly inputId: string;
      readonly kind: UiInputKind;
      readonly text: string;
      readonly status: UiInputStatus;
      readonly executionId?: string;
      readonly reasonCode?: string;
      readonly errorMessage?: string;
      readonly responsibleRole?: { readonly roleId: string };
      readonly createdAt?: string;
    }
  ): UiInputRecord;
  updateInput(
    chatId: string,
    inputId: string,
    patch: Partial<{
      readonly text: string;
      readonly status: UiInputStatus;
      readonly executionId: string;
      readonly reasonCode: string | undefined;
      readonly errorMessage: string | undefined;
      readonly responsibleRole: { readonly roleId: string } | undefined;
    }>,
    options?: { readonly incrementRevision?: boolean; readonly updatedAt?: string }
  ): UiInputRecord | null;
  listRecords(
    chatId: string,
    afterSequence?: number,
    limit?: number
  ): {
    readonly records: readonly UiChatRecord[];
    readonly nextSequence: number;
    readonly hasMore: boolean;
  };
  appendRecord(
    chatId: string,
    kind: UiChatRecordKind,
    data: Record<string, unknown>,
    options?: {
      readonly executionId?: string;
      readonly createdAt?: string;
    }
  ): UiChatRecord;
  subscribeRecords(chatId: string, listener: (record: UiChatRecord) => void): () => void;
  deleteChat(chatId: string): void;
}

interface ChatRecordState {
  version: 1;
  backfilled: boolean;
  nextSequence: number;
  nextOrder: number;
  inputs: Record<string, UiInputRecord>;
  records: UiChatRecord[];
}

function emptyState(): ChatRecordState {
  return {
    version: 1,
    backfilled: false,
    nextSequence: 1,
    nextOrder: 0,
    inputs: {},
    records: []
  };
}

function normalizeInput(raw: unknown): UiInputRecord | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.inputId !== 'string' ||
    (record.kind !== 'message' && record.kind !== 'compact') ||
    typeof record.text !== 'string'
  ) {
    return null;
  }
  const status: UiInputStatus =
    record.status === 'queued' ||
    record.status === 'running' ||
    record.status === 'succeeded' ||
    record.status === 'failed' ||
    record.status === 'interrupted' ||
    record.status === 'rejected' ||
    record.status === 'withdrawn'
      ? record.status
      : 'queued';
  const now = new Date().toISOString();
  const roleRaw = record.responsibleRole;
  const responsibleRole =
    typeof roleRaw === 'object' &&
    roleRaw !== null &&
    !Array.isArray(roleRaw) &&
    typeof (roleRaw as Record<string, unknown>).roleId === 'string'
      ? { roleId: (roleRaw as Record<string, unknown>).roleId as string }
      : undefined;
  return {
    inputId: record.inputId,
    kind: record.kind,
    text: record.text,
    queueOrder:
      typeof record.queueOrder === 'number' &&
      Number.isInteger(record.queueOrder) &&
      record.queueOrder >= 1
        ? record.queueOrder
        : 1,
    revision:
      typeof record.revision === 'number' &&
      Number.isInteger(record.revision) &&
      record.revision >= 1
        ? record.revision
        : 1,
    ...(typeof record.executionId === 'string' ? { executionId: record.executionId } : {}),
    status,
    ...(typeof record.reasonCode === 'string' ? { reasonCode: record.reasonCode } : {}),
    ...(typeof record.errorMessage === 'string' ? { errorMessage: record.errorMessage } : {}),
    ...(responsibleRole ? { responsibleRole } : {}),
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : now,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : now
  };
}

function normalizeRecord(raw: unknown): UiChatRecord | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.sequence !== 'number' ||
    !Number.isInteger(record.sequence) ||
    record.sequence < 1 ||
    typeof record.kind !== 'string' ||
    typeof record.data !== 'object' ||
    record.data === null ||
    Array.isArray(record.data)
  ) {
    return null;
  }
  return {
    sequence: record.sequence,
    ...(typeof record.executionId === 'string' ? { executionId: record.executionId } : {}),
    kind: record.kind as UiChatRecordKind,
    createdAt:
      typeof record.createdAt === 'string' ? record.createdAt : new Date().toISOString(),
    data: { ...(record.data as Record<string, unknown>) }
  };
}

export function createUiRecordStore(dataDir: string): UiRecordStore {
  const rootDir = path.join(path.resolve(dataDir), 'l4', 'chat-records');
  const states = new Map<string, ChatRecordState>();
  const listeners = new Map<string, Set<(record: UiChatRecord) => void>>();

  const filePath = (chatId: string): string =>
    path.join(rootDir, `${encodeURIComponent(chatId)}.json`);

  const loadState = (chatId: string): ChatRecordState => {
    const cached = states.get(chatId);
    if (cached) return cached;
    const loaded = readJsonFile<Record<string, unknown> | null>(filePath(chatId), null);
    const state = emptyState();
    if (loaded && typeof loaded === 'object') {
      state.backfilled = loaded.backfilled === true;
      const inputsRaw = loaded.inputs;
      if (inputsRaw && typeof inputsRaw === 'object' && !Array.isArray(inputsRaw)) {
        for (const raw of Object.values(inputsRaw as Record<string, unknown>)) {
          const normalized = normalizeInput(raw);
          if (normalized) state.inputs[normalized.inputId] = normalized;
        }
      }
      if (Array.isArray(loaded.records)) {
        for (const raw of loaded.records) {
          const normalized = normalizeRecord(raw);
          if (normalized) state.records.push(normalized);
        }
        state.records.sort((a, b) => a.sequence - b.sequence);
      }
      state.nextSequence =
        typeof loaded.nextSequence === 'number' &&
        Number.isInteger(loaded.nextSequence) &&
        loaded.nextSequence >= 1
          ? loaded.nextSequence
          : (state.records.at(-1)?.sequence ?? 0) + 1;
      state.nextOrder =
        typeof loaded.nextOrder === 'number' &&
        Number.isInteger(loaded.nextOrder) &&
        loaded.nextOrder >= 0
          ? loaded.nextOrder
          : Object.values(state.inputs).reduce((max, input) => Math.max(max, input.queueOrder), 0);
    }
    states.set(chatId, state);
    return state;
  };

  const saveState = (chatId: string, state: ChatRecordState): void => {
    fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    writeJsonAtomic0600(filePath(chatId), state);
  };

  const cloneInput = (input: UiInputRecord): UiInputRecord => ({
    ...input,
    ...(input.responsibleRole ? { responsibleRole: { ...input.responsibleRole } } : {})
  });

  return {
    filePath,

    hasPersisted(chatId: string): boolean {
      return fs.existsSync(filePath(chatId));
    },

    isBackfilled(chatId: string): boolean {
      return loadState(chatId).backfilled === true;
    },

    markInitialized(chatId: string): void {
      const state = loadState(chatId);
      state.backfilled = true;
      saveState(chatId, state);
    },

    listInputs(chatId: string, afterOrder = 0, limit = 200): readonly UiInputRecord[] {
      const state = loadState(chatId);
      return Object.values(state.inputs)
        .filter((input) => input.queueOrder > afterOrder)
        .sort((a, b) => a.queueOrder - b.queueOrder || a.createdAt.localeCompare(b.createdAt))
        .slice(0, Math.max(1, Math.min(1000, Math.floor(limit))))
        .map(cloneInput);
    },

    getInput(chatId: string, inputId: string): UiInputRecord | null {
      const state = loadState(chatId);
      const input = state.inputs[inputId];
      return input ? cloneInput(input) : null;
    },

    createInput(chatId, input): UiInputRecord {
      const state = loadState(chatId);
      const now = input.createdAt ?? new Date().toISOString();
      const queueOrder = ++state.nextOrder;
      const record: UiInputRecord = {
        inputId: input.inputId,
        kind: input.kind,
        text: input.text,
        queueOrder,
        revision: 1,
        ...(input.executionId ? { executionId: input.executionId } : {}),
        status: input.status,
        ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}),
        ...(input.errorMessage ? { errorMessage: input.errorMessage } : {}),
        ...(input.responsibleRole
          ? { responsibleRole: { ...input.responsibleRole } }
          : {}),
        createdAt: now,
        updatedAt: now
      };
      state.inputs[record.inputId] = record;
      saveState(chatId, state);
      return cloneInput(record);
    },

    updateInput(chatId, inputId, patch, options = {}): UiInputRecord | null {
      const state = loadState(chatId);
      const existing = state.inputs[inputId];
      if (!existing) return null;
      const next: UiInputRecord = {
        ...existing,
        ...(patch.text !== undefined ? { text: patch.text } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.executionId !== undefined ? { executionId: patch.executionId } : {}),
        ...(Object.hasOwn(patch, 'reasonCode')
          ? patch.reasonCode !== undefined
            ? { reasonCode: patch.reasonCode }
            : {}
          : {}),
        ...(Object.hasOwn(patch, 'errorMessage')
          ? patch.errorMessage !== undefined
            ? { errorMessage: patch.errorMessage }
            : {}
          : {}),
        ...(Object.hasOwn(patch, 'responsibleRole')
          ? patch.responsibleRole !== undefined
            ? { responsibleRole: { ...patch.responsibleRole } }
            : {}
          : {}),
        revision: existing.revision + (options.incrementRevision === false ? 0 : 1),
        updatedAt: options.updatedAt ?? new Date().toISOString()
      };
      const cleaned = { ...next } as Record<string, unknown>;
      if (Object.hasOwn(patch, 'reasonCode') && patch.reasonCode === undefined) {
        delete cleaned.reasonCode;
      }
      if (Object.hasOwn(patch, 'errorMessage') && patch.errorMessage === undefined) {
        delete cleaned.errorMessage;
      }
      if (Object.hasOwn(patch, 'responsibleRole') && patch.responsibleRole === undefined) {
        delete cleaned.responsibleRole;
      }
      const finalRecord = cleaned as unknown as UiInputRecord;
      state.inputs[inputId] = finalRecord;
      saveState(chatId, state);
      return cloneInput(finalRecord);
    },

    listRecords(chatId, afterSequence = 0, limit = 200): {
      readonly records: readonly UiChatRecord[];
      readonly nextSequence: number;
      readonly hasMore: boolean;
    } {
      const state = loadState(chatId);
      const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
      const matching = state.records.filter((record) => record.sequence > afterSequence);
      const page = matching.slice(0, safeLimit).map((record) => ({
        ...record,
        data: { ...record.data }
      }));
      return {
        records: page,
        nextSequence: page.length > 0 ? page[page.length - 1]!.sequence : afterSequence,
        hasMore: matching.length > safeLimit
      };
    },

    appendRecord(chatId, kind, data, options = {}): UiChatRecord {
      const state = loadState(chatId);
      const sequence = state.nextSequence++;
      const record: UiChatRecord = {
        sequence,
        ...(options.executionId ? { executionId: options.executionId } : {}),
        kind,
        createdAt: options.createdAt ?? new Date().toISOString(),
        data: { ...data }
      };
      state.records.push(record);
      if (state.records.length > 5000) {
        state.records.splice(0, state.records.length - 5000);
      }
      saveState(chatId, state);
      for (const listener of [...(listeners.get(chatId) ?? [])]) {
        try {
          listener({ ...record, data: { ...record.data } });
        } catch {
          // Subscriber failures must not affect record persistence.
        }
      }
      return { ...record, data: { ...record.data } };
    },

    subscribeRecords(chatId, listener): () => void {
      let set = listeners.get(chatId);
      if (!set) {
        set = new Set();
        listeners.set(chatId, set);
      }
      set.add(listener);
      return () => {
        const current = listeners.get(chatId);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) listeners.delete(chatId);
      };
    },

    deleteChat(chatId: string): void {
      states.delete(chatId);
      listeners.delete(chatId);
      try {
        fs.rmSync(filePath(chatId), { force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
  };
}

import fs from 'node:fs';
import path from 'node:path';
import type { AgentWorkspace, LedgerTurnCompletedEntry } from '@sidera/agent';
import type { ChatMetadata, ChatMetadataStore } from '../../shared/session-meta-ports.js';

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

export interface LedgerRecordProjector extends UiRecordStore {
  ensureHydrated(chatId: string): Promise<void>;
  ingestLedgerEntry(
    chatId: string,
    entry: LedgerTurnCompletedEntry,
    meta?: ChatMetadata | null
  ): void;
  markLedgerTurnProjected(chatId: string, turnId: string): void;
  patchRecordData(
    chatId: string,
    sequence: number,
    patch: Record<string, unknown>
  ): UiChatRecord | null;
}

interface ChatProjectorState {
  hydrated: boolean;
  hydrating: Promise<void> | null;
  nextSequence: number;
  nextOrder: number;
  inputs: Map<string, UiInputRecord>;
  records: UiChatRecord[];
  readonly projectedTurnIds: Set<string>;
}

interface PendingProjectedRecord {
  readonly executionId?: string;
  readonly kind: UiChatRecordKind;
  readonly createdAt: string;
  readonly data: Record<string, unknown>;
}

function emptyState(): ChatProjectorState {
  return {
    hydrated: false,
    hydrating: null,
    nextSequence: 1,
    nextOrder: 0,
    inputs: new Map(),
    records: [],
    projectedTurnIds: new Set<string>()
  };
}

function cloneInput(input: UiInputRecord): UiInputRecord {
  return {
    ...input,
    ...(input.responsibleRole ? { responsibleRole: { ...input.responsibleRole } } : {})
  };
}

function cloneRecord(record: UiChatRecord): UiChatRecord {
  return { ...record, data: { ...record.data } };
}

function mapLedgerOutcome(entry: LedgerTurnCompletedEntry): {
  readonly inputStatus: UiInputStatus;
  readonly terminalOutcome: 'succeeded' | 'failed' | 'interrupted';
} {
  if (entry.outcome === 'failed') {
    return { inputStatus: 'failed', terminalOutcome: 'failed' };
  }
  if (entry.outcome === 'aborted') {
    return { inputStatus: 'interrupted', terminalOutcome: 'interrupted' };
  }
  return { inputStatus: 'succeeded', terminalOutcome: 'succeeded' };
}

function buildProjectedTurnInput(
  entry: LedgerTurnCompletedEntry,
  queueOrder: number,
  fallbackTime: string
): UiInputRecord {
  const inputId = entry.turnId || `turn_${entry.turnNumber}`;
  const executionId = entry.turnId || inputId;
  const createdAt = entry.timestamp || fallbackTime;
  const { inputStatus } = mapLedgerOutcome(entry);
  return {
    inputId,
    kind: 'message',
    text: entry.userText,
    queueOrder,
    revision: 1,
    executionId,
    status: inputStatus,
    ...(entry.errorMessage ? { errorMessage: entry.errorMessage } : {}),
    createdAt,
    updatedAt: createdAt
  };
}

function buildProjectedTurnRecords(
  entry: LedgerTurnCompletedEntry,
  queueOrder: number,
  fallbackTime: string
): PendingProjectedRecord[] {
  const inputId = entry.turnId || `turn_${entry.turnNumber}`;
  const executionId = entry.turnId || inputId;
  const createdAt = entry.timestamp || fallbackTime;
  const { inputStatus, terminalOutcome } = mapLedgerOutcome(entry);
  const records: PendingProjectedRecord[] = [];
  records.push({
    executionId,
    kind: 'input.submitted',
    createdAt,
    data: { inputId, kind: 'message', text: entry.userText, queueOrder }
  });
  records.push({
    executionId,
    kind: 'input.accepted',
    createdAt,
    data: { inputId, executionId }
  });
  if (typeof entry.reasoningText === 'string' && entry.reasoningText.length > 0) {
    records.push({
      executionId,
      kind: 'reasoning.delta',
      createdAt,
      data: { delta: entry.reasoningText }
    });
  }
  for (const tool of entry.toolSummaries ?? []) {
    const fileChanges = Array.isArray(tool.fileChanges)
      ? tool.fileChanges.map((change) => ({ ...change }))
      : undefined;
    records.push({
      executionId,
      kind: 'tool.start',
      createdAt,
      data: {
        toolCallId: tool.callId,
        name: tool.toolName,
        preview: tool.preview,
        status: tool.status,
        ...(tool.input !== undefined ? { input: tool.input } : {}),
        ...(fileChanges ? { fileChanges } : {})
      }
    });
    records.push({
      executionId,
      kind: 'tool.result',
      createdAt,
      data: {
        toolCallId: tool.callId,
        name: tool.toolName,
        output: tool.preview,
        ok: tool.status !== 'failed',
        preview: tool.preview,
        status: tool.status,
        ...(tool.input !== undefined ? { input: tool.input } : {}),
        ...(fileChanges ? { fileChanges } : {})
      }
    });
  }
  if (typeof entry.assistantText === 'string' && entry.assistantText.length > 0) {
    records.push({
      executionId,
      kind: 'reply.delta',
      createdAt,
      data: { delta: entry.assistantText }
    });
  }
  records.push({
    executionId,
    kind: 'input.finished',
    createdAt,
    data: { inputId, executionId, state: inputStatus }
  });
  records.push({
    executionId,
    kind: 'terminal',
    createdAt,
    data: {
      outcome: terminalOutcome,
      text: entry.assistantText,
      ...(entry.errorMessage ? { errorMessage: entry.errorMessage } : {}),
      ...(Array.isArray(entry.fileChanges) && entry.fileChanges.length > 0
        ? { fileChanges: entry.fileChanges.map((change) => ({ ...change })) }
        : {})
    }
  });
  return records;
}

export function createLedgerRecordProjector(input: {
  readonly workspace: Pick<AgentWorkspace, 'dataDir' | 'sessionStore'>;
  readonly sessionMeta: Pick<ChatMetadataStore, 'get'>;
}): LedgerRecordProjector {
  const { workspace, sessionMeta } = input;
  const states = new Map<string, ChatProjectorState>();
  const listeners = new Map<string, Set<(record: UiChatRecord) => void>>();

  const getState = (chatId: string): ChatProjectorState => {
    const existing = states.get(chatId);
    if (existing) return existing;
    const created = emptyState();
    states.set(chatId, created);
    return created;
  };

  const ensureHydrated = async (chatId: string): Promise<void> => {
    const state = getState(chatId);
    if (state.hydrated) return;
    if (state.hydrating) return state.hydrating;
    const run = (async () => {
      let entries: readonly import('@sidera/agent').LedgerEntry[] = [];
      let sessionState: Awaited<ReturnType<typeof workspace.sessionStore.loadSessionState>> = null;
      try {
        entries = await workspace.sessionStore.readLedgerEntries(chatId);
      } catch {
        entries = [];
      }
      try {
        sessionState = await workspace.sessionStore.loadSessionState(chatId);
      } catch {
        sessionState = null;
      }
      const meta: ChatMetadata | null = sessionMeta.get(chatId);
      const fallbackTime =
        sessionState?.createdAt ?? meta?.createdAt ?? new Date().toISOString();

      // Live in-process overlay entries that may have been recorded before the
      // first cold-start hydration request arrived.
      const liveInputs = new Map(state.inputs);
      const liveRecords = [...state.records];
      const liveInputIds = new Set<string>(liveInputs.keys());
      const liveSubmittedInputIds = new Set<string>();
      const liveShellIds = new Set<string>();
      for (const record of liveRecords) {
        if (record.kind === 'input.submitted' && typeof record.data.inputId === 'string') {
          liveSubmittedInputIds.add(record.data.inputId);
        }
        if (record.kind === 'chat.shell_command' && typeof record.data.id === 'string') {
          liveShellIds.add(record.data.id);
        }
      }

      const turnEntries = entries
        .filter((entry): entry is LedgerTurnCompletedEntry => entry.kind === 'turn_completed')
        .sort((left, right) => left.seq - right.seq || left.turnNumber - right.turnNumber);

      const projectedItems: Array<{
        readonly at: string;
        readonly order: number;
        readonly apply: () => void;
      }> = [];
      let itemOrder = 0;
      let baselineOrder = 0;
      const baselineInputs: UiInputRecord[] = [];
      const baselineRecords: PendingProjectedRecord[] = [];

      for (const entry of turnEntries) {
        const inputId = entry.turnId || `turn_${entry.turnNumber}`;
        state.projectedTurnIds.add(inputId);
        if (liveInputIds.has(inputId) || liveSubmittedInputIds.has(inputId)) continue;
        const createdAt = entry.timestamp || fallbackTime;
        const executionId = entry.turnId || inputId;
        projectedItems.push({
          at: createdAt,
          order: itemOrder++,
          apply: () => {
            const { inputStatus, terminalOutcome } = mapLedgerOutcome(entry);
            const queueOrder = ++baselineOrder;
            baselineInputs.push({
              inputId,
              kind: 'message',
              text: entry.userText,
              queueOrder,
              revision: 1,
              executionId,
              status: inputStatus,
              ...(entry.errorMessage ? { errorMessage: entry.errorMessage } : {}),
              createdAt,
              updatedAt: createdAt
            });
            baselineRecords.push({
              executionId,
              kind: 'input.submitted',
              createdAt,
              data: {
                inputId,
                kind: 'message',
                text: entry.userText,
                queueOrder
              }
            });
            baselineRecords.push({
              executionId,
              kind: 'input.accepted',
              createdAt,
              data: { inputId, executionId }
            });
            if (typeof entry.reasoningText === 'string' && entry.reasoningText.length > 0) {
              baselineRecords.push({
                executionId,
                kind: 'reasoning.delta',
                createdAt,
                data: { delta: entry.reasoningText }
              });
            }
            for (const tool of entry.toolSummaries ?? []) {
              const fileChanges = Array.isArray(tool.fileChanges)
                ? tool.fileChanges.map((change) => ({ ...change }))
                : undefined;
              baselineRecords.push({
                executionId,
                kind: 'tool.start',
                createdAt,
                data: {
                  toolCallId: tool.callId,
                  name: tool.toolName,
                  preview: tool.preview,
                  status: tool.status,
                  ...(tool.input !== undefined ? { input: tool.input } : {}),
                  ...(fileChanges ? { fileChanges } : {})
                }
              });
              baselineRecords.push({
                executionId,
                kind: 'tool.result',
                createdAt,
                data: {
                  toolCallId: tool.callId,
                  name: tool.toolName,
                  output: tool.preview,
                  ok: tool.status !== 'failed',
                  preview: tool.preview,
                  status: tool.status,
                  ...(tool.input !== undefined ? { input: tool.input } : {}),
                  ...(fileChanges ? { fileChanges } : {})
                }
              });
            }
            if (typeof entry.assistantText === 'string' && entry.assistantText.length > 0) {
              baselineRecords.push({
                executionId,
                kind: 'reply.delta',
                createdAt,
                data: { delta: entry.assistantText }
              });
            }
            baselineRecords.push({
              executionId,
              kind: 'input.finished',
              createdAt,
              data: { inputId, executionId, state: inputStatus }
            });
            baselineRecords.push({
              executionId,
              kind: 'terminal',
              createdAt,
              data: {
                outcome: terminalOutcome,
                text: entry.assistantText,
                ...(entry.errorMessage ? { errorMessage: entry.errorMessage } : {}),
                ...(Array.isArray(entry.fileChanges) && entry.fileChanges.length > 0
                  ? { fileChanges: entry.fileChanges.map((change) => ({ ...change })) }
                  : {})
              }
            });
          }
        });
      }

      for (const shell of meta?.shellRecords ?? []) {
        if (liveShellIds.has(shell.id)) continue;
        const createdAt = shell.completedAt || shell.startedAt || fallbackTime;
        projectedItems.push({
          at: createdAt,
          order: itemOrder++,
          apply: () => {
            baselineRecords.push({
              kind: 'chat.shell_command',
              createdAt,
              data: { ...shell }
            });
          }
        });
      }

      projectedItems.sort(
        (left, right) => left.at.localeCompare(right.at) || left.order - right.order
      );
      for (const item of projectedItems) item.apply();

      const queuedInputs: UiInputRecord[] = [];
      const projectedInputIds = new Set(baselineInputs.map((entry) => entry.inputId));
      for (const queued of sessionState?.queuedInputs ?? []) {
        if (liveInputIds.has(queued.queueId) || projectedInputIds.has(queued.queueId)) continue;
        projectedInputIds.add(queued.queueId);
        const enqueuedAt = queued.enqueuedAt || fallbackTime;
        const queueOrder = ++baselineOrder;
        queuedInputs.push({
          inputId: queued.queueId,
          kind: 'message',
          text: queued.text,
          queueOrder,
          revision: 1,
          status: 'queued',
          createdAt: enqueuedAt,
          updatedAt: enqueuedAt
        });
        if (!liveSubmittedInputIds.has(queued.queueId)) {
          baselineRecords.push({
            kind: 'input.submitted',
            createdAt: enqueuedAt,
            data: {
              inputId: queued.queueId,
              kind: 'message',
              text: queued.text,
              queueOrder
            }
          });
        }
      }
      baselineInputs.push(...queuedInputs);

      const liveInputList = [...liveInputs.values()].sort(
        (left, right) =>
          left.queueOrder - right.queueOrder || left.createdAt.localeCompare(right.createdAt)
      );
      const finalInputs = new Map<string, UiInputRecord>();
      let nextOrder = 0;
      for (const entry of [...baselineInputs, ...liveInputList]) {
        nextOrder += 1;
        const normalized: UiInputRecord = { ...entry, queueOrder: nextOrder };
        finalInputs.set(normalized.inputId, normalized);
      }

      const mergedRecords: UiChatRecord[] = [];
      let sequence = 0;
      for (const record of baselineRecords) {
        sequence += 1;
        mergedRecords.push({
          sequence,
          ...(record.executionId ? { executionId: record.executionId } : {}),
          kind: record.kind,
          createdAt: record.createdAt,
          data: { ...record.data }
        });
      }
      for (const record of liveRecords) {
        sequence += 1;
        mergedRecords.push({
          ...cloneRecord(record),
          sequence
        });
      }
      if (mergedRecords.length > 5000) {
        mergedRecords.splice(0, mergedRecords.length - 5000);
      }

      state.inputs = finalInputs;
      state.records = mergedRecords;
      state.nextOrder = nextOrder;
      state.nextSequence = (mergedRecords.at(-1)?.sequence ?? 0) + 1;
      state.hydrated = true;
      state.hydrating = null;
    })();
    state.hydrating = run;
    try {
      await run;
    } catch (error) {
      state.hydrating = null;
      throw error;
    }
  };

  const pushLiveRecord = (
    chatId: string,
    kind: UiChatRecordKind,
    data: Record<string, unknown>,
    options: {
      readonly executionId?: string;
      readonly createdAt?: string;
    } = {}
  ): UiChatRecord => {
    const state = getState(chatId);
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
    for (const listener of [...(listeners.get(chatId) ?? [])]) {
      try {
        listener({ ...record, data: { ...record.data } });
      } catch {
        // Subscriber failures must never affect the live overlay.
      }
    }
    return { ...record, data: { ...record.data } };
  };

  return {
    filePath(chatId: string): string {
      return path.join(workspace.dataDir, 'sessions', chatId, 'ledger.jsonl');
    },

    hasPersisted(chatId: string): boolean {
      const state = states.get(chatId);
      if (state?.hydrated) return true;
      try {
        return fs.existsSync(path.join(workspace.dataDir, 'sessions', chatId, 'state.json'));
      } catch {
        return false;
      }
    },

    isBackfilled(chatId: string): boolean {
      return getState(chatId).hydrated === true;
    },

    markInitialized(chatId: string): void {
      getState(chatId).hydrated = true;
    },

    ensureHydrated,

    markLedgerTurnProjected(chatId: string, turnId: string): void {
      const trimmed = typeof turnId === 'string' ? turnId.trim() : '';
      if (trimmed.length === 0) return;
      getState(chatId).projectedTurnIds.add(trimmed);
    },

    patchRecordData(
      chatId: string,
      sequence: number,
      patch: Record<string, unknown>
    ): UiChatRecord | null {
      const state = getState(chatId);
      const index = state.records.findIndex((record) => record.sequence === sequence);
      if (index === -1) return null;
      const record = state.records[index]!;
      const updated: UiChatRecord = {
        ...record,
        data: { ...record.data, ...patch }
      };
      state.records[index] = updated;
      return cloneRecord(updated);
    },

    ingestLedgerEntry(
      chatId: string,
      entry: LedgerTurnCompletedEntry,
      meta?: ChatMetadata | null
    ): void {
      if (entry.kind !== 'turn_completed') return;
      const state = getState(chatId);
      const inputId = entry.turnId || `turn_${entry.turnNumber}`;
      if (state.projectedTurnIds.has(inputId) || state.inputs.has(inputId)) return;
      const fallbackTime = meta?.createdAt ?? new Date().toISOString();
      const queueOrder = ++state.nextOrder;
      const projectedInput = buildProjectedTurnInput(entry, queueOrder, fallbackTime);
      state.inputs.set(projectedInput.inputId, projectedInput);
      state.projectedTurnIds.add(inputId);
      for (const pending of buildProjectedTurnRecords(entry, queueOrder, fallbackTime)) {
        pushLiveRecord(chatId, pending.kind, pending.data, {
          ...(pending.executionId ? { executionId: pending.executionId } : {}),
          createdAt: pending.createdAt
        });
      }
    },

    listInputs(chatId: string, afterOrder = 0, limit = 200): readonly UiInputRecord[] {
      const state = getState(chatId);
      return [...state.inputs.values()]
        .filter((entry) => entry.queueOrder > afterOrder)
        .sort(
          (a, b) => a.queueOrder - b.queueOrder || a.createdAt.localeCompare(b.createdAt)
        )
        .slice(0, Math.max(1, Math.min(1000, Math.floor(limit))))
        .map(cloneInput);
    },

    getInput(chatId: string, inputId: string): UiInputRecord | null {
      const input = getState(chatId).inputs.get(inputId);
      return input ? cloneInput(input) : null;
    },

    createInput(chatId, input): UiInputRecord {
      const state = getState(chatId);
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
        ...(input.responsibleRole ? { responsibleRole: { ...input.responsibleRole } } : {}),
        createdAt: now,
        updatedAt: now
      };
      state.inputs.set(record.inputId, record);
      return cloneInput(record);
    },

    updateInput(chatId, inputId, patch, options = {}): UiInputRecord | null {
      const state = getState(chatId);
      const existing = state.inputs.get(inputId);
      if (!existing) return null;
      const next: UiInputRecord = {
        ...existing,
        ...(patch.text !== undefined ? { text: patch.text } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.executionId !== undefined ? { executionId: patch.executionId } : {}),
        revision: existing.revision + (options.incrementRevision === false ? 0 : 1),
        updatedAt: options.updatedAt ?? new Date().toISOString()
      };
      const cleaned = { ...next } as Record<string, unknown>;
      if (Object.hasOwn(patch, 'reasonCode')) {
        if (patch.reasonCode !== undefined) cleaned.reasonCode = patch.reasonCode;
        else delete cleaned.reasonCode;
      }
      if (Object.hasOwn(patch, 'errorMessage')) {
        if (patch.errorMessage !== undefined) cleaned.errorMessage = patch.errorMessage;
        else delete cleaned.errorMessage;
      }
      if (Object.hasOwn(patch, 'responsibleRole')) {
        if (patch.responsibleRole !== undefined) {
          cleaned.responsibleRole = { ...patch.responsibleRole };
        } else {
          delete cleaned.responsibleRole;
        }
      }
      const finalRecord = cleaned as unknown as UiInputRecord;
      state.inputs.set(inputId, finalRecord);
      return cloneInput(finalRecord);
    },

    listRecords(chatId, afterSequence = 0, limit = 200): {
      readonly records: readonly UiChatRecord[];
      readonly nextSequence: number;
      readonly hasMore: boolean;
    } {
      const state = getState(chatId);
      const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
      const matching = state.records.filter((record) => record.sequence > afterSequence);
      const page = matching.slice(0, safeLimit).map(cloneRecord);
      return {
        records: page,
        nextSequence: page.length > 0 ? page[page.length - 1]!.sequence : afterSequence,
        hasMore: matching.length > safeLimit
      };
    },

    appendRecord(chatId, kind, data, options = {}): UiChatRecord {
      return pushLiveRecord(chatId, kind, data, options);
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
    }
  };
}

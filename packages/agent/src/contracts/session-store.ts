import type {
  MaybePromise,
  RuntimeId,
  RuntimePermissionMode,
  RuntimeUsageSummary
} from './runtime.js';

export interface AgentAttachment {
  readonly path: string;
  readonly mediaType?: string;
  readonly kind?: 'image' | 'text' | 'file';
  readonly lines?: string;
}

export interface LedgerToolSummary {
  readonly callId: string;
  readonly toolName: string;
  readonly status: 'started' | 'completed' | 'failed';
  readonly preview: string;
  readonly blobId?: string;
  readonly input?: unknown;
  readonly fileChanges?: readonly LedgerFileChange[];
}

export interface LedgerFileChange {
  readonly path: string;
  readonly kind: 'add' | 'modify' | 'delete';
}

export interface LedgerTurnCompletedEntry {
  readonly kind: 'turn_completed';
  readonly seq: number;
  readonly turnNumber: number;
  readonly turnId: string;
  readonly runtimeId: RuntimeId;
  readonly providerId?: string | null;
  readonly model: string | null;
  readonly userText: string;
  readonly attachments?: readonly AgentAttachment[];
  readonly assistantText: string;
  readonly reasoningText?: string;
  readonly toolSummaries: readonly LedgerToolSummary[];
  readonly fileChanges?: readonly LedgerFileChange[];
  readonly usage?: RuntimeUsageSummary;
  readonly outcome?: 'completed' | 'aborted' | 'failed';
  readonly errorMessage?: string;
  readonly timestamp: string;
}

export interface LedgerCompactionCheckpointEntry {
  readonly kind: 'compaction_checkpoint';
  readonly seq: number;
  readonly coveredThroughTurn: number;
  readonly runtimeId: RuntimeId;
  readonly visibility: 'plaintext' | 'encrypted_or_opaque';
  readonly summaryText: string | null;
  readonly preTokens?: number;
  readonly postTokens?: number;
  readonly timestamp: string;
}

export interface LedgerRuntimeSwitchedEntry {
  readonly kind: 'runtime_switched';
  readonly seq: number;
  readonly fromRuntimeId: RuntimeId;
  readonly toRuntimeId: RuntimeId;
  readonly atTurnNumber: number;
  readonly reason?: string;
  readonly timestamp: string;
}

export type LedgerEntry =
  | LedgerTurnCompletedEntry
  | LedgerCompactionCheckpointEntry
  | LedgerRuntimeSwitchedEntry;

export interface LedgerFilter {
  readonly fromTurn?: number;
  readonly toTurn?: number;
  readonly limit?: number;
  readonly kinds?: readonly LedgerEntry['kind'][];
}

export interface LedgerSearchHit {
  readonly entry: LedgerEntry;
  readonly snippet: string;
  readonly turnNumber?: number;
}

export interface NativeCursor {
  readonly runtimeId: RuntimeId;
  readonly nativeSessionId: string;
  readonly cwd: string;
  readonly syncedThroughTurn: number;
  readonly lastActiveAt: string;
}

export interface QueuedAgentInput {
  readonly queueId: string;
  readonly text: string;
  readonly attachments?: readonly AgentAttachment[];
  readonly images?: readonly {
    readonly path: string;
    readonly mediaType?: string;
  }[];
  readonly enqueuedAt: string;
}

export interface SessionState {
  readonly sessionId: string;
  readonly runtimeId: RuntimeId;
  readonly cwd: string;
  readonly profileId?: string;
  readonly providerId?: string | null;
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly title?: string;
  readonly archived?: boolean;
  readonly pinnedAt?: string | null;
  readonly permissionMode?: RuntimePermissionMode | null;
  readonly queuePaused?: boolean;
  readonly revision?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly turnCount: number;
  readonly nativeCursors: Readonly<Record<string, NativeCursor>>;
  readonly queuedInputs: readonly QueuedAgentInput[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SessionStorePort {
  saveSessionState(sessionId: string, state: SessionState): MaybePromise<void>;
  loadSessionState(sessionId: string): MaybePromise<SessionState | null>;
  listSessions(): MaybePromise<readonly SessionState[]>;
  deleteSession(sessionId: string): MaybePromise<void>;
  appendLedgerEntry(sessionId: string, entry: LedgerEntry): MaybePromise<void>;
  readLedgerEntries(
    sessionId: string,
    filter?: LedgerFilter
  ): MaybePromise<readonly LedgerEntry[]>;
  searchLedger(sessionId: string, query: string): MaybePromise<readonly LedgerSearchHit[]>;
  writeBlob(sessionId: string, blobId: string, content: string): MaybePromise<void>;
  readBlob(sessionId: string, blobId: string): MaybePromise<string | null>;
}

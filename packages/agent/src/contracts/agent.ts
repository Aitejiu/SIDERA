import type {
  AgentProfileRegistry,
  McpRegistry,
  SkillRegistry
} from './assets.js';
import type { AgentPlugin } from './plugin.js';
import type {
  RuntimeCompactionCheckpoint,
  RuntimeId,
  RuntimePort,
  RuntimePromptImage,
  RuntimeSessionControlOutcome,
  RuntimeSessionEvent,
  RuntimeTokenTotals,
  RuntimeUsageSummary
} from './runtime.js';
import type { SecretStorePort } from './secret-store.js';
import type {
  AgentAttachment,
  LedgerCompactionCheckpointEntry,
  LedgerEntry,
  LedgerFileChange,
  LedgerFilter,
  LedgerSearchHit,
  LedgerToolSummary,
  LedgerTurnCompletedEntry,
  QueuedAgentInput,
  SessionState,
  SessionStorePort
} from './session-store.js';

export type RuntimeSessionEventPayload = RuntimeSessionEvent extends infer E
  ? E extends { readonly seq: number }
    ? Omit<E, 'seq'>
    : never
  : never;

export interface HandoffAppliedDetails {
  readonly mode: 'native_inject' | 'prompt_envelope' | 'delta_resume';
  readonly fromRuntimeId?: RuntimeId;
  readonly toRuntimeId: RuntimeId;
  readonly selectedTurnCount: number;
  readonly omittedTurnCount: number;
  readonly syncedThroughTurn?: number;
}

export type AgentSessionEvent =
  | (RuntimeSessionEventPayload & { readonly seq: number })
  | ({
      readonly seq: number;
      readonly kind: 'handoff_applied';
    } & HandoffAppliedDetails)
  | {
      readonly seq: number;
      readonly kind: 'queue_updated';
      readonly queuedInputs: readonly QueuedAgentInput[];
    }
  | {
      readonly seq: number;
      readonly kind: 'runtime_switched';
      readonly fromRuntimeId: RuntimeId;
      readonly toRuntimeId: RuntimeId;
      readonly atTurnNumber: number;
    }
  | {
      readonly seq: number;
      readonly kind: 'ledger_appended';
      readonly entry: LedgerEntry;
    }
  | { readonly seq: number; readonly kind: 'session_disposed' };

export type AgentSendInput =
  | string
  | {
      readonly text: string;
      readonly attachments?: readonly AgentAttachment[];
    };

export interface AgentSendOptions {
  readonly inputId?: string;
  readonly images?: readonly RuntimePromptImage[];
  readonly attachments?: readonly AgentAttachment[];
}

export interface TurnExecutionResult {
  readonly turnNumber: number;
  readonly turnId: string;
  readonly runtimeId: RuntimeId;
  readonly model: string | null;
  readonly userText: string;
  readonly assistantText: string;
  readonly toolSummaries: readonly LedgerToolSummary[];
  readonly fileChanges?: readonly LedgerFileChange[];
  readonly usage?: RuntimeUsageSummary;
  readonly contextUsage?: { readonly tokens: number; readonly contextWindow: number } | null;
  readonly outcome: 'completed' | 'aborted' | 'failed';
  readonly errorMessage?: string;
  readonly failureClass?: string;
  readonly forkAnchor?: string;
  readonly ledgerEntry: LedgerTurnCompletedEntry;
}

export interface AgentCompactionResult {
  readonly accepted: boolean;
  readonly reason?: string;
  readonly checkpoint?: RuntimeCompactionCheckpoint;
  readonly ledgerEntry?: LedgerCompactionCheckpointEntry;
}

export interface AgentSideQuestionOptions {
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface AgentSideQuestionResult {
  readonly ok: boolean;
  readonly question: string;
  readonly answer: string | null;
  readonly errorMessage?: string;
  readonly usage?: RuntimeTokenTotals;
  readonly mechanism: 'native_fork' | 'ephemeral_readonly';
  readonly runtimeId: RuntimeId;
  readonly answeredAt: string;
}

export interface AgentOpenSessionOptions {
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly runtimeId?: RuntimeId;
  readonly profileId?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly name?: string;
}

export interface AgentSession {
  readonly id: string;
  readonly runtimeId: RuntimeId;
  readonly profileId?: string;
  readonly state: SessionState;
  send(input: AgentSendInput, options?: AgentSendOptions): Promise<TurnExecutionResult>;
  enqueue(input: AgentSendInput, options?: AgentSendOptions): Promise<QueuedAgentInput>;
  withdraw(queueId: string): Promise<{ readonly withdrawn: boolean }>;
  steer(text: string, options?: AgentSendOptions): Promise<RuntimeSessionControlOutcome>;
  interrupt(): Promise<RuntimeSessionControlOutcome>;
  switchRuntime(
    newRuntimeId: RuntimeId,
    options?: { readonly model?: string; readonly effort?: string }
  ): Promise<void>;
  setProfile(profileId: string): Promise<void>;
  compact(options?: {
    readonly customPrompt?: string;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }): Promise<AgentCompactionResult>;
  askSideQuestion(
    question: string,
    options?: AgentSideQuestionOptions
  ): Promise<AgentSideQuestionResult>;
  readLedger(filter?: LedgerFilter): Promise<readonly LedgerEntry[]>;
  searchLedger(query: string): Promise<readonly LedgerSearchHit[]>;
  readBlob(blobId: string): Promise<string | null>;
  events(
    observer: (event: AgentSessionEvent) => void,
    options?: { readonly afterSeq?: number }
  ): () => void;
  dispose(): Promise<void>;
}

export interface AgentWorkspaceOptions {
  readonly dataDir: string;
  readonly runtime?: RuntimePort;
  readonly sessionStore?: SessionStorePort;
  readonly secretStore?: SecretStorePort;
  readonly plugins?: readonly AgentPlugin[];
  /** Built-in cross-CLI handoff orchestration is enabled by default; set false to disable. */
  readonly handoff?: boolean;
}

export interface AgentWorkspace {
  readonly dataDir: string;
  readonly runtime: RuntimePort;
  readonly sessionStore: SessionStorePort;
  readonly secretStore: SecretStorePort;
  readonly skills: SkillRegistry;
  readonly mcps: McpRegistry;
  readonly profiles: AgentProfileRegistry;
  createSession(options: AgentOpenSessionOptions): Promise<AgentSession>;
  openSession(options: AgentOpenSessionOptions): Promise<AgentSession>;
  listSessions(): Promise<readonly SessionState[]>;
  deleteSession(sessionId: string): Promise<void>;
  dispose(): Promise<void>;
}

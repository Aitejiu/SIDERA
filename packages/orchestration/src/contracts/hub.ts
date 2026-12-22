import type { ActorMcpServerConfig, ActorPort, ActorTurnResult } from './actor-port.js';
import type {
  GateAndWakeManager,
  MessagingBus,
  SeatManager,
  TaskBoard,
  WorkspaceManager
} from './primitives.js';
import type { OrchestrationStorePort } from './store-port.js';
import type {
  ChannelMessage,
  DecisionGate,
  DispatchLease,
  MailMessage,
  OrchestrationEvent,
  OrchestrationRunState,
  PermissionPolicy,
  SeatDefinition,
  TaskRecord,
  WakeItem
} from './types.js';

export interface DeferredMessageMetadata {
  readonly messageId: string;
  readonly fromSeatId: string;
  readonly act: string;
  readonly subject: string;
  readonly charLength: number;
}

export interface WakePromptResult {
  readonly prompt: string;
  readonly autoFiledMessageIds: readonly string[];
  readonly deferredMessageIds: readonly string[];
  readonly deferredMessages: readonly DeferredMessageMetadata[];
  readonly wakeCutoffTimestamp: number;
  readonly channelCursorUpdates: Readonly<Record<string, number>>;
}

export interface SeatWakePromptContext {
  readonly runId: string;
  readonly objective: string;
  readonly seat: SeatDefinition;
  readonly wakeBatch: readonly WakeItem[];
  readonly inboxMessages: readonly MailMessage[];
  readonly unreadChannelPosts: readonly ChannelMessage[];
  readonly activeDispatch?: DispatchLease;
  readonly latestDispatch?: DispatchLease;
  readonly activeTask?: TaskRecord;
  readonly resolvedGates: readonly DecisionGate[];
  readonly cwd: string;
  readonly defaultPrompt: WakePromptResult;
}

export type SeatWakePromptFormatter = (
  context: SeatWakePromptContext
) => string | WakePromptResult | null | undefined;

export interface CreateRunInput {
  readonly runId?: string;
  readonly objective: string;
  readonly defaultCwd?: string;
  readonly autoStart?: boolean;
  readonly defaultWakeQuietWindowMs?: number;
  readonly formatSeatWakePrompt?: SeatWakePromptFormatter;
}

export interface OpenRunOptions {
  readonly defaultCwd?: string;
  readonly autoStart?: boolean;
  readonly recover?: boolean;
  readonly defaultWakeQuietWindowMs?: number;
  readonly formatSeatWakePrompt?: SeatWakePromptFormatter;
}

export interface WakeSeatOptions {
  readonly prompt?: string;
  readonly cwd?: string;
  readonly parentPermissions?: PermissionPolicy;
}

export interface AssignAndWakeTaskInput {
  readonly taskId: string;
  readonly seatId: string;
  readonly retryOf?: string;
  readonly baseDir?: string;
  readonly isolation?: 'shared' | 'worktree';
  readonly branchName?: string;
  readonly baseBranch?: string;
  readonly reuseExistingBranch?: boolean;
  readonly worktreeSlug?: string;
  readonly parentPermissions?: PermissionPolicy;
}

export interface WaitForIdleOptions {
  readonly timeoutMs?: number;
}

export interface RecoverAfterRestartResult {
  readonly fencedDispatchIds: readonly string[];
  readonly releasedWorkspaceLeaseIds: readonly string[];
  readonly reenqueuedSeatIds: readonly string[];
}

export interface OrchestrationRun {
  readonly id: string;
  readonly runId: string;
  readonly state: OrchestrationRunState;
  readonly seats: SeatManager;
  readonly bus: MessagingBus;
  readonly tasks: TaskBoard;
  readonly worktrees: WorkspaceManager;
  readonly gates: GateAndWakeManager;
  getState(): Promise<OrchestrationRunState>;
  events(
    observer: (event: OrchestrationEvent) => void,
    options?: { readonly afterSeq?: number }
  ): () => void;
  start(options?: { readonly defaultCwd?: string }): Promise<void>;
  stop(): Promise<void>;
  isRunning(): boolean;
  getMcpServerUrl(): string | null;
  getSeatMcpConfig(seatId: string): ActorMcpServerConfig | null;
  wakeSeat(seatId: string, options?: WakeSeatOptions): Promise<ActorTurnResult | null>;
  flushSeatWake(
    seatId: string,
    options?: WakeSeatOptions & { readonly releaseHold?: boolean }
  ): Promise<ActorTurnResult | null>;
  assignAndWakeTask(input: AssignAndWakeTaskInput): Promise<DispatchLease>;
  waitForIdle(options?: WaitForIdleOptions): Promise<void>;
  recoverAfterRestart(): Promise<RecoverAfterRestartResult>;
  dispose(): Promise<void>;
}

export interface OrchestrationHubOptions {
  readonly dataDir: string;
  readonly actorHost?: ActorPort;
  readonly store?: OrchestrationStorePort;
  readonly worktreesRoot?: string;
  readonly defaultWakeQuietWindowMs?: number;
  readonly formatSeatWakePrompt?: SeatWakePromptFormatter;
}

export interface OrchestrationHub {
  readonly dataDir: string;
  readonly actorHost: ActorPort;
  readonly store: OrchestrationStorePort;
  createRun(input: CreateRunInput): Promise<OrchestrationRun>;
  openRun(runId: string, options?: OpenRunOptions): Promise<OrchestrationRun>;
  listRuns(): Promise<readonly OrchestrationRunState[]>;
  deleteRun(runId: string): Promise<void>;
  dispose(): Promise<void>;
}

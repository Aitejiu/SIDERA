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
  DispatchLease,
  OrchestrationEvent,
  OrchestrationRunState,
  PermissionPolicy
} from './types.js';

export interface CreateRunInput {
  readonly runId?: string;
  readonly objective: string;
  readonly defaultCwd?: string;
  readonly autoStart?: boolean;
}

export interface OpenRunOptions {
  readonly defaultCwd?: string;
  readonly autoStart?: boolean;
  readonly recover?: boolean;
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

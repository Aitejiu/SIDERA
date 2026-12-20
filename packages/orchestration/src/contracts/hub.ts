import type { ActorPort } from './actor-port.js';
import type {
  GateAndWakeManager,
  MessagingBus,
  SeatManager,
  TaskBoard,
  WorkspaceManager
} from './primitives.js';
import type { OrchestrationStorePort } from './store-port.js';
import type { OrchestrationEvent, OrchestrationRunState } from './types.js';

export interface CreateRunInput {
  readonly runId?: string;
  readonly objective: string;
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
  openRun(runId: string): Promise<OrchestrationRun>;
  listRuns(): Promise<readonly OrchestrationRunState[]>;
  deleteRun(runId: string): Promise<void>;
  dispose(): Promise<void>;
}

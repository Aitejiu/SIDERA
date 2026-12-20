export * from './contracts/index.js';

export {
  createFakeActorHost,
  type FakeActorHost,
  type FakeActorHostOptions
} from './adapters/fake-actor.js';
export {
  createFsOrchestrationStore,
  type FsOrchestrationStore,
  type FsOrchestrationStoreOptions
} from './adapters/fs-orchestration-store.js';
export {
  createL2ActorHost,
  type L2ActorHost,
  type L2ActorHostOptions
} from './adapters/l2-actor.js';

export {
  buildCleanGitEnv,
  createGateAndWakeManager,
  createMessagingBus,
  createSeatManager,
  createTaskBoard,
  createWorkspaceManager,
  narrowPermissions,
  SAFE_GIT_CONFIG_ARGS,
  type BusPersistence,
  type BusSnapshot,
  type GateAndWakeManagerOptions,
  type GateAndWakePersistence,
  type GateAndWakeSnapshot,
  type MessagingBusOptions,
  type SeatManagerOptions,
  type TaskBoardOptions,
  type TaskBoardPersistence,
  type TaskBoardSnapshot,
  type WorkspaceManagerOptions,
  type WorkspaceManagerPersistence
} from './primitives/index.js';

export { createOrchestrationHub } from './core/hub.js';
export {
  WAKE_BODY_MAX,
  WAKE_TOTAL_MAX,
  buildSeatSystemBriefing,
  buildWakePrompt,
  sanitizeAgentText,
  type BuildSeatSystemBriefingInput,
  type BuildWakePromptInput,
  type DeferredMessageMetadata,
  type WakePromptResult
} from './core/wake-prompt.js';
export {
  createCoordinationMcpServer,
  startCoordinationMcpServer,
  type CoordinationMcpContext,
  type CoordinationMcpServer,
  type CoordinationMcpServerOptions
} from './core/coordination-mcp-server.js';

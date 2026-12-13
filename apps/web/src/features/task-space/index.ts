export {
  TaskSpaceApiError,
  createOperationId,
  dispatchTaskSpaceNavigate,
  findSummaryForProject,
  normalizeProjectPath,
  notifyTaskSpaceUpdated,
  resetTaskSpaceClientCacheForTests,
  subscribeTaskSpaceNavigate,
  subscribeTaskSpaceUpdated,
  taskSpaceApi,
  useProjectTaskBoard,
  useProjectTaskSummaries
} from './api.js';
export { ProjectTaskSpaceNavSlot } from './ProjectTaskSpaceNavSlot.js';
export type { ProjectTaskSpaceNavSlotProps } from './ProjectTaskSpaceNavSlot.js';
export { ProjectTaskSpacePage } from './ProjectTaskSpacePage.js';
export type { ProjectTaskSpacePageProps } from './ProjectTaskSpacePage.js';
export { TaskDetailDrawer, TaskShareCard } from './TaskDetailDrawer.js';
export type { TaskDetailDrawerProps, TaskShareCardProps } from './TaskDetailDrawer.js';
export { ShareConversationModal, ShareConversationTrigger } from './ShareConversationModal.js';
export type {
  ShareConversationModalProps,
  ShareConversationTriggerProps
} from './ShareConversationModal.js';
export {
  ConversationShareMessageBlock,
  ShareBlockReaderDrawer,
  StagedShareDraftSlot
} from './ConversationShareCard.js';
export type {
  ConversationShareMessageBlockProps,
  ShareBlockReaderDrawerProps,
  StagedShareDraftSlotProps
} from './ConversationShareCard.js';
export {
  buildFallbackEnvelopeFromShare,
  clearStagedShareDraft,
  composeStagedShareOutgoingText,
  extractSharePreviewLines,
  getStagedShareDraft,
  parseConversationShareMessage,
  resetStagedShareDraftsForTests,
  setStagedShareDraft,
  subscribeStagedShareDrafts,
  useStagedShareDraft
} from './shareEnvelope.js';
export type {
  ParsedConversationShareBlock,
  StagedShareDraft
} from './shareEnvelope.js';
export * from './types.js';

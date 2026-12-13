export {
  WorkspaceTerminalApiError,
  workspaceTerminalApi,
  type CreateWorkspaceTerminalRequest,
  type WorkspaceTerminalCloseReceipt,
  type WorkspaceTerminalInputRequest,
  type WorkspaceTerminalResizeRequest,
  type WorkspaceTerminalSessionSummary,
  type WorkspaceTerminalStatus,
  type WorkspaceTerminalStreamEvent,
  type WorkspaceTerminalStreamHandlers,
  type WorkspaceTerminalSubscription
} from './api.js';
export {
  OPEN_IN_TERMINAL_CHOICE_STORAGE_KEY,
  WORKSPACE_TERMINAL_DEFAULT_HEIGHT,
  WORKSPACE_TERMINAL_HEIGHT_STORAGE_KEY,
  WORKSPACE_TERMINAL_MAX_HEIGHT,
  WORKSPACE_TERMINAL_MAX_TABS,
  WORKSPACE_TERMINAL_MIN_HEIGHT,
  clampTerminalDrawerHeight,
  closeWorkspaceTerminalTab,
  collapseWorkspaceTerminalDrawer,
  createWorkspaceTerminal,
  getChatTerminalState,
  loadExternalTerminalApps,
  openWorkspaceTerminalDrawer,
  refreshChatTerminals,
  resetWorkspaceTerminalStoreForTests,
  selectWorkspaceTerminalTab,
  setPreferredExternalTerminalId,
  setWorkspaceTerminalDrawerHeight,
  toggleWorkspaceTerminalDrawer,
  useChatTerminalState,
  useExternalTerminalApps,
  usePreferredExternalTerminalId,
  useWorkspaceTerminalHeight,
  type ChatTerminalDrawerState
} from './store.js';
export {
  WorkspaceTerminalDrawerSlot,
  WorkspaceTerminalTrigger,
  type WorkspaceTerminalDrawerSlotProps,
  type WorkspaceTerminalTriggerProps
} from './WorkspaceTerminalDrawer.js';

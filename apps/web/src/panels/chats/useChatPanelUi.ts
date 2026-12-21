import * as React from 'react';
import type { AgentAttachment, ShellRecordDto, UploadedFileDto } from '../../shared/types';
import { usePersistedPaneSize } from '../../shared/pane-resizer';
import type { SideQuestionRecord } from './SideQuestionCard';
import { TERMINAL_DRAWER_HEIGHT_KEY } from './WorkspaceTerminalDrawer';
import type { WorkspaceFileFocusRequest } from './WorkspaceDrawer';

export function useChatPanelUi() {
  const [chatQuery, setChatQuery] = React.useState('');
  const [text, setText] = React.useState('');
  const [attachments, setAttachments] = React.useState<AgentAttachment[]>([]);
  const [uploadedFiles, setUploadedFiles] = React.useState<UploadedFileDto[]>([]);
  const [sendBusy, setSendBusy] = React.useState(false);
  const [askBusy, setAskBusy] = React.useState(false);
  const [queueBusy, setQueueBusy] = React.useState(false);
  const [compactBusy, setCompactBusy] = React.useState(false);

  const [draftMode, setDraftMode] = React.useState(false);
  const [draftText, setDraftText] = React.useState('');
  const [draftProfileId, setDraftProfileId] = React.useState('assistant');
  const [draftRuntimeId, setDraftRuntimeId] = React.useState('claude');
  const [draftModel, setDraftModel] = React.useState('');
  const [draftUnbound, setDraftUnbound] = React.useState(true);
  const [draftCwd, setDraftCwd] = React.useState('');
  const [draftPermissionMode, setDraftPermissionMode] = React.useState<
    'inherit' | 'full-access' | 'read-only'
  >('inherit');
  const [draftTargetMachineId, setDraftTargetMachineId] = React.useState<string | null>(null);
  const [draftSending, setDraftSending] = React.useState(false);

  const [switchOpen, setSwitchOpen] = React.useState(false);
  const [switchRuntimeId, setSwitchRuntimeId] = React.useState('claude');
  const [switchModel, setSwitchModel] = React.useState('');
  const [switchBusy, setSwitchBusy] = React.useState(false);

  const [drawerOpen, setDrawerOpen] = React.useState(false);
  const [drawerWidth, setDrawerWidth] = usePersistedPaneSize(
    'sidera.workspace-drawer-width',
    420,
    280,
    760
  );
  const [focusRequest, setFocusRequest] = React.useState<WorkspaceFileFocusRequest | null>(null);
  const focusNonceRef = React.useRef(0);

  const [terminalOpen, setTerminalOpen] = React.useState(false);
  const [terminalHeight, setTerminalHeight] = usePersistedPaneSize(
    TERMINAL_DRAWER_HEIGHT_KEY,
    260,
    180,
    560
  );
  const [terminalHasActive, setTerminalHasActive] = React.useState(false);

  const [sideQuestions, setSideQuestions] = React.useState<readonly SideQuestionRecord[]>([]);
  const [shellRecords, setShellRecords] = React.useState<readonly ShellRecordDto[]>([]);
  const [findOpen, setFindOpen] = React.useState(false);
  const [traceOpen, setTraceOpen] = React.useState(false);
  const [traceFocusTurn, setTraceFocusTurn] = React.useState<number | null>(null);
  const [shareModalOpen, setShareModalOpen] = React.useState(false);
  const [shareDrawerOpen, setShareDrawerOpen] = React.useState(false);
  const [revokedShareIds, setRevokedShareIds] = React.useState<readonly string[]>([]);
  const [blobOpen, setBlobOpen] = React.useState(false);
  const [blobLoading, setBlobLoading] = React.useState(false);
  const [blobTitle, setBlobTitle] = React.useState('');
  const [blobContent, setBlobContent] = React.useState('');
  const [blobError, setBlobError] = React.useState<string | null>(null);

  const resetTransientForChat = (): void => {
    setAttachments([]);
    setUploadedFiles([]);
    setSideQuestions([]);
    setShellRecords([]);
    setDrawerOpen(false);
    setShareDrawerOpen(false);
    setFocusRequest(null);
    setFindOpen(false);
    setTraceOpen(false);
    setShareModalOpen(false);
    setBlobOpen(false);
    setBlobError(null);
  };

  return {
    chatQuery,
    setChatQuery,
    text,
    setText,
    attachments,
    setAttachments,
    uploadedFiles,
    setUploadedFiles,
    sendBusy,
    setSendBusy,
    askBusy,
    setAskBusy,
    queueBusy,
    setQueueBusy,
    compactBusy,
    setCompactBusy,
    draftMode,
    setDraftMode,
    draftText,
    setDraftText,
    draftProfileId,
    setDraftProfileId,
    draftRuntimeId,
    setDraftRuntimeId,
    draftModel,
    setDraftModel,
    draftUnbound,
    setDraftUnbound,
    draftCwd,
    setDraftCwd,
    draftPermissionMode,
    setDraftPermissionMode,
    draftTargetMachineId,
    setDraftTargetMachineId,
    draftSending,
    setDraftSending,
    switchOpen,
    setSwitchOpen,
    switchRuntimeId,
    setSwitchRuntimeId,
    switchModel,
    setSwitchModel,
    switchBusy,
    setSwitchBusy,
    drawerOpen,
    setDrawerOpen,
    drawerWidth,
    setDrawerWidth,
    focusRequest,
    setFocusRequest,
    focusNonceRef,
    terminalOpen,
    setTerminalOpen,
    terminalHeight,
    setTerminalHeight,
    terminalHasActive,
    setTerminalHasActive,
    sideQuestions,
    setSideQuestions,
    shellRecords,
    setShellRecords,
    findOpen,
    setFindOpen,
    traceOpen,
    setTraceOpen,
    traceFocusTurn,
    setTraceFocusTurn,
    shareModalOpen,
    setShareModalOpen,
    shareDrawerOpen,
    setShareDrawerOpen,
    revokedShareIds,
    setRevokedShareIds,
    blobOpen,
    setBlobOpen,
    blobLoading,
    setBlobLoading,
    blobTitle,
    setBlobTitle,
    blobContent,
    setBlobContent,
    blobError,
    setBlobError,
    resetTransientForChat
  };
}

export type ChatUiState = ReturnType<typeof useChatPanelUi>;

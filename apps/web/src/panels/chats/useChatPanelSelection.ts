import * as React from 'react';
import { apiFetch, apiRequest, errorMessage, openSse } from '../../shared/api';
import type {
  AgentProfile,
  ChatDetailResponse,
  ChatListResponse,
  ChatSummary,
  ChatSseEvent,
  LedgerTurnCompleted,
  RolesResponse,
  RuntimesListResponse,
  RuntimeOverviewEntry,
  WorkspaceFileIndexResponse,
  WorkspaceGitDiff,
  WorkspaceGitStatus
} from '../../shared/types';
import { notice } from '../../shared/ui';

export function useChatSelection() {
  const [chats, setChats] = React.useState<ChatSummary[]>([]);
  const [loadingChats, setLoadingChats] = React.useState(true);
  const [profiles, setProfiles] = React.useState<AgentProfile[]>([]);
  const [runtimes, setRuntimes] = React.useState<RuntimeOverviewEntry[]>([]);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = React.useState(false);
  const [detail, setDetail] = React.useState<ChatDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [streamAfterSeq, setStreamAfterSeq] = React.useState<number | null>(null);
  const [streamReadyChatId, setStreamReadyChatId] = React.useState<string | null>(null);
  const [titleDraft, setTitleDraft] = React.useState('');
  const [liveText, setLiveText] = React.useState('');
  const [streaming, setStreaming] = React.useState(false);
  const [handoffPill, setHandoffPill] = React.useState<string | null>(null);
  const [workspaceFiles, setWorkspaceFiles] = React.useState<readonly string[]>([]);
  const [gitStats, setGitStats] = React.useState<{
    readonly changedFileCount: number;
    readonly additions: number;
    readonly deletions: number;
  }>({ changedFileCount: 0, additions: 0, deletions: 0 });
  const selectedIdRef = React.useRef<string | null>(null);
  const detailRefreshTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const listRefreshTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  const selectedSummary = selectedId
    ? chats.find((chat) => chat.id === selectedId) ?? null
    : null;
  const rawCwd = detail?.chat.cwd ?? detail?.state.cwd ?? selectedSummary?.cwd ?? '';
  const isUnbound = detail?.chat.unbound === true || selectedSummary?.unbound === true;
  const cwd = isUnbound ? '' : rawCwd;
  const selectedProfileId = detail?.state.profileId ?? selectedSummary?.profileId ?? 'assistant';
  const selectedRuntimeId = detail?.state.runtimeId ?? selectedSummary?.runtimeId ?? 'claude';
  const selectedModel = detail?.state.model ?? selectedSummary?.model ?? null;
  const selectedEffort = detail?.state.effort ?? selectedSummary?.effort ?? null;
  const selectedChat = detail?.chat ?? selectedSummary;
  const detailRunning = detail?.running ?? selectedSummary?.running ?? false;
  const parentChat = React.useMemo(() => {
    const parentId = selectedSummary?.parentChatId ?? null;
    return parentId ? chats.find((chat) => chat.id === parentId) ?? null : null;
  }, [chats, selectedSummary?.parentChatId]);
  const childChats = React.useMemo(
    () => (selectedId ? chats.filter((chat) => chat.parentChatId === selectedId) : []),
    [chats, selectedId]
  );

  const loadChats = React.useCallback(async (): Promise<void> => {
    setLoadingChats(true);
    try {
      const response = await apiFetch<ChatListResponse>('/api/chats');
      setChats(Array.isArray(response.chats) ? response.chats : []);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setLoadingChats(false);
    }
  }, []);

  const loadDetail = React.useCallback(
    async (id: string, options?: { readonly establishStream?: boolean }): Promise<void> => {
      setDetailLoading(true);
      try {
        const response = await apiFetch<ChatDetailResponse>(
          `/api/chats/${encodeURIComponent(id)}`
        );
        if (selectedIdRef.current !== id) return;
        setDetail(response);
        setTitleDraft(response.chat.title);
        if (options?.establishStream === true) {
          setStreamAfterSeq(response.latestEventSeq ?? 0);
          setStreamReadyChatId(id);
        }
        setChats((previous) =>
          previous.map((chat) => (chat.id === response.chat.id ? response.chat : chat))
        );
      } catch (error) {
        notice(errorMessage(error), 'bad');
      } finally {
        setDetailLoading(false);
      }
    },
    []
  );

  const scheduleDetailRefresh = React.useCallback(
    (id: string): void => {
      if (detailRefreshTimer.current !== null) clearTimeout(detailRefreshTimer.current);
      detailRefreshTimer.current = setTimeout(() => {
        detailRefreshTimer.current = null;
        void loadDetail(id);
      }, 60);
    },
    [loadDetail]
  );

  const scheduleListRefresh = React.useCallback((): void => {
    if (listRefreshTimer.current !== null) clearTimeout(listRefreshTimer.current);
    listRefreshTimer.current = setTimeout(() => {
      listRefreshTimer.current = null;
      void loadChats();
    }, 60);
  }, [loadChats]);

  React.useEffect(
    () => () => {
      if (detailRefreshTimer.current !== null) clearTimeout(detailRefreshTimer.current);
      if (listRefreshTimer.current !== null) clearTimeout(listRefreshTimer.current);
    },
    []
  );

  React.useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  React.useEffect(() => {
    void loadChats();
    void (async () => {
      const [rolesRes, runtimesRes] = await Promise.allSettled([
        apiFetch<RolesResponse>('/api/roles'),
        apiFetch<RuntimesListResponse>('/api/runtimes')
      ]);
      if (rolesRes.status === 'fulfilled' && Array.isArray(rolesRes.value?.roles)) {
        setProfiles(rolesRes.value.roles);
      }
      if (runtimesRes.status === 'fulfilled' && Array.isArray(runtimesRes.value?.runtimes)) {
        setRuntimes(runtimesRes.value.runtimes);
      }
    })();
  }, [loadChats]);

  React.useEffect(() => {
    if (!selectedId || streamReadyChatId !== selectedId || streamAfterSeq === null) return;
    const handle = openSse<ChatSseEvent>(
      `/api/chats/${encodeURIComponent(selectedId)}/events?afterSeq=${streamAfterSeq}`,
      (event) => {
        if (event.kind === 'turn_started') {
          setStreaming(true);
          setLiveText('');
          return;
        }
        if (event.kind === 'text_delta' && typeof event.text === 'string') {
          setStreaming(true);
          setLiveText((previous) => previous + event.text);
          return;
        }
        if (event.kind === 'turn_settled' || event.kind === 'turn_failed') {
          setStreaming(false);
          setLiveText('');
          if (event.kind === 'turn_failed') notice(event.error ?? '回合执行失败', 'bad');
          scheduleDetailRefresh(selectedId);
          scheduleListRefresh();
          return;
        }
        if (event.kind === 'chat_status') {
          setDetail((previous) =>
            previous ? { ...previous, running: event.running === true } : previous
          );
          return;
        }
        if (
          event.kind === 'queue_updated' ||
          event.kind === 'ask_user_requested' ||
          event.kind === 'ask_user_resolved' ||
          event.kind === 'runtime_switched' ||
          event.kind === 'handoff_applied' ||
          event.kind === 'ledger_appended' ||
          event.kind === 'shell_command_completed' ||
          event.kind === 'chat_updated'
        ) {
          scheduleDetailRefresh(selectedId);
        }
      }
    );
    return () => {
      handle.close();
      if (detailRefreshTimer.current !== null) {
        clearTimeout(detailRefreshTimer.current);
        detailRefreshTimer.current = null;
      }
      if (listRefreshTimer.current !== null) {
        clearTimeout(listRefreshTimer.current);
        listRefreshTimer.current = null;
      }
    };
  }, [selectedId, streamReadyChatId, streamAfterSeq, scheduleDetailRefresh, scheduleListRefresh]);

  React.useEffect(() => {
    if (!selectedId || !cwd) {
      setWorkspaceFiles([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const response = await apiFetch<WorkspaceFileIndexResponse>(
          `/api/workspace/file-index?root=${encodeURIComponent(cwd)}`
        );
        if (cancelled) return;
        const files = Array.isArray(response.files)
          ? response.files
          : Array.isArray(response.paths)
            ? response.paths
            : Array.isArray(response.entries)
              ? response.entries
              : [];
        setWorkspaceFiles(files.filter((entry): entry is string => typeof entry === 'string'));
      } catch {
        if (!cancelled) setWorkspaceFiles([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedId, cwd]);

  React.useEffect(() => {
    if (!selectedId || !cwd) {
      setGitStats({ changedFileCount: 0, additions: 0, deletions: 0 });
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const status = await apiFetch<WorkspaceGitStatus>(
          `/api/workspace/git-status?root=${encodeURIComponent(cwd)}`
        );
        if (cancelled || typeof status.isGitRepo !== 'boolean') return;
        const files = Array.isArray(status.files) ? status.files : [];
        let additions = 0;
        let deletions = 0;
        if (status.isGitRepo) {
          try {
            const diff = await apiFetch<WorkspaceGitDiff>(
              `/api/workspace/git-diff?root=${encodeURIComponent(cwd)}`
            );
            if (typeof diff.diff === 'string') {
              for (const line of diff.diff.split('\n')) {
                if (line.startsWith('+') && !line.startsWith('+++')) additions += 1;
                else if (line.startsWith('-') && !line.startsWith('---')) deletions += 1;
              }
            }
          } catch {
            // Diff counts are optional.
          }
        }
        if (!cancelled) setGitStats({ changedFileCount: files.length, additions, deletions });
      } catch {
        // Git status is best-effort.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedId, cwd]);

  const updateChatInList = (chat: ChatSummary): void => {
    setChats((previous) => previous.map((entry) => (entry.id === chat.id ? chat : entry)));
  };

  const patchChat = async (id: string, payload: Record<string, unknown>): Promise<void> => {
    try {
      const response = await apiRequest<{
        readonly chat: ChatSummary;
        readonly state?: ChatDetailResponse['state'];
      }>('PATCH', `/api/chats/${encodeURIComponent(id)}`, payload);
      if (response?.chat) {
        updateChatInList(response.chat);
        if (selectedId === id) {
          setDetail((previous) =>
            previous
              ? {
                  ...previous,
                  chat: response.chat,
                  ...(response.state ? { state: response.state } : {})
                }
              : previous
          );
        }
      }
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  const selectChat = (chat: ChatSummary): void => {
    if (detailRefreshTimer.current !== null) {
      clearTimeout(detailRefreshTimer.current);
      detailRefreshTimer.current = null;
    }
    if (listRefreshTimer.current !== null) {
      clearTimeout(listRefreshTimer.current);
      listRefreshTimer.current = null;
    }
    selectedIdRef.current = chat.id;
    setSelectedId(chat.id);
    setMobileDetailOpen(true);
    setDetail(null);
    setStreamAfterSeq(null);
    setStreamReadyChatId(null);
    setLiveText('');
    setStreaming(false);
    setHandoffPill(null);
    setTitleDraft(chat.title);
    if (chat.unreadCompletedAt) void patchChat(chat.id, { markRead: true });
    void loadDetail(chat.id, { establishStream: true });
  };

  const openChatById = React.useCallback(
    (chatId: string): void => {
      const existing = chats.find((chat) => chat.id === chatId);
      if (!existing) return;
      selectedIdRef.current = chatId;
      setSelectedId(chatId);
      setMobileDetailOpen(true);
      setDetail(null);
      setStreamAfterSeq(null);
      setStreamReadyChatId(null);
      setLiveText('');
      setStreaming(false);
      setHandoffPill(null);
      setTitleDraft(existing.title);
      void loadDetail(chatId, { establishStream: true });
    },
    [chats, loadDetail]
  );

  React.useEffect(() => {
    const onOpenChat = (event: Event): void => {
      const detailEvent = event as CustomEvent<{ readonly chatId?: string }>;
      const chatId = detailEvent.detail?.chatId;
      if (typeof chatId === 'string' && chatId.length > 0) openChatById(chatId);
    };
    window.addEventListener('sidera:open-chat', onOpenChat);
    return () => window.removeEventListener('sidera:open-chat', onOpenChat);
  }, [openChatById]);

  return {
    chats,
    setChats,
    loadingChats,
    setLoadingChats,
    profiles,
    runtimes,
    selectedId,
    setSelectedId,
    mobileDetailOpen,
    setMobileDetailOpen,
    detail,
    setDetail,
    detailLoading,
    setDetailLoading,
    streamAfterSeq,
    setStreamAfterSeq,
    streamReadyChatId,
    setStreamReadyChatId,
    selectedIdRef,
    titleDraft,
    setTitleDraft,
    liveText,
    setLiveText,
    streaming,
    setStreaming,
    handoffPill,
    setHandoffPill,
    workspaceFiles,
    gitStats,
    setGitStats,
    selectedSummary,
    cwd,
    isUnbound,
    selectedProfileId,
    selectedRuntimeId,
    selectedModel,
    selectedEffort,
    selectedChat,
    detailRunning,
    parentChat,
    childChats,
    loadChats,
    loadDetail,
    scheduleListRefresh,
    updateChatInList,
    patchChat,
    selectChat,
    openChatById,
    historyTexts: React.useMemo(
      () =>
        (detail?.ledger ?? [])
          .filter((entry): entry is LedgerTurnCompleted => entry.kind === 'turn_completed')
          .map((entry) => entry.userText)
          .filter((value) => value.trim().length > 0),
      [detail?.ledger]
    )
  };
}

export type ChatSelectionState = ReturnType<typeof useChatSelection>;

import * as React from 'react';
import {
  Archive,
  AtSign,
  Check,
  Clock,
  FileText,
  Folder,
  FolderTree,
  GitBranch,
  GitCompareArrows,
  MessagesSquare,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Save,
  Send,
  Square,
  Trash2,
  X
} from 'lucide-react';
import { apiFetch, apiRequest, errorMessage, openSse } from '../../shared/api';
import { formatBytes, formatTime, shortPath } from '../../shared/format';
import type {
  AgentAttachment,
  AgentProfile,
  AuthMode,
  ChatCreateResponse,
  ChatDetailResponse,
  ChatListResponse,
  ChatSummary,
  ChatSseEvent,
  CompactionResponse,
  LedgerEntry,
  LedgerSearchResponse,
  LedgerToolSummary,
  LedgerTurnCompleted,
  PendingAskUser,
  RolesResponse,
  RuntimesListResponse,
  RuntimeOverviewEntry,
  SwitchRuntimeResponse,
  WorkspaceFileResponse,
  WorkspaceGitDiff,
  WorkspaceGitStatus,
  WorkspaceTreeEntry,
  WorkspaceTreeResponse
} from '../../shared/types';
import {
  Avatar,
  EmptyState,
  MarkdownView,
  Modal,
  Pick,
  RuntimeBadge,
  SearchBox,
  Spinner,
  Tabs,
  askConfirm,
  notice,
  type PickOption
} from '../../shared/ui';

export interface ChatsPanelProps {
  readonly authMode: AuthMode;
  readonly openCreateNonce?: number;
}

type ChatFilter = 'all' | 'active' | 'archived';

function deriveRuntimeOptions(runtimes: readonly RuntimeOverviewEntry[]): readonly PickOption<string>[] {
  const ids = new Map<string, string>();
  for (const runtime of runtimes) {
    ids.set(runtime.id, runtime.descriptor.brand?.name ?? runtime.id);
  }
  for (const fallback of ['claude', 'codex', 'antigravity', 'opencode', 'pi', 'dsh']) {
    if (!ids.has(fallback)) ids.set(fallback, fallback);
  }
  return [...ids.entries()].map(([id, name]) => ({
    value: id,
    label: `${name} (${id})`
  }));
}

function ToolCallsBlock(props: {
  readonly tools: readonly LedgerToolSummary[];
  readonly onOpenBlob: (blobId: string) => void;
}): React.ReactElement | null {
  if (props.tools.length === 0) return null;
  return (
    <div className="tool-cards">
      {props.tools.map((tool) => (
        <details className="tool-card" key={tool.callId}>
          <summary>
            <span className="chip">{tool.status}</span>
            <span className="mono">{tool.toolName}</span>
            <span className="truncate small muted">{tool.preview}</span>
          </summary>
          <pre className="tool-preview">{tool.preview}</pre>
          {tool.blobId ? (
            <button
              type="button"
              className="btn subtle sm"
              onClick={() => props.onOpenBlob(tool.blobId!)}
            >
              <FileText size={13} aria-hidden="true" />
              查看完整输出
            </button>
          ) : null}
        </details>
      ))}
    </div>
  );
}

function TurnCard(props: {
  readonly entry: LedgerTurnCompleted;
  readonly onOpenBlob: (blobId: string) => void;
  readonly onQuoteFile: (path: string) => void;
}): React.ReactElement {
  const entry = props.entry;
  return (
    <article className="turn-card" data-turn-number={entry.turnNumber}>
      <div className="turn-head">
        <span className="chip">第 {entry.turnNumber} 轮</span>
        <RuntimeBadge runtimeId={entry.runtimeId} model={entry.model} />
        <span>{formatTime(entry.timestamp)}</span>
      </div>
      {entry.userText ? (
        <div className="bubble user">
          <div className="bubble-label">用户</div>
          <div>{entry.userText}</div>
          {entry.attachments && entry.attachments.length > 0 ? (
            <div className="row wrap" style={{ marginTop: 6 }}>
              {entry.attachments.map((attachment) => (
                <span className="attachment-chip" key={attachment.path}>
                  <FileText size={12} aria-hidden="true" />@{attachment.path}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      <ToolCallsBlock tools={entry.toolSummaries} onOpenBlob={props.onOpenBlob} />
      {entry.assistantText ? (
        <div className="bubble assistant">
          <div className="bubble-label">助手回复</div>
          <MarkdownView content={entry.assistantText} />
        </div>
      ) : null}
      {entry.fileChanges && entry.fileChanges.length > 0 ? (
        <div className="row wrap">
          {entry.fileChanges.map((change) => (
            <button
              type="button"
              className="chip chip-button"
              key={`${change.kind}-${change.path}`}
              onClick={() => props.onQuoteFile(change.path)}
            >
              {change.kind === 'add' ? 'A' : change.kind === 'modify' ? 'M' : 'D'} {change.path}
            </button>
          ))}
        </div>
      ) : null}
    </article>
  );
}

function AskUserCard(props: {
  readonly request: PendingAskUser;
  readonly busy: boolean;
  readonly onSubmit: (answers: Record<string, string | string[]>) => void;
}): React.ReactElement {
  const [selected, setSelected] = React.useState<Record<string, string | string[]>>({});
  const [custom, setCustom] = React.useState<Record<string, string>>({});

  const questionKey = (question: PendingAskUser['questions'][number], index: number): string =>
    question.id ?? `q${index + 1}`;

  const submit = (): void => {
    const answers: Record<string, string | string[]> = {};
    props.request.questions.forEach((question, index) => {
      const key = questionKey(question, index);
      const customValue = (custom[key] ?? '').trim();
      if (customValue.length > 0) {
        answers[key] = customValue;
      } else if (selected[key] !== undefined) {
        answers[key] = selected[key]!;
      } else {
        answers[key] = question.multiSelect ? [] : '';
      }
    });
    props.onSubmit(answers);
  };

  return (
    <div className="ask-card" data-request-id={props.request.requestId}>
      <div className="row between wrap">
        <div className="card-title">Agent 正在等待你的选择（ask_user）</div>
        <span className="chip">{props.request.requestId}</span>
      </div>
      {props.request.questions.map((question, index) => {
        const key = questionKey(question, index);
        const options = question.options ?? [];
        return (
          <div className="ask-question" key={key}>
            <strong>{question.question}</strong>
            {options.length > 0 ? (
              <div className="ask-options">
                {options.map((option) => {
                  const checked = question.multiSelect
                    ? Array.isArray(selected[key]) && (selected[key] as string[]).includes(option)
                    : selected[key] === option;
                  return (
                    <label className="checkbox-row" key={option}>
                      <input
                        type={question.multiSelect ? 'checkbox' : 'radio'}
                        name={`ask-${props.request.requestId}-${key}`}
                        checked={checked}
                        onChange={() => {
                          setSelected((previous) => {
                            if (!question.multiSelect) {
                              return { ...previous, [key]: option };
                            }
                            const current = Array.isArray(previous[key])
                              ? [...(previous[key] as string[])]
                              : [];
                            const next = current.includes(option)
                              ? current.filter((entry) => entry !== option)
                              : [...current, option];
                            return { ...previous, [key]: next };
                          });
                        }}
                      />
                      <span>{option}</span>
                    </label>
                  );
                })}
              </div>
            ) : null}
            <input
              className="input"
              aria-label={`${key} 自定义回答`}
              placeholder="或填写自定义回答"
              value={custom[key] ?? ''}
              onChange={(event) =>
                setCustom((previous) => ({ ...previous, [key]: event.target.value }))
              }
            />
          </div>
        );
      })}
      <div className="row">
        <button type="button" className="btn primary" disabled={props.busy} onClick={submit}>
          {props.busy ? '提交中…' : '提交回答'}
        </button>
      </div>
    </div>
  );
}

function DiffBlock(props: { readonly diff: string }): React.ReactElement {
  return (
    <pre className="diff-view" aria-label="Unified Diff">
      {props.diff.split('\n').map((line, index) => {
        const className = line.startsWith('+++') || line.startsWith('---')
          ? 'meta'
          : line.startsWith('@@')
            ? 'hunk'
            : line.startsWith('+')
              ? 'add'
              : line.startsWith('-')
                ? 'del'
                : line.startsWith('diff ') || line.startsWith('index ')
                  ? 'meta'
                  : 'ctx';
        return (
          <span className={`diff-line ${className}`} key={index}>
            {line}
            {'\n'}
          </span>
        );
      })}
    </pre>
  );
}

export function ChatsPanel(props: ChatsPanelProps): React.ReactElement {
  const [chats, setChats] = React.useState<ChatSummary[]>([]);
  const [loadingChats, setLoadingChats] = React.useState(true);
  const [chatQuery, setChatQuery] = React.useState('');
  const [chatFilter, setChatFilter] = React.useState<ChatFilter>('all');
  const [profiles, setProfiles] = React.useState<AgentProfile[]>([]);
  const [runtimes, setRuntimes] = React.useState<RuntimeOverviewEntry[]>([]);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = React.useState(false);
  const [detail, setDetail] = React.useState<ChatDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [streamAfterSeq, setStreamAfterSeq] = React.useState<number | null>(null);
  const [streamReadyChatId, setStreamReadyChatId] = React.useState<string | null>(null);
  const selectedIdRef = React.useRef<string | null>(null);
  const detailRefreshTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const listRefreshTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const [titleDraft, setTitleDraft] = React.useState('');
  const [liveText, setLiveText] = React.useState('');
  const [streaming, setStreaming] = React.useState(false);
  const [handoffPill, setHandoffPill] = React.useState<string | null>(null);
  const [text, setText] = React.useState('');
  const [attachments, setAttachments] = React.useState<AgentAttachment[]>([]);
  const [sendBusy, setSendBusy] = React.useState(false);
  const [askBusy, setAskBusy] = React.useState(false);

  const [newChatOpen, setNewChatOpen] = React.useState(false);
  const [newCwd, setNewCwd] = React.useState('');
  const [newProfileId, setNewProfileId] = React.useState('assistant');
  const [newRuntimeId, setNewRuntimeId] = React.useState('claude');
  const [newModel, setNewModel] = React.useState('');
  const [newTitle, setNewTitle] = React.useState('');
  const [createBusy, setCreateBusy] = React.useState(false);

  const [switchOpen, setSwitchOpen] = React.useState(false);
  const [switchRuntimeId, setSwitchRuntimeId] = React.useState('claude');
  const [switchModel, setSwitchModel] = React.useState('');
  const [switchBusy, setSwitchBusy] = React.useState(false);

  const [compactBusy, setCompactBusy] = React.useState(false);
  const [searchOpen, setSearchOpen] = React.useState(false);
  const [searchQuery, setSearchQuery] = React.useState('');
  const [searchBusy, setSearchBusy] = React.useState(false);
  const [searchHits, setSearchHits] = React.useState<LedgerSearchResponse['hits']>([]);

  const [blobOpen, setBlobOpen] = React.useState(false);
  const [blobLoading, setBlobLoading] = React.useState(false);
  const [blobTitle, setBlobTitle] = React.useState('');
  const [blobContent, setBlobContent] = React.useState('');

  const [drawerOpen, setDrawerOpen] = React.useState(false);
  const [drawerTab, setDrawerTab] = React.useState<'tree' | 'git'>('tree');
  const [treePath, setTreePath] = React.useState('');
  const [treeEntries, setTreeEntries] = React.useState<WorkspaceTreeEntry[]>([]);
  const [treeLoading, setTreeLoading] = React.useState(false);
  const [filePreview, setFilePreview] = React.useState<WorkspaceFileResponse | null>(null);
  const [gitStatus, setGitStatus] = React.useState<WorkspaceGitStatus | null>(null);
  const [gitDiff, setGitDiff] = React.useState<WorkspaceGitDiff | null>(null);
  const [gitDiffLoading, setGitDiffLoading] = React.useState(false);
  const [drawerError, setDrawerError] = React.useState<string | null>(null);

  const [filePickerOpen, setFilePickerOpen] = React.useState(false);
  const [pickerPath, setPickerPath] = React.useState('');
  const [pickerEntries, setPickerEntries] = React.useState<WorkspaceTreeEntry[]>([]);
  const [pickerLoading, setPickerLoading] = React.useState(false);
  const [pickerError, setPickerError] = React.useState<string | null>(null);

  const selectedSummary = selectedId ? chats.find((chat) => chat.id === selectedId) ?? null : null;
  const cwd = detail?.chat.cwd ?? detail?.state.cwd ?? selectedSummary?.cwd ?? '';

  const loadChats = React.useCallback(async (): Promise<void> => {
    setLoadingChats(true);
    try {
      const response = await apiFetch<ChatListResponse>('/api/chats');
      setChats(response.chats);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setLoadingChats(false);
    }
  }, []);

  const loadDetail = React.useCallback(
    async (
      id: string,
      options?: { readonly establishStream?: boolean }
    ): Promise<void> => {
      setDetailLoading(true);
      try {
        const response = await apiFetch<ChatDetailResponse>(`/api/chats/${encodeURIComponent(id)}`);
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
      if (detailRefreshTimer.current !== null) {
        clearTimeout(detailRefreshTimer.current);
        detailRefreshTimer.current = null;
      }
      if (listRefreshTimer.current !== null) {
        clearTimeout(listRefreshTimer.current);
        listRefreshTimer.current = null;
      }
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
      if (rolesRes.status === 'fulfilled') setProfiles(rolesRes.value.roles);
      if (runtimesRes.status === 'fulfilled') setRuntimes(runtimesRes.value.runtimes);
    })();
  }, [loadChats]);

  React.useEffect(() => {
    if (props.openCreateNonce && props.openCreateNonce > 0) {
      setNewChatOpen(true);
    }
  }, [props.openCreateNonce]);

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
          if (event.kind === 'turn_failed') {
            notice(event.error ?? '回合执行失败', 'bad');
          }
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
        if (event.kind === 'queue_updated') {
          scheduleDetailRefresh(selectedId);
          return;
        }
        if (
          event.kind === 'ask_user_requested' ||
          event.kind === 'ask_user_resolved' ||
          event.kind === 'runtime_switched' ||
          event.kind === 'handoff_applied' ||
          event.kind === 'ledger_appended'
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
    setAttachments([]);
    setDrawerOpen(false);
    setFilePreview(null);
    setGitStatus(null);
    setGitDiff(null);
    setTreePath('');
    setTreeEntries([]);
    void loadDetail(chat.id, { establishStream: true });
  };

  const filteredChats = React.useMemo(() => {
    const keyword = chatQuery.trim().toLowerCase();
    return chats.filter((chat) => {
      if (chatFilter === 'active' && chat.archived) return false;
      if (chatFilter === 'archived' && !chat.archived) return false;
      if (!keyword) return true;
      return (
        chat.title.toLowerCase().includes(keyword) ||
        chat.cwd.toLowerCase().includes(keyword) ||
        chat.runtimeId.toLowerCase().includes(keyword)
      );
    });
  }, [chats, chatQuery, chatFilter]);

  const profileOptions: readonly PickOption<string>[] = React.useMemo(() => {
    const options = profiles.map((profile) => ({
      value: profile.id,
      label: `${profile.name} (${profile.id})`
    }));
    if (!options.some((option) => option.value === 'assistant')) {
      options.unshift({ value: 'assistant', label: '日常助手 (assistant)' });
    }
    return options;
  }, [profiles]);

  const runtimeOptions = React.useMemo(() => deriveRuntimeOptions(runtimes), [runtimes]);

  const updateChatInList = (chat: ChatSummary): void => {
    setChats((previous) => previous.map((entry) => (entry.id === chat.id ? chat : entry)));
  };

  const patchChat = async (id: string, payload: Record<string, unknown>): Promise<void> => {
    try {
      const response = await apiRequest<{ readonly chat: ChatSummary }>(
        'PATCH',
        `/api/chats/${encodeURIComponent(id)}`,
        payload
      );
      updateChatInList(response.chat);
      if (selectedId === id) {
        setDetail((previous) =>
          previous ? { ...previous, chat: response.chat } : previous
        );
      }
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  const togglePin = async (chat: ChatSummary): Promise<void> => {
    await patchChat(chat.id, { pinned: !chat.pinned });
  };

  const toggleArchive = async (chat: ChatSummary): Promise<void> => {
    await patchChat(chat.id, { archived: !chat.archived });
  };

  const deleteChat = async (chat: ChatSummary): Promise<void> => {
    const confirmed = await askConfirm({
      title: '删除对话',
      message: `确定删除对话「${chat.title || chat.id}」及其账本吗？此操作不可撤销。`,
      confirmLabel: '删除对话',
      danger: true
    });
    if (!confirmed) return;
    try {
      await apiRequest('DELETE', `/api/chats/${encodeURIComponent(chat.id)}`);
      setChats((previous) => previous.filter((entry) => entry.id !== chat.id));
      if (selectedId === chat.id) {
        selectedIdRef.current = null;
        setSelectedId(null);
        setDetail(null);
        setStreamAfterSeq(null);
        setStreamReadyChatId(null);
        setMobileDetailOpen(false);
      }
      notice('对话已删除', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  const saveTitle = async (): Promise<void> => {
    if (!selectedId || !detail) return;
    const nextTitle = titleDraft.trim();
    if (nextTitle === detail.chat.title) return;
    await patchChat(selectedId, { title: nextTitle });
  };

  const createChat = async (): Promise<void> => {
    setCreateBusy(true);
    try {
      const payload: Record<string, unknown> = {};
      if (newCwd.trim().length > 0) payload.cwd = newCwd.trim();
      if (newProfileId) payload.profileId = newProfileId;
      if (newRuntimeId) payload.runtimeId = newRuntimeId;
      if (newModel.trim().length > 0) payload.model = newModel.trim();
      if (newTitle.trim().length > 0) payload.title = newTitle.trim();
      const response = await apiRequest<ChatCreateResponse>('POST', '/api/chats', payload);
      setNewChatOpen(false);
      setNewTitle('');
      setNewModel('');
      setChats((previous) => [...previous, response.chat]);
      selectChat(response.chat);
      notice('对话已创建', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setCreateBusy(false);
    }
  };

  const openSwitchRuntime = (): void => {
    if (!detail) return;
    setSwitchRuntimeId(detail.state.runtimeId);
    setSwitchModel(detail.state.model ?? '');
    setSwitchOpen(true);
  };

  const confirmSwitchRuntime = async (): Promise<void> => {
    if (!selectedId) return;
    setSwitchBusy(true);
    try {
      const response = await apiRequest<SwitchRuntimeResponse>(
        'POST',
        `/api/chats/${encodeURIComponent(selectedId)}/switch-runtime`,
        {
          runtimeId: switchRuntimeId,
          ...(switchModel.trim().length > 0 ? { model: switchModel.trim() } : {})
        }
      );
      setHandoffPill(response.handoffNotice.message);
      setDetail((previous) =>
        previous
          ? {
              ...previous,
              state: response.state,
              chat: {
                ...previous.chat,
                runtimeId: response.state.runtimeId,
                model: response.state.model,
                turnCount: response.state.turnCount
              }
            }
          : previous
      );
      setSwitchOpen(false);
      notice('运行时已无缝切换，历史消息与轮次保持不变', 'ok');
      await loadDetail(selectedId);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setSwitchBusy(false);
    }
  };

  const compactChat = async (): Promise<void> => {
    if (!selectedId) return;
    setCompactBusy(true);
    try {
      const response = await apiRequest<CompactionResponse>(
        'POST',
        `/api/chats/${encodeURIComponent(selectedId)}/compact`,
        {}
      );
      notice(response.accepted ? '已手动压缩上下文并写入摘要检查点' : response.reason ?? '当前无法压缩', response.accepted ? 'ok' : 'warn');
      await loadDetail(selectedId);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setCompactBusy(false);
    }
  };

  const runLedgerSearch = async (): Promise<void> => {
    if (!selectedId) return;
    setSearchBusy(true);
    try {
      const response = await apiFetch<LedgerSearchResponse>(
        `/api/chats/${encodeURIComponent(selectedId)}/ledger/search?q=${encodeURIComponent(searchQuery)}`
      );
      setSearchHits([...response.hits]);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setSearchBusy(false);
    }
  };

  const openBlob = async (blobId: string): Promise<void> => {
    if (!selectedId) return;
    setBlobOpen(true);
    setBlobTitle(blobId);
    setBlobContent('');
    setBlobLoading(true);
    try {
      const response = await apiFetch<{ readonly content: string }>(
        `/api/chats/${encodeURIComponent(selectedId)}/blobs/${encodeURIComponent(blobId)}`
      );
      setBlobContent(response.content);
    } catch (error) {
      notice(errorMessage(error), 'bad');
      setBlobOpen(false);
    } finally {
      setBlobLoading(false);
    }
  };

  const submitAskUser = async (
    request: PendingAskUser,
    answers: Record<string, string | string[]>
  ): Promise<void> => {
    if (!selectedId) return;
    setAskBusy(true);
    try {
      await apiRequest(
        'POST',
        `/api/chats/${encodeURIComponent(selectedId)}/ask-user/${encodeURIComponent(request.requestId)}`,
        { answers }
      );
      notice('已提交回答，继续执行回合', 'ok');
      await loadDetail(selectedId);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setAskBusy(false);
    }
  };

  const sendMessage = async (deliveryMode: 'send' | 'queue' | 'steer'): Promise<void> => {
    if (!selectedId || text.trim().length === 0 || sendBusy) return;
    setSendBusy(true);
    try {
      const payload: Record<string, unknown> = { text: text.trim() };
      if (attachments.length > 0) payload.attachments = attachments;
      if (detail?.running && deliveryMode !== 'send') payload.deliveryMode = deliveryMode;
      const response = await apiRequest<Record<string, unknown>>(
        'POST',
        `/api/chats/${encodeURIComponent(selectedId)}/messages`,
        payload
      );
      setText('');
      setAttachments([]);
      if (response.mode === 'started' || response.mode === 'queued') {
        setDetail((previous) => (previous ? { ...previous, running: true } : previous));
      }
      if (response.mode === 'queued') {
        notice('消息已进入排队队列', 'info');
      } else if (response.mode === 'steered') {
        notice('已向运行中的回合插话', 'info');
      }
      await loadDetail(selectedId);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setSendBusy(false);
    }
  };

  const withdrawQueue = async (queueId: string): Promise<void> => {
    if (!selectedId) return;
    try {
      await apiRequest(
        'DELETE',
        `/api/chats/${encodeURIComponent(selectedId)}/queue/${encodeURIComponent(queueId)}`
      );
      notice('已撤回排队消息', 'ok');
      await loadDetail(selectedId);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  const interruptTurn = async (): Promise<void> => {
    if (!selectedId) return;
    try {
      const response = await apiRequest<{ readonly accepted: boolean; readonly reason?: string }>(
        'POST',
        `/api/chats/${encodeURIComponent(selectedId)}/interrupt`,
        {}
      );
      notice(response.accepted ? '已中断当前回合' : response.reason ?? '当前没有运行中的回合', response.accepted ? 'ok' : 'warn');
      await loadDetail(selectedId);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  const addAttachment = (path: string): void => {
    setAttachments((previous) => {
      if (previous.some((attachment) => attachment.path === path)) return previous;
      return [...previous, { path, kind: 'file' }];
    });
  };

  const quoteFile = (path: string): void => {
    addAttachment(path);
    setText((previous) => (previous.includes(`@${path}`) ? previous : `${previous.trimEnd()}${previous.trim().length > 0 ? ' ' : ''}@${path} `));
    notice(`已引用文件 ${path}`, 'info');
  };

  const loadTree = async (pathValue: string): Promise<void> => {
    if (!cwd) return;
    setTreeLoading(true);
    setDrawerError(null);
    try {
      const response = await apiFetch<WorkspaceTreeResponse>(
        `/api/workspace/tree?root=${encodeURIComponent(cwd)}&path=${encodeURIComponent(pathValue)}`
      );
      setTreePath(response.path);
      setTreeEntries([...response.entries]);
    } catch (error) {
      setDrawerError(errorMessage(error));
    } finally {
      setTreeLoading(false);
    }
  };

  const loadGitStatus = async (): Promise<void> => {
    if (!cwd) return;
    try {
      const response = await apiFetch<WorkspaceGitStatus>(
        `/api/workspace/git-status?root=${encodeURIComponent(cwd)}`
      );
      setGitStatus(response);
    } catch (error) {
      setDrawerError(errorMessage(error));
    }
  };

  const openDrawer = async (): Promise<void> => {
    setDrawerOpen((previous) => {
      const next = !previous;
      if (next) {
        void loadTree('');
        void loadGitStatus();
      }
      return next;
    });
  };

  const previewFile = async (pathValue: string): Promise<void> => {
    if (!cwd) return;
    setDrawerError(null);
    try {
      const response = await apiFetch<WorkspaceFileResponse>(
        `/api/workspace/file?root=${encodeURIComponent(cwd)}&path=${encodeURIComponent(pathValue)}`
      );
      setFilePreview(response);
    } catch (error) {
      setDrawerError(errorMessage(error));
    }
  };

  const loadGitDiff = async (pathValue?: string): Promise<void> => {
    if (!cwd) return;
    setGitDiffLoading(true);
    setDrawerError(null);
    try {
      const query = `root=${encodeURIComponent(cwd)}${
        pathValue !== undefined ? `&path=${encodeURIComponent(pathValue)}` : ''
      }`;
      const response = await apiFetch<WorkspaceGitDiff>(`/api/workspace/git-diff?${query}`);
      setGitDiff(response);
    } catch (error) {
      setDrawerError(errorMessage(error));
    } finally {
      setGitDiffLoading(false);
    }
  };

  const openFilePicker = async (): Promise<void> => {
    setFilePickerOpen(true);
    setPickerError(null);
    await loadPickerTree('');
  };

  const loadPickerTree = async (pathValue: string): Promise<void> => {
    if (!cwd) return;
    setPickerLoading(true);
    setPickerError(null);
    try {
      const response = await apiFetch<WorkspaceTreeResponse>(
        `/api/workspace/tree?root=${encodeURIComponent(cwd)}&path=${encodeURIComponent(pathValue)}`
      );
      setPickerPath(response.path);
      setPickerEntries([...response.entries]);
    } catch (error) {
      setPickerError(errorMessage(error));
    } finally {
      setPickerLoading(false);
    }
  };

  const renderLedgerEntry = (entry: LedgerEntry): React.ReactElement => {
    if (entry.kind === 'turn_completed') {
      return (
        <TurnCard
          key={`turn-${entry.seq}`}
          entry={entry}
          onOpenBlob={(blobId) => void openBlob(blobId)}
          onQuoteFile={quoteFile}
        />
      );
    }
    if (entry.kind === 'compaction_checkpoint') {
      return (
        <div className="compaction-card" key={`compact-${entry.seq}`}>
          <div className="row between wrap">
            <strong>
              <Clock size={13} aria-hidden="true" /> 上下文压缩检查点（覆盖至第 {entry.coveredThroughTurn} 轮）
            </strong>
            <span className="chip">{entry.visibility === 'plaintext' ? '明文摘要' : '不透明摘要'}</span>
          </div>
          <div className="small muted" style={{ marginTop: 6 }}>
            {entry.summaryText ?? '（无可读摘要正文）'}
          </div>
        </div>
      );
    }
    return (
      <div className="switch-divider" key={`switch-${entry.seq}`}>
        <span>
          已从 <RuntimeBadge runtimeId={entry.fromRuntimeId} /> 切换到{' '}
          <RuntimeBadge runtimeId={entry.toRuntimeId} />（第 {entry.atTurnNumber} 轮，历史与轮次保持连续）
        </span>
      </div>
    );
  };

  const detailRunning = detail?.running ?? false;
  const changedFileCount = gitStatus?.files.length ?? 0;

  return (
    <>
      <div className="panel-split">
        <aside className="panel-shelf">
          <div className="shelf-head">
            <div className="shelf-title-row">
              <h1>对话</h1>
              <button
                type="button"
                className="btn primary sm"
                onClick={() => setNewChatOpen(true)}
              >
                <Plus size={13} aria-hidden="true" />
                新建对话
              </button>
            </div>
            <SearchBox
              value={chatQuery}
              onChange={setChatQuery}
              placeholder="搜索标题 / 工作目录 / 运行时"
              ariaLabel="搜索对话"
            />
            <div className="shelf-filters" role="group" aria-label="对话筛选">
              {(
                [
                  ['all', '全部'],
                  ['active', '活跃'],
                  ['archived', '已归档']
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={`chip chip-button ${chatFilter === id ? 'active' : ''}`}
                  onClick={() => setChatFilter(id)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="shelf-list">
            {loadingChats ? (
              <Spinner label="读取对话列表…" />
            ) : filteredChats.length === 0 ? (
              <EmptyState
                title="暂无对话"
                hint="点击「新建对话」选择工作目录与 CLI 运行时开始。"
              />
            ) : (
              filteredChats.map((chat) => (
                <div
                  key={chat.id}
                  className={`shelf-item ${selectedId === chat.id ? 'active' : ''}`}
                >
                  <button
                    type="button"
                    className="shelf-item-main shelf-item-button"
                    onClick={() => selectChat(chat)}
                  >
                    <span className="shelf-item-title">
                      <span>{chat.title || '未命名对话'}</span>
                      {chat.pinned ? <Pin size={12} aria-label="已置顶" /> : null}
                    </span>
                    <span className="shelf-item-sub">
                      <span className={`badge-dot ${chat.running ? 'warn' : 'ok'}`} />
                      <span>{chat.running ? '运行中' : '空闲'}</span>
                      <RuntimeBadge runtimeId={chat.runtimeId} model={chat.model} />
                    </span>
                    <span className="small muted mono truncate">{shortPath(chat.cwd, 34)}</span>
                  </button>
                  <div className="shelf-item-actions" style={{ flexDirection: 'column' }}>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={chat.pinned ? '取消置顶' : '置顶对话'}
                      title={chat.pinned ? '取消置顶' : '置顶对话'}
                      onClick={() => void togglePin(chat)}
                    >
                      {chat.pinned ? <PinOff size={13} aria-hidden="true" /> : <Pin size={13} aria-hidden="true" />}
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={chat.archived ? '取消归档' : '归档对话'}
                      title={chat.archived ? '取消归档' : '归档对话'}
                      onClick={() => void toggleArchive(chat)}
                    >
                      <Archive size={13} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label="删除对话"
                      title="删除对话"
                      onClick={() => void deleteChat(chat)}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </aside>

        <section className={`panel-detail ${mobileDetailOpen ? 'mobile-detail-open' : ''}`}>
          <div className={`chat-layout ${mobileDetailOpen ? 'mobile-detail-open' : ''}`}>
            <div className="chat-main">
              {!selectedId ? (
                <div className="detail-body">
                  <EmptyState
                    title="选择一个对话"
                    hint="从左侧选择会话，或点击「新建对话」创建跨 CLI 单聊工作台。"
                  />
                </div>
              ) : (
                <>
                  <header className="chat-header">
                    <div className="detail-title-row">
                      <div className="detail-title-block grow">
                        <div className="row wrap">
                          <button
                            type="button"
                            className="btn ghost sm mobile-back"
                            onClick={() => setMobileDetailOpen(false)}
                          >
                            ‹ 返回
                          </button>
                          <input
                            className="chat-title-input"
                            aria-label="对话标题"
                            value={titleDraft}
                            onChange={(event) => setTitleDraft(event.target.value)}
                            onBlur={() => void saveTitle()}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter') {
                                event.preventDefault();
                                void saveTitle();
                              }
                            }}
                          />
                          {detail ? (
                            <RuntimeBadge
                              runtimeId={detail.state.runtimeId}
                              model={detail.state.model}
                            />
                          ) : null}
                          {detail ? (
                            <span className="chip">第 {detail.state.turnCount} 轮</span>
                          ) : null}
                        </div>
                        <div className="detail-subtitle">
                          <span className="mono" title={cwd}>
                            {shortPath(cwd || '未绑定工作目录', 52)}
                          </span>
                          {detail?.state.profileId ? (
                            <span className="chip">角色 {detail.state.profileId}</span>
                          ) : null}
                          {detailRunning ? (
                            <span className="chip warn">运行中</span>
                          ) : (
                            <span className="chip ok">空闲</span>
                          )}
                        </div>
                      </div>
                      <div className="detail-actions">
                        <button
                          type="button"
                          className="btn ghost sm"
                          onClick={openSwitchRuntime}
                          disabled={!detail || detailRunning}
                        >
                          <RefreshCw size={13} aria-hidden="true" />
                          切换运行时
                        </button>
                        <button
                          type="button"
                          className="btn ghost sm"
                          onClick={() => void compactChat()}
                          disabled={!detail || compactBusy}
                        >
                          <Save size={13} aria-hidden="true" />
                          {compactBusy ? '压缩中…' : '手动压缩上下文'}
                        </button>
                        <button
                          type="button"
                          className="btn ghost sm"
                          onClick={() => setSearchOpen(true)}
                          disabled={!detail}
                        >
                          <Clock size={13} aria-hidden="true" />
                          账本检索
                        </button>
                        <button
                          type="button"
                          className="btn ghost sm"
                          onClick={() => void openDrawer()}
                        >
                          <FolderTree size={13} aria-hidden="true" />
                          文件与 Git 抽屉
                          {changedFileCount > 0 ? (
                            <span className="chip">{changedFileCount}</span>
                          ) : null}
                        </button>
                      </div>
                    </div>
                    {handoffPill ? (
                      <div className="handoff-pill" role="status">
                        <span className="grow">{handoffPill}</span>
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label="关闭交接提示"
                          onClick={() => setHandoffPill(null)}
                        >
                          <X size={13} aria-hidden="true" />
                        </button>
                      </div>
                    ) : null}
                  </header>

                  <div className="message-list" aria-label="消息流">
                    {detailLoading && !detail ? <Spinner label="加载会话账本…" /> : null}
                    {detail?.ledger.map(renderLedgerEntry)}
                    {detail && (detailRunning || streaming || liveText.length > 0) ? (
                      <article className="turn-card" data-live-turn="true">
                        <div className="turn-head">
                          <span className="chip accent">实时</span>
                          <RuntimeBadge
                            runtimeId={detail.state.runtimeId}
                            model={detail.state.model}
                          />
                        </div>
                        <div className="bubble assistant">
                          {liveText.length > 0 ? (
                            <MarkdownView content={liveText} />
                          ) : (
                            <div className="typing-dots" aria-label="正在生成">
                              <span />
                              <span />
                              <span />
                            </div>
                          )}
                        </div>
                      </article>
                    ) : null}
                    {detail && detail.ledger.length === 0 && !detailRunning && !liveText ? (
                      <EmptyState
                        title="开始第一条消息"
                        hint="输入问题，或在下方通过 @ 引用工作区文件。"
                      />
                    ) : null}
                  </div>

                  {detail?.pendingAskUser ? (
                    <div style={{ padding: '0 14px 10px' }}>
                      <AskUserCard
                        request={detail.pendingAskUser}
                        busy={askBusy}
                        onSubmit={(answers) => {
                          if (detail.pendingAskUser) {
                            void submitAskUser(detail.pendingAskUser, answers);
                          }
                        }}
                      />
                    </div>
                  ) : null}

                  <div className="composer">
                    {detail && detail.queuedInputs.length > 0 ? (
                      <div className="queue-list" aria-label="排队中的消息">
                        {detail.queuedInputs.map((item) => (
                          <div className="queue-item" key={item.queueId}>
                            <span className="truncate">{item.text}</span>
                            <button
                              type="button"
                              className="btn ghost sm"
                              onClick={() => void withdrawQueue(item.queueId)}
                            >
                              <X size={12} aria-hidden="true" />
                              撤回
                            </button>
                          </div>
                        ))}
                      </div>
                    ) : null}
                    {attachments.length > 0 ? (
                      <div className="row wrap">
                        {attachments.map((attachment) => (
                          <span className="attachment-chip" key={attachment.path}>
                            <FileText size={12} aria-hidden="true" />@{attachment.path}
                            <button
                              type="button"
                              className="icon-btn"
                              aria-label={`移除引用 ${attachment.path}`}
                              style={{ width: 20, height: 20 }}
                              onClick={() =>
                                setAttachments((previous) =>
                                  previous.filter((entry) => entry.path !== attachment.path)
                                )
                              }
                            >
                              <X size={11} aria-hidden="true" />
                            </button>
                          </span>
                        ))}
                      </div>
                    ) : null}
                    <div className="composer-area">
                      <textarea
                        className="textarea grow"
                        aria-label="消息内容"
                        placeholder={
                          detailRunning
                            ? '输入消息，发送后将进入排队队列（或使用插话）…'
                            : '输入消息；输入 @ 可引用工作区文件（Ctrl/Cmd+Enter 发送）'
                        }
                        value={text}
                        onChange={(event) => {
                          const value = event.target.value;
                          if (value.endsWith('@')) {
                            setText(value.slice(0, -1));
                            void openFilePicker();
                          } else {
                            setText(value);
                          }
                        }}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                            event.preventDefault();
                            void sendMessage(detailRunning ? 'queue' : 'send');
                          }
                        }}
                      />
                      {detailRunning ? (
                        <button
                          type="button"
                          className="btn primary"
                          onClick={() => void sendMessage('queue')}
                          disabled={sendBusy || text.trim().length === 0}
                        >
                          <Send size={14} aria-hidden="true" />
                          排队发送
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn primary"
                          onClick={() => void sendMessage('send')}
                          disabled={sendBusy || text.trim().length === 0}
                        >
                          <Send size={14} aria-hidden="true" />
                          发送
                        </button>
                      )}
                    </div>
                    <div className="composer-actions">
                      <button
                        type="button"
                        className="btn ghost sm"
                        onClick={() => void openFilePicker()}
                        disabled={!cwd}
                      >
                        <AtSign size={13} aria-hidden="true" />
                        引用工作区文件 (@file)
                      </button>
                      {detailRunning ? (
                        <>
                          <button
                            type="button"
                            className="btn ghost sm"
                            onClick={() => void sendMessage('steer')}
                            disabled={sendBusy || text.trim().length === 0}
                          >
                            <Pencil size={13} aria-hidden="true" />
                            插话 (steer)
                          </button>
                          <button
                            type="button"
                            className="btn danger sm"
                            onClick={() => void interruptTurn()}
                          >
                            <Square size={12} aria-hidden="true" />
                            中断回合
                          </button>
                        </>
                      ) : null}
                      <span className="small muted">
                        单源公共账本跨 CLI 连续接力，切换运行时不会重置历史与轮次。
                      </span>
                    </div>
                  </div>
                </>
              )}
            </div>

            {drawerOpen && selectedId ? (
              <aside className="workspace-drawer" aria-label="工作区文件与 Git 抽屉">
                <div className="drawer-head">
                  <div className="row">
                    <FolderTree size={15} aria-hidden="true" />
                    <strong>工作区文件与 Git</strong>
                  </div>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="关闭文件抽屉"
                    onClick={() => setDrawerOpen(false)}
                  >
                    <X size={15} aria-hidden="true" />
                  </button>
                </div>
                <div className="drawer-body">
                  <Tabs
                    ariaLabel="工作区抽屉标签"
                    active={drawerTab}
                    onChange={(next) => {
                      const tab = next as 'tree' | 'git';
                      setDrawerTab(tab);
                      if (tab === 'git' && !gitStatus) void loadGitStatus();
                      if (tab === 'tree' && treeEntries.length === 0) void loadTree('');
                    }}
                    tabs={[
                      { id: 'tree', label: '文件树', icon: <Folder size={13} aria-hidden="true" /> },
                      {
                        id: 'git',
                        label: `Git 变更${changedFileCount > 0 ? ` (${changedFileCount})` : ''}`,
                        icon: <GitBranch size={13} aria-hidden="true" />
                      }
                    ]}
                  />
                  {drawerError ? <div className="error-text">{drawerError}</div> : null}
                  {drawerTab === 'tree' ? (
                    <>
                      <div className="row between wrap">
                        <span className="small muted mono">
                          /{treePath || ''}
                        </span>
                        <div className="row">
                          {treePath ? (
                            <button
                              type="button"
                              className="btn ghost sm"
                              onClick={() => {
                                const parent = treePath.includes('/')
                                  ? treePath.slice(0, treePath.lastIndexOf('/'))
                                  : '';
                                void loadTree(parent);
                              }}
                            >
                              上一级
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="btn ghost sm"
                            onClick={() => void loadTree(treePath)}
                          >
                            <RefreshCw size={12} aria-hidden="true" />
                            刷新
                          </button>
                        </div>
                      </div>
                      {treeLoading ? <Spinner label="读取目录…" /> : null}
                      <div className="file-tree">
                        {treeEntries.map((entry) => (
                          <button
                            key={entry.path}
                            type="button"
                            className={`tree-row ${entry.ignoredOrHeavy ? 'ignored' : ''}`}
                            onClick={() => {
                              if (entry.kind === 'dir') void loadTree(entry.path);
                              else void previewFile(entry.path);
                            }}
                          >
                            {entry.kind === 'dir' ? (
                              <Folder size={14} aria-hidden="true" />
                            ) : (
                              <FileText size={14} aria-hidden="true" />
                            )}
                            <span className="truncate">{entry.name}</span>
                            {entry.ignoredOrHeavy ? <span className="chip">重型</span> : null}
                            {entry.kind === 'file' ? (
                              <span className="small muted">{formatBytes(entry.size)}</span>
                            ) : null}
                          </button>
                        ))}
                      </div>
                      {filePreview ? (
                        <div className="card" data-testid="file-preview">
                          <div className="row between wrap">
                            <strong className="mono truncate">{filePreview.path}</strong>
                            <div className="row wrap">
                              <span className="chip">{formatBytes(filePreview.size)}</span>
                              {filePreview.binary ? <span className="chip warn">二进制</span> : null}
                              {filePreview.truncated ? <span className="chip">已截断</span> : null}
                              <button
                                type="button"
                                className="icon-btn"
                                aria-label="关闭文件预览"
                                onClick={() => setFilePreview(null)}
                              >
                                <X size={13} aria-hidden="true" />
                              </button>
                            </div>
                          </div>
                          {filePreview.binary ? (
                            <span className="small muted">二进制文件不展示文本内容。</span>
                          ) : (
                            <pre className="diff-view">{filePreview.content}</pre>
                          )}
                          <button
                            type="button"
                            className="btn primary sm"
                            onClick={() => quoteFile(filePreview.path)}
                          >
                            <AtSign size={13} aria-hidden="true" />
                            引用到对话 (@file)
                          </button>
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <div className="card soft">
                        <div className="row wrap">
                          <GitBranch size={14} aria-hidden="true" />
                          {gitStatus?.isGitRepo ? (
                            <>
                              <span className="chip accent">{gitStatus.branch ?? 'detached'}</span>
                              <span className="small muted">{gitStatus.files.length} 个变更文件</span>
                            </>
                          ) : (
                            <span className="small muted">当前工作目录不是 Git 仓库</span>
                          )}
                          <button
                            type="button"
                            className="btn ghost sm"
                            onClick={() => void loadGitDiff()}
                          >
                            <GitCompareArrows size={13} aria-hidden="true" />
                            查看全部 Diff
                          </button>
                        </div>
                      </div>
                      <div className="file-tree">
                        {(gitStatus?.files ?? []).map((file) => (
                          <button
                            key={`${file.status}-${file.path}`}
                            type="button"
                            className="tree-row"
                            onClick={() => void loadGitDiff(file.path)}
                          >
                            <span className="chip">{file.status}</span>
                            <span className="truncate mono">{file.path}</span>
                          </button>
                        ))}
                      </div>
                      {gitDiffLoading ? <Spinner label="读取 Git Diff…" /> : null}
                      {gitDiff ? (
                        <div className="card">
                          <div className="row between wrap">
                            <strong className="mono truncate">
                              {gitDiff.path ?? '全部工作区变更'}
                            </strong>
                            {gitDiff.truncated ? <span className="chip warn">已截断 256 KiB</span> : null}
                            {gitDiff.untracked ? <span className="chip">未追踪文件预览</span> : null}
                          </div>
                          {gitDiff.diff.trim().length > 0 ? (
                            <DiffBlock diff={gitDiff.diff} />
                          ) : (
                            <span className="small muted">未发现差异内容。</span>
                          )}
                        </div>
                      ) : null}
                    </>
                  )}
                </div>
              </aside>
            ) : null}
          </div>
        </section>
      </div>

      <Modal
        open={newChatOpen}
        title="新建对话"
        onClose={() => setNewChatOpen(false)}
        footer={
          <>
            <button type="button" className="btn ghost" onClick={() => setNewChatOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={createBusy}
              onClick={() => void createChat()}
            >
              {createBusy ? '创建中…' : '创建对话'}
            </button>
          </>
        }
      >
        <div className="form-grid">
          <div className="field span-2">
            <label htmlFor="new-chat-cwd">工作目录 cwd</label>
            <input
              id="new-chat-cwd"
              className="input mono"
              value={newCwd}
              placeholder="留空使用服务器默认工作目录"
              onChange={(event) => setNewCwd(event.target.value)}
            />
          </div>
          <div className="field">
            <label>智能体角色 profileId</label>
            <Pick
              ariaLabel="智能体角色"
              value={newProfileId}
              options={profileOptions}
              onChange={setNewProfileId}
            />
          </div>
          <div className="field">
            <label>运行时 runtimeId</label>
            <Pick
              ariaLabel="运行时"
              value={newRuntimeId}
              options={runtimeOptions}
              onChange={(value) => {
                setNewRuntimeId(value);
                if (value === 'antigravity' && newModel.trim().length === 0) {
                  setNewModel('gemini-4-neon');
                }
              }}
            />
          </div>
          <div className="field">
            <label htmlFor="new-chat-model">模型 model</label>
            <input
              id="new-chat-model"
              className="input mono"
              value={newModel}
              placeholder="可选，antigravity 默认 gemini-4-neon"
              onChange={(event) => setNewModel(event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="new-chat-title">标题 title</label>
            <input
              id="new-chat-title"
              className="input"
              value={newTitle}
              placeholder="可选，未填写时从首个问题自动推导"
              onChange={(event) => setNewTitle(event.target.value)}
            />
          </div>
        </div>
      </Modal>

      <Modal
        open={switchOpen}
        title="切换运行时（保留历史与轮次）"
        onClose={() => setSwitchOpen(false)}
        footer={
          <>
            <button type="button" className="btn ghost" onClick={() => setSwitchOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={switchBusy}
              onClick={() => void confirmSwitchRuntime()}
            >
              {switchBusy ? '切换中…' : '确认切换'}
            </button>
          </>
        }
      >
        <div className="form-grid single">
          <div className="field">
            <label>目标运行时</label>
            <Pick
              ariaLabel="目标运行时"
              value={switchRuntimeId}
              options={runtimeOptions}
              onChange={(value) => {
                setSwitchRuntimeId(value);
                if (value === 'antigravity' && switchModel.trim().length === 0) {
                  setSwitchModel('gemini-4-neon');
                }
              }}
            />
          </div>
          <div className="field">
            <label htmlFor="switch-model">模型 model</label>
            <input
              id="switch-model"
              className="input mono"
              value={switchModel}
              placeholder="留空使用运行时默认模型"
              onChange={(event) => setSwitchModel(event.target.value)}
            />
          </div>
          <span className="field-hint">
            切换后 sessionId、turnCount 与账本消息保持原位连续，只追加一条 runtime_switched 分隔记录；非阻塞交接提示会显示在顶部。
          </span>
        </div>
      </Modal>

      <Modal
        open={searchOpen}
        title="账本全文检索"
        onClose={() => setSearchOpen(false)}
        width={660}
        footer={
          <button type="button" className="btn ghost" onClick={() => setSearchOpen(false)}>
            关闭
          </button>
        }
      >
        <div className="row wrap">
          <input
            className="input grow"
            aria-label="账本检索关键词"
            placeholder="输入关键词搜索公共账本"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void runLedgerSearch();
              }
            }}
          />
          <button
            type="button"
            className="btn primary"
            onClick={() => void runLedgerSearch()}
            disabled={searchBusy}
          >
            {searchBusy ? '检索中…' : '检索'}
          </button>
        </div>
        {searchHits.length === 0 ? (
          <EmptyState title="暂无检索结果" hint="输入关键词后点击检索，匹配公共账本条目。" />
        ) : (
          <div className="col">
            {searchHits.map((hit, index) => (
              <div className="card soft" key={`${hit.entry.seq}-${index}`}>
                <div className="row wrap">
                  <span className="chip">{hit.entry.kind}</span>
                  {hit.turnNumber !== undefined ? (
                    <span className="chip">第 {hit.turnNumber} 轮</span>
                  ) : null}
                </div>
                <div className="small">{hit.snippet}</div>
              </div>
            ))}
          </div>
        )}
      </Modal>

      <Modal
        open={blobOpen}
        title={`工具输出原文 · ${blobTitle}`}
        onClose={() => setBlobOpen(false)}
        width={720}
        footer={
          <button type="button" className="btn ghost" onClick={() => setBlobOpen(false)}>
            关闭
          </button>
        }
      >
        {blobLoading ? (
          <Spinner label="读取 blob…" />
        ) : (
          <pre className="diff-view" style={{ maxHeight: '52vh' }}>
            {blobContent}
          </pre>
        )}
      </Modal>

      <Modal
        open={filePickerOpen}
        title="@file 引用工作区文件"
        onClose={() => setFilePickerOpen(false)}
        width={600}
        footer={
          <button type="button" className="btn ghost" onClick={() => setFilePickerOpen(false)}>
            关闭
          </button>
        }
      >
        <div className="row between wrap">
          <span className="small muted mono">/{pickerPath}</span>
          <div className="row">
            {pickerPath ? (
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => {
                  const parent = pickerPath.includes('/')
                    ? pickerPath.slice(0, pickerPath.lastIndexOf('/'))
                    : '';
                  void loadPickerTree(parent);
                }}
              >
                上一级
              </button>
            ) : null}
          </div>
        </div>
        {pickerError ? <div className="error-text">{pickerError}</div> : null}
        {pickerLoading ? (
          <Spinner label="读取工作区目录…" />
        ) : (
          <div className="file-tree">
            {pickerEntries.map((entry) => (
              <button
                key={entry.path}
                type="button"
                className={`tree-row ${entry.ignoredOrHeavy ? 'ignored' : ''}`}
                onClick={() => {
                  if (entry.kind === 'dir') {
                    void loadPickerTree(entry.path);
                  } else {
                    addAttachment(entry.path);
                    setFilePickerOpen(false);
                    notice(`已引用 ${entry.path}`, 'info');
                  }
                }}
              >
                {entry.kind === 'dir' ? (
                  <Folder size={14} aria-hidden="true" />
                ) : (
                  <FileText size={14} aria-hidden="true" />
                )}
                <span className="truncate">{entry.name}</span>
                {entry.ignoredOrHeavy ? <span className="chip">重型</span> : null}
              </button>
            ))}
          </div>
        )}
      </Modal>
    </>
  );
}

export default ChatsPanel;

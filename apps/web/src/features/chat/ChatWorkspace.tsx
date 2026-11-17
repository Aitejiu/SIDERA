import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  LoaderCircle,
  MoreHorizontal,
  Pause,
  RotateCcw,
  Settings2,
  SquarePen,
  Trash2,
  Wrench
} from 'lucide-react';

import { chatApi } from '../../shared/api/client.js';
import { ChatComposer } from './ChatComposer.js';
import { ChatMarkdown, ChatCopyButton } from './ChatMarkdown.js';
import { ChatSettingsDialog } from './ChatSettingsDialog.js';
import { draftAfterAck } from './draft.js';
import { buildChatTimeline, type AssistantTurn, type ChatTurn } from './chatRecords.js';
import { useChatData } from './useChatData.js';
import type {
  ChatInput,
  ChatSummary,
  ExecutionSnapshot,
  RoleSummary,
  RuntimeConfigSummary
} from './types.js';

const drafts = new Map<string, string>();

interface ChatWorkspaceProps {
  readonly chat: ChatSummary;
  readonly role: RoleSummary | undefined;
  readonly configs: readonly RuntimeConfigSummary[];
  readonly onChatChanged: (chat: ChatSummary) => void;
  readonly onArchive: (chat: ChatSummary) => Promise<void>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function modelLabel(chat: ChatSummary, role: RoleSummary | undefined): string {
  const model = chat.settings.model ?? role?.model;
  return model
    ? `${model.providerId} / ${model.modelId}${model.variant ? ` · ${model.variant}` : ''}`
    : '模型未核验';
}

function statusLabel(input: ChatInput): string {
  switch (input.status) {
    case 'pending':
      return '排队中';
    case 'preparing':
      return '准备中';
    case 'accepted':
      return '已受理';
    case 'waiting':
      return '等待原生执行';
    case 'running':
      return '生成中';
    case 'succeeded':
      return '已完成';
    case 'failed':
      return '失败';
    case 'interrupted':
      return '已停止';
    case 'unknown':
      return '结果未确认';
    case 'withdrawn':
      return '已撤回';
    case 'rejected':
      return '未受理';
    default:
      return input.status;
  }
}

function reasonLabel(reason: string | undefined): string | null {
  if (!reason) return null;
  const map: Record<string, string> = {
    event_stream_failed: '首次流式连接中断',
    runtime_closed: '运行时已关闭',
    native_succeeded: '原生执行完成',
    native_interrupted: '当前轮已中断',
    reconciled_message_terminal: '已通过核对补全',
    runnable_missing: '角色不可运行',
    chat_not_runnable: '聊天当前不可运行',
    feature_unavailable: '该能力尚未开放',
    target_not_started: '停止发生在模型启动前',
    input_not_admitted: '输入未获原生受理',
    user_stop: '用户停止'
  };
  return map[reason] ?? reason;
}

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('zh-CN', {
    hour: '2-digit',
    minute: '2-digit'
  }).format(date);
}

function ExecutionFacts({ snapshot }: { readonly snapshot: ExecutionSnapshot | undefined }) {
  if (!snapshot) return null;
  const requested = snapshot.requestedModel;
  const reported = snapshot.reportedModel;
  return (
    <details className="execution-facts">
      <summary>执行信息</summary>
      <dl>
        <div>
          <dt>请求模型</dt>
          <dd>
            {requested.providerId} / {requested.modelId}
            {requested.variant ? ` · ${requested.variant}` : ''}
          </dd>
        </div>
        <div>
          <dt>实际模型</dt>
          <dd>
            {reported
              ? `${reported.providerId} / ${reported.modelId}${reported.variant ? ` · ${reported.variant}` : ''}`
              : '未核验'}
          </dd>
        </div>
        <div>
          <dt>状态</dt>
          <dd>
            {snapshot.state}
            {snapshot.reasonCode ? ` · ${reasonLabel(snapshot.reasonCode)}` : ''}
          </dd>
        </div>
      </dl>
    </details>
  );
}

function ChatMessages({
  chatId,
  turns,
  role,
  onApprove,
  onEditPending,
  onWithdrawPending,
  pendingBusy,
  approvalBusy,
  executionModels
}: {
  readonly chatId: string;
  readonly turns: readonly ChatTurn[];
  readonly role: RoleSummary | undefined;
  readonly onApprove: (turn: AssistantTurn, decision: 'once' | 'always' | 'reject') => Promise<void>;
  readonly onEditPending: (input: ChatInput, text: string) => Promise<void>;
  readonly onWithdrawPending: (input: ChatInput) => Promise<void>;
  readonly pendingBusy: string | null;
  readonly approvalBusy: boolean;
  readonly executionModels: Readonly<Record<string, ExecutionSnapshot>>;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const memoryRef = useRef(new Map<string, { top: number; stick: boolean }>());
  const [showJump, setShowJump] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  const [editError, setEditError] = useState<string | null>(null);

  const updateJump = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    stickRef.current = distance < 48;
    setShowJump(!stickRef.current);
  }, []);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const saved = memoryRef.current.get(chatId);
    if (saved) {
      element.scrollTop = saved.top;
      stickRef.current = saved.stick;
    } else {
      element.scrollTop = element.scrollHeight;
      stickRef.current = true;
    }
    updateJump();
    return () => {
      memoryRef.current.set(chatId, {
        top: element.scrollTop,
        stick: stickRef.current
      });
    };
  }, [chatId, updateJump]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    if (stickRef.current) {
      element.scrollTop = element.scrollHeight;
    }
    updateJump();
  }, [turns, updateJump]);

  const jump = () => {
    const element = scrollRef.current;
    if (!element) return;
    element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' });
    stickRef.current = true;
    setShowJump(false);
  };

  return (
    <div className="messages-wrap">
      <div className="messages" ref={scrollRef} onScroll={updateJump}>
        {turns.length === 0 ? (
          <div className="chat-welcome">
            <span className="chat-welcome__avatar" aria-hidden="true">
              {role?.name.trim().charAt(0) || 'A'}
            </span>
            <h2>和 {role?.name ?? '这个角色'} 开始</h2>
            <p>{role?.description || '在这个聊天中发送第一条消息。'}</p>
            <p className="muted">第一条消息发送前不会启动模型。</p>
          </div>
        ) : null}

        {turns.map((turn) => {
          const assistant = turn.assistant;
          const pending = turn.input.status === 'pending';
          return (
            <div className="turn-group" key={turn.input.inputId}>
              <article className="turn turn--user" aria-label="用户消息">
                <div className="turn__bubble">
                  {editingId === turn.input.inputId ? (
                    <div className="pending-editor">
                      <textarea
                        value={editText}
                        onChange={(event) => setEditText(event.target.value)}
                        rows={3}
                        aria-label="编辑排队中的消息"
                      />
                      <div className="pending-editor__actions">
                        <button
                          type="button"
                          className="quiet-button"
                          onClick={() => {
                            setEditingId(null);
                            setEditError(null);
                          }}
                          disabled={pendingBusy === turn.input.inputId}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className="primary-button"
                          disabled={pendingBusy === turn.input.inputId || editText.trim() === ''}
                          onClick={async () => {
                            setEditError(null);
                            try {
                              await onEditPending(turn.input, editText);
                              setEditingId(null);
                            } catch (error) {
                              setEditError(errorMessage(error));
                            }
                          }}
                        >
                          保存
                        </button>
                      </div>
                      {editError ? (
                        <p className="form-error" role="alert">
                          {editError}
                        </p>
                      ) : null}
                    </div>
                  ) : (
                    <p className="user-text">{turn.input.text}</p>
                  )}
                  <div className="turn__meta">
                    <span className={`status-pill status-${turn.input.status}`}>
                      {turn.input.kind === 'directory_command' ? '目录命令' : statusLabel(turn.input)}
                    </span>
                    {turn.input.kind === 'directory_command' ? (
                      <span className="turn__note">`/cd` 尚未开放，已保留输入</span>
                    ) : null}
                    {reasonLabel(turn.input.reasonCode) ? (
                      <span className="turn__note">{reasonLabel(turn.input.reasonCode)}</span>
                    ) : null}
                    <time dateTime={turn.input.createdAt}>{formatTime(turn.input.createdAt)}</time>
                  </div>
                </div>
                {pending ? (
                  <div className="pending-actions">
                    <button
                      type="button"
                      className="quiet-button"
                      onClick={() => {
                        setEditingId(turn.input.inputId);
                        setEditText(turn.input.text);
                        setEditError(null);
                      }}
                      disabled={pendingBusy !== null}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      className="quiet-button"
                      onClick={() => void onWithdrawPending(turn.input)}
                      disabled={pendingBusy !== null}
                    >
                      撤回
                    </button>
                  </div>
                ) : null}
              </article>

              {assistant ? (
                <article className="turn turn--assistant" aria-label="助手回复">
                  <span className="assistant-avatar" aria-hidden="true">
                    {role?.name.trim().charAt(0) || 'A'}
                  </span>
                  <div className="assistant-body">
                    {assistant.fromStreamGap ? (
                      <p className="stream-gap-note">
                        <Check size={13} aria-hidden="true" />
                        已通过核对补全首次回复
                      </p>
                    ) : null}
                    {assistant.text ? (
                      <ChatMarkdown source={assistant.text} />
                    ) : assistant.isRunning ? (
                      <p className="assistant-waiting">
                        <LoaderCircle size={15} className="spin" aria-hidden="true" />
                        正在生成…
                      </p>
                    ) : null}

                    {assistant.reasoning ? (
                      <details className="activity-block">
                        <summary>思考过程</summary>
                        <pre>{assistant.reasoning}</pre>
                      </details>
                    ) : null}

                    {assistant.tools.length > 0 ? (
                      <details className="activity-block">
                        <summary>
                          <Wrench size={14} aria-hidden="true" />
                          工具活动 · {assistant.tools.length}
                        </summary>
                        <ul className="tool-list">
                          {assistant.tools.map((tool) => (
                            <li key={tool.id}>
                              <span>{tool.name}</span>
                              <small>{tool.status}</small>
                            </li>
                          ))}
                        </ul>
                      </details>
                    ) : null}

                    {assistant.approval ? (
                      <div className="approval-card" role="group" aria-label="权限请求">
                        <strong>需要你的授权</strong>
                        <p>当前执行请求权限。请选择如何处理这一条原生请求。</p>
                        <div className="approval-card__actions">
                          <button
                            type="button"
                            className="primary-button"
                            onClick={() => void onApprove(assistant, 'once')}
                            disabled={approvalBusy}
                          >
                            允许一次
                          </button>
                          <button
                            type="button"
                            className="quiet-button"
                            onClick={() => void onApprove(assistant, 'always')}
                            disabled={approvalBusy}
                          >
                            始终允许
                          </button>
                          <button
                            type="button"
                            className="quiet-button"
                            onClick={() => void onApprove(assistant, 'reject')}
                            disabled={approvalBusy}
                          >
                            拒绝
                          </button>
                        </div>
                      </div>
                    ) : null}

                    {assistant.terminalOutcome === 'failed' ? (
                      <p className="assistant-error" role="status">
                        <AlertCircle size={14} aria-hidden="true" />
                        本轮失败；原始输入与执行事实已保留，不会自动重发。
                      </p>
                    ) : null}
                    {assistant.terminalOutcome === 'interrupted' ? (
                      <p className="assistant-note" role="status">
                        本轮已真实停止，队列已暂停。继续队列需要显式操作。
                      </p>
                    ) : null}
                    {assistant.terminalOutcome === 'unknown' ? (
                      <p className="assistant-error" role="status">
                        <AlertCircle size={14} aria-hidden="true" />
                        结果未确认；请核对原执行，不会自动换 ID 重试。
                      </p>
                    ) : null}

                    <div className="assistant-footer">
                      {assistant.text ? (
                        <ChatCopyButton source={assistant.text} kind="reply" />
                      ) : null}
                      {assistant.usage ? (
                        <details className="usage-block">
                          <summary>用量</summary>
                          <pre>{JSON.stringify(assistant.usage, null, 2)}</pre>
                        </details>
                      ) : null}
                      <ExecutionFacts snapshot={executionModels[assistant.executionId]} />
                      <span>{formatTime(turn.input.updatedAt)}</span>
                    </div>
                  </div>
                </article>
              ) : null}
            </div>
          );
        })}

      </div>
      {showJump ? (
        <button type="button" className="jump-latest" onClick={jump}>
          <ChevronDown size={15} aria-hidden="true" />
          到最新
        </button>
      ) : null}
    </div>
  );
}

export function ChatWorkspace({
  chat,
  role,
  configs,
  onChatChanged,
  onArchive
}: ChatWorkspaceProps) {
  const handleChatChanged = useCallback(
    (next: ChatSummary) => {
      onChatChanged(next);
    },
    [onChatChanged]
  );
  const data = useChatData(chat.chatId, chat, handleChatChanged);
  const [draft, setDraft] = useState(() => drafts.get(chat.chatId) ?? '');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const [stopNotice, setStopNotice] = useState<string | null>(null);
  const [resuming, setResuming] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState(data.chat.title);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [pendingBusy, setPendingBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const renameRef = useRef<HTMLInputElement>(null);
  const renameCancelRef = useRef(false);

  const timeline = useMemo(
    () => buildChatTimeline(data.inputs, data.records),
    [data.inputs, data.records]
  );
  const executionIds = useMemo(
    () =>
      [
        ...new Set(
          timeline.turns
            .map((turn) => turn.assistant?.executionId)
            .filter((id): id is string => typeof id === 'string')
        )
      ].sort(),
    [timeline.turns]
  );
  const [executionModels, setExecutionModels] = useState<
    Readonly<Record<string, ExecutionSnapshot>>
  >({});
  useEffect(() => {
    let alive = true;
    void Promise.all(
      executionIds.map((executionId) =>
        chatApi
          .getExecution(executionId)
          .then((snapshot) => [executionId, snapshot] as const)
          .catch(() => null)
      )
    ).then((entries) => {
      if (!alive) return;
      setExecutionModels(
        Object.fromEntries(entries.filter((entry) => entry !== null))
      );
    });
    return () => {
      alive = false;
    };
  }, [executionIds]);

  const currentState = data.chat.currentExecutionState;
  const running =
    data.chat.currentExecutionId !== undefined &&
    currentState !== undefined &&
    ['preparing', 'waiting', 'running'].includes(currentState);
  const unknown = currentState === 'unknown' || timeline.hasUnknown;
  const archived = data.chat.status === 'archived';

  useEffect(() => {
    setRenameDraft(data.chat.title);
  }, [data.chat.title]);

  useEffect(() => {
    if (renaming) {
      renameRef.current?.focus();
      renameRef.current?.select();
    }
  }, [renaming]);

  useEffect(() => {
    const onPointer = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuOpen(false);
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    window.addEventListener('mousedown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  useEffect(() => {
    setDraft(drafts.get(chat.chatId) ?? '');
    setSendError(null);
    setStopNotice(null);
    setActionError(null);
  }, [chat.chatId]);

  const updateDraft = (value: string) => {
    drafts.set(chat.chatId, value);
    setDraft(value);
    if (sendError) setSendError(null);
  };

  const send = async (text: string) => {
    const snapshot = text;
    const inputId = crypto.randomUUID();
    setSending(true);
    setSendError(null);
    setStopNotice(null);
    setActionError(null);
    try {
      const receipt = await chatApi.submitInput(chat.chatId, {
        inputId,
        kind: 'message',
        text: snapshot
      });
      if (receipt.status === 'accepted' || receipt.status === 'duplicate') {
        const nextDraft = draftAfterAck(drafts.get(chat.chatId) ?? '', snapshot);
        if (nextDraft === '') drafts.delete(chat.chatId);
        else drafts.set(chat.chatId, nextDraft);
        setDraft(nextDraft);
        await data.refresh();
      } else {
        setSendError(
          receipt.reasonCode
            ? `消息未受理：${reasonLabel(receipt.reasonCode) ?? receipt.reasonCode}`
            : '消息未受理，输入已保留。'
        );
      }
    } catch (error) {
      setSendError(`发送结果未确认：${errorMessage(error)}。输入已保留，请先核对原聊天。`);
      await data.refresh().catch(() => undefined);
    } finally {
      setSending(false);
    }
  };

  const stop = async () => {
    setStopping(true);
    setStopNotice(null);
    try {
      const receipt = await chatApi.stop(chat.chatId, crypto.randomUUID());
      setStopNotice(
        receipt.status === 'accepted' || receipt.status === 'stopped'
          ? '停止请求已受理，等待真实执行终止。'
          : `停止请求状态：${receipt.status}${receipt.reasonCode ? ` · ${reasonLabel(receipt.reasonCode)}` : ''}`
      );
      await data.refresh();
    } catch (error) {
      setStopNotice(`停止请求未完成：${errorMessage(error)}`);
    } finally {
      setStopping(false);
    }
  };

  const resume = async () => {
    setResuming(true);
    setActionError(null);
    try {
      await chatApi.resume(chat.chatId);
      await data.refresh();
    } catch (error) {
      setActionError(`继续队列失败：${errorMessage(error)}`);
    } finally {
      setResuming(false);
    }
  };

  const reconcile = async () => {
    setReconciling(true);
    setActionError(null);
    try {
      await chatApi.reconcile(chat.chatId);
      await data.refresh();
    } catch (error) {
      setActionError(`核对失败：${errorMessage(error)}`);
    } finally {
      setReconciling(false);
    }
  };

  const commitRename = async () => {
    const title = renameDraft.trim();
    if (title === '' || title === data.chat.title) {
      setRenaming(false);
      setRenameError(null);
      return;
    }
    try {
      const next = await chatApi.renameChat(chat.chatId, {
        expectedRevision: data.chat.revision,
        title
      });
      onChatChanged(next);
      setRenaming(false);
      setRenameError(null);
    } catch (error) {
      setRenameError(`重命名失败：${errorMessage(error)}`);
    }
  };

  const approve = async (
    assistant: AssistantTurn,
    decision: 'once' | 'always' | 'reject'
  ) => {
    if (!assistant.approval) return;
    setApprovalBusy(true);
    setActionError(null);
    try {
      await chatApi.replyApproval(assistant.executionId, assistant.approval.requestId, {
        operationId: crypto.randomUUID(),
        decision
      });
      await data.refresh();
    } catch (error) {
      setActionError(`审批回复失败：${errorMessage(error)}`);
    } finally {
      setApprovalBusy(false);
    }
  };

  const editPending = async (input: ChatInput, text: string) => {
    setPendingBusy(input.inputId);
    try {
      await chatApi.editInput(chat.chatId, input.inputId, {
        expectedRevision: input.revision,
        text
      });
      await data.refresh();
    } finally {
      setPendingBusy(null);
    }
  };

  const withdrawPending = async (input: ChatInput) => {
    setPendingBusy(input.inputId);
    try {
      await chatApi.withdrawInput(chat.chatId, input.inputId, input.revision);
      await data.refresh();
    } catch (error) {
      setActionError(`撤回失败：${errorMessage(error)}`);
    } finally {
      setPendingBusy(null);
    }
  };

  return (
    <section className="chat-workspace" aria-label={data.chat.title}>
      <header className="chat-header">
        <span className="chat-header__avatar" aria-hidden="true">
          {role?.name.trim().charAt(0) || 'A'}
        </span>
        <div className="chat-header__identity">
          {renaming ? (
            <input
              ref={renameRef}
              className="rename-input"
              aria-label="聊天标题"
              value={renameDraft}
              maxLength={200}
              onChange={(event) => {
                setRenameDraft(event.target.value);
                setRenameError(null);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === 'Enter') {
                  event.preventDefault();
                  renameCancelRef.current = false;
                  void commitRename();
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  renameCancelRef.current = true;
                  setRenameDraft(data.chat.title);
                  setRenameError(null);
                  setRenaming(false);
                }
              }}
              onBlur={() => {
                if (renameCancelRef.current) {
                  renameCancelRef.current = false;
                  return;
                }
                if (!renameError) void commitRename();
              }}
            />
          ) : (
            <button
              type="button"
              className="chat-header__title"
              title="重命名聊天"
              onClick={() => {
                setRenaming(true);
                setRenameDraft(data.chat.title);
              }}
            >
              {data.chat.title}
            </button>
          )}
          <p className="chat-header__meta">
            <span>{role?.name ?? '未识别角色'}</span>
            <span>{modelLabel(data.chat, role)}</span>
            <span>{data.chat.directory ?? '未关联项目目录'}</span>
          </p>
          {renameError ? (
            <p className="chat-header__error" role="alert">
              {renameError}
            </p>
          ) : null}
        </div>
        <div className="chat-header__menu" ref={menuRef}>
          <button
            type="button"
            className="icon-button"
            aria-label="聊天菜单"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title="聊天菜单"
            onClick={() => setMenuOpen((open) => !open)}
          >
            <MoreHorizontal size={18} aria-hidden="true" />
          </button>
          {menuOpen ? (
            <div className="chat-menu" role="menu">
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  setRenaming(true);
                }}
              >
                <SquarePen size={15} aria-hidden="true" />
                重命名
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  setSettingsOpen(true);
                }}
              >
                <Settings2 size={15} aria-hidden="true" />
                本轮设置
              </button>
              {unknown ? (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    void reconcile();
                  }}
                >
                  <RotateCcw size={15} aria-hidden="true" />
                  核对原执行
                </button>
              ) : null}
              <div className="chat-menu__separator" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  void onArchive(data.chat).catch((error: unknown) => {
                    setActionError(`归档失败：${errorMessage(error)}`);
                  });
                }}
              >
                <Trash2 size={15} aria-hidden="true" />
                归档聊天
              </button>
            </div>
          ) : null}
        </div>
      </header>

      <div className="chat-notices">
        {data.error ? (
          <div className="notice notice-error" role="alert">
            <AlertCircle size={15} aria-hidden="true" />
            <span>{data.error}</span>
            <button type="button" className="quiet-button" onClick={() => void data.refresh()}>
              重试
            </button>
          </div>
        ) : null}
        {data.chat.queuePaused ? (
          <div className="notice notice-warn" role="status">
            <Pause size={15} aria-hidden="true" />
            <span>
              队列已暂停
              {timeline.pausedReason ? ` · ${reasonLabel(timeline.pausedReason)}` : ''}
            </span>
            <button
              type="button"
              className="quiet-button"
              onClick={() => void resume()}
              disabled={resuming || archived}
            >
              {resuming ? '继续中…' : '继续队列'}
            </button>
          </div>
        ) : null}
        {unknown ? (
          <div className="notice notice-warn" role="status">
            <AlertCircle size={15} aria-hidden="true" />
            <span>上一轮结果未确认；只核对原输入与执行，不会自动重发。</span>
            <button
              type="button"
              className="quiet-button"
              onClick={() => void reconcile()}
              disabled={reconciling}
            >
              {reconciling ? '核对中…' : '核对原执行'}
            </button>
          </div>
        ) : null}
        {stopNotice ? (
          <p className="chat-action-note" role="status">
            {stopNotice}
          </p>
        ) : null}
        {actionError ? (
          <p className="chat-action-note chat-action-note--error" role="alert">
            {actionError}
          </p>
        ) : null}
      </div>

      <ChatMessages
        chatId={chat.chatId}
        turns={timeline.turns}
        role={role}
        onApprove={approve}
        onEditPending={editPending}
        onWithdrawPending={withdrawPending}
        pendingBusy={pendingBusy}
        approvalBusy={approvalBusy}
        executionModels={executionModels}
      />

      <ChatComposer
        value={draft}
        onChange={updateDraft}
        onSend={send}
        onStop={stop}
        sending={sending}
        stopping={stopping}
        running={running}
        disabled={archived}
        error={sendError}
        roleName={role?.name ?? '这个角色'}
      />

      {settingsOpen ? (
        <ChatSettingsDialog
          chat={data.chat}
          role={role}
          configs={configs}
          onClose={() => setSettingsOpen(false)}
          onSaved={onChatChanged}
        />
      ) : null}
    </section>
  );
}

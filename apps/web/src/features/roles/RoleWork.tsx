import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, RefreshCw, Search } from 'lucide-react';

import type { ChatInput, ChatSummary, RoleSummary } from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';
import { statusLabel } from '../config/format.js';
import { EmptyState, ErrorNotice, LoadingState } from '../config/layout.js';

interface RoleWorkProps {
  readonly role: RoleSummary;
  readonly chats: readonly ChatSummary[];
  readonly onOpenChat: (chatId: string) => void;
}

interface ChatInputs {
  readonly inputs?: readonly ChatInput[];
  readonly error?: string;
}

type WorkStage = 'pending' | 'running' | 'attention' | 'ended' | 'unknown' | 'idle';

const STAGES: readonly { readonly key: WorkStage; readonly label: string; readonly hint: string }[] = [
  { key: 'pending', label: '待处理', hint: '已受理或排队、尚未开始的输入' },
  { key: 'running', label: '进行中', hint: '准备中或正在执行' },
  { key: 'attention', label: '需要处理', hint: '等待审批或用户决定' },
  { key: 'ended', label: '已结束', hint: '公开执行终态' },
  { key: 'unknown', label: '结果未确认', hint: '需要核对原执行，不会自动重发' },
  { key: 'idle', label: '空闲', hint: '已读取但没有进行中的输入或执行' }
];

const INPUT_PAGE_SIZE = 200;

async function readAllInputs(chatId: string): Promise<readonly ChatInput[]> {
  const all: ChatInput[] = [];
  const seen = new Set<string>();
  let afterOrder = 0;
  for (;;) {
    const page = await chatApi.listInputs(chatId, afterOrder, INPUT_PAGE_SIZE);
    for (const input of page) {
      if (seen.has(input.inputId)) continue;
      seen.add(input.inputId);
      all.push(input);
    }
    if (page.length < INPUT_PAGE_SIZE) break;
    const last = page[page.length - 1];
    if (last === undefined || last.queueOrder <= afterOrder) break;
    afterOrder = last.queueOrder;
  }
  return all;
}

function stageOf(
  chat: ChatSummary,
  inputs: readonly ChatInput[] | undefined,
  loaded: boolean,
  readError: string | undefined
): WorkStage | null {
  const state = chat.currentExecutionState;
  if (state === 'preparing' || state === 'running') return 'running';
  if (state === 'waiting') return 'attention';
  if (state === 'succeeded' || state === 'failed' || state === 'interrupted') return 'ended';
  if (state === 'unknown') return 'unknown';
  if (!loaded) return null;
  if (readError !== undefined) return 'unknown';
  if (inputs === undefined || inputs.length === 0) return 'idle';
  if (inputs.some((input) => input.status === 'pending' || input.status === 'accepted')) return 'pending';
  if (inputs.some((input) => input.status === 'preparing' || input.status === 'running' || input.status === 'waiting')) {
    return 'running';
  }
  return 'ended';
}

export function RoleWork({ role, chats, onOpenChat }: RoleWorkProps) {
  const [byChat, setByChat] = useState<Readonly<Record<string, ChatInputs>>>({});
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState('');
  const [collapsed, setCollapsed] = useState<ReadonlySet<WorkStage>>(new Set());

  useEffect(() => {
    if (chats.length === 0) return;
    let cancelled = false;
    setLoading(true);
    void Promise.all(
      chats.map(async (chat) => {
        try {
          const inputs = await readAllInputs(chat.chatId);
          return [chat.chatId, { inputs }] as const;
        } catch (inputError) {
          return [
            chat.chatId,
            { error: inputError instanceof Error ? inputError.message : String(inputError) }
          ] as const;
        }
      })
    ).then((entries) => {
      if (cancelled) return;
      setByChat(Object.fromEntries(entries));
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [chats]);

  const rows = useMemo(
    () =>
      chats.map((chat) => {
        const entry = byChat[chat.chatId];
        const inputs = entry?.inputs;
        const latest = inputs?.slice().sort((left, right) => right.queueOrder - left.queueOrder)[0];
        return {
          chat,
          entry,
          latest,
          stage: stageOf(chat, inputs, entry !== undefined, entry?.error),
          pending: inputs?.filter((input) => input.status === 'pending' || input.status === 'accepted').length ?? 0
        };
      }),
    [byChat, chats]
  );

  const query = search.trim().toLocaleLowerCase();
  const visible = query === ''
    ? rows
    : rows.filter(
        (row) =>
          row.chat.title.toLocaleLowerCase().includes(query) ||
          row.latest?.text.toLocaleLowerCase().includes(query)
      );

  const readErrors = rows.filter((row) => row.entry?.error !== undefined);

  return (
    <div className="role-work" aria-label={`${role.name || '角色'}的工作`}>
      <div className="role-work__toolbar">
        <label className="config-search">
          <Search size={14} aria-hidden="true" />
          <input
            type="search"
            aria-label="搜索角色工作"
            placeholder="搜索聊天标题或最新输入…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <span className="config-result-count" role="status">
          {loading ? '正在读取公开输入…' : `${visible.length} / ${chats.length} 个聊天`}
        </span>
      </div>

      {chats.length === 0 ? (
        <EmptyState
          title="还没有工作记录"
          description="这个角色还没有聊天。阶段结构保持可见，但不会生成虚构任务或统计。"
        />
      ) : null}

      {readErrors.length > 0 ? (
        <ErrorNotice
          message={`${readErrors.length} 个聊天的公开输入读取失败；其余阶段仍按已读取事实显示。`}
        />
      ) : null}

      {loading && rows.some((row) => row.stage === null) ? (
        <LoadingState label="正在读取工作状态…" />
      ) : null}

      {query !== '' && visible.length === 0 && !loading ? (
        <EmptyState
          title="没有匹配的工作"
          description={`没有聊天或输入匹配 “${search.trim()}”。`}
          action={
            <button type="button" className="quiet-button" onClick={() => setSearch('')}>
              清除搜索
            </button>
          }
        />
      ) : null}

      {query === '' || visible.length > 0 ? (
        <div className="role-work__stages">
          {STAGES.map((stage) => {
            const entries = visible.filter((row) => row.stage === stage.key);
            const isCollapsed = collapsed.has(stage.key);
            return (
              <section className="work-stage" key={stage.key} aria-labelledby={`work-${stage.key}`}>
                <header className="work-stage__header">
                  <button
                    type="button"
                    className="work-stage__toggle"
                    aria-label={`${isCollapsed ? '展开' : '折叠'}${stage.label}`}
                    aria-expanded={!isCollapsed}
                    aria-controls={`work-${stage.key}-content`}
                    onClick={() => {
                      setCollapsed((current) => {
                        const next = new Set(current);
                        if (next.has(stage.key)) next.delete(stage.key);
                        else next.add(stage.key);
                        return next;
                      });
                    }}
                  >
                    {isCollapsed ? (
                      <ChevronRight size={14} aria-hidden="true" />
                    ) : (
                      <ChevronDown size={14} aria-hidden="true" />
                    )}
                    <h2 id={`work-${stage.key}`}>{stage.label}</h2>
                    <span>{entries.length}</span>
                  </button>
                  <small>{stage.hint}</small>
                </header>
                {!isCollapsed ? (
                  <div id={`work-${stage.key}-content`}>
                    {entries.length === 0 ? (
                      <p className="work-stage__empty" role="status">
                        暂无{stage.label}的工作
                      </p>
                    ) : (
                      <ul className="work-stage__list">
                        {entries.map((row) => (
                          <li key={row.chat.chatId}>
                            <button
                              type="button"
                              className="work-row"
                              onClick={() => onOpenChat(row.chat.chatId)}
                            >
                              <span className="work-row__body">
                                <strong>{row.chat.title}</strong>
                                <span>
                                  {row.entry?.error
                                    ? '输入读取失败，状态以聊天为准'
                                    : row.latest
                                      ? `${statusLabel(row.latest.status)} · ${row.latest.text.slice(0, 96)}${row.latest.text.length > 96 ? '…' : ''}`
                                      : '没有已读取的输入'}
                                </span>
                              </span>
                              <span className="work-row__meta">
                                {row.pending > 0 ? <span>待处理 {row.pending}</span> : null}
                                {row.chat.currentExecutionState ? (
                                  <span>{statusLabel(row.chat.currentExecutionState)}</span>
                                ) : null}
                                <time dateTime={row.chat.updatedAt}>
                                  {new Date(row.chat.updatedAt).toLocaleDateString()}
                                </time>
                                <ChevronRight size={14} aria-hidden="true" />
                              </span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ) : null}
              </section>
            );
          })}
        </div>
      ) : null}

      <p className="config-footnote">
        <RefreshCw size={13} aria-hidden="true" />
        工作视图只读公开 chat/inputs/execution，按 roleId 归属；不会创建聊天、重发输入或改写执行。
      </p>
    </div>
  );
}

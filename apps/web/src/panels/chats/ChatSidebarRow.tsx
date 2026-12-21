import * as React from 'react';
import {
  Archive,
  GitBranch,
  Pin,
  PinOff,
  RotateCcw,
  Square,
  Trash2
} from 'lucide-react';
import {
  useContextMenuTarget,
  type ContextMenuItem
} from '../../shared/context-menu';
import { shortPath } from '../../shared/format';
import type { ChatSummary } from '../../shared/types';
import { RuntimeBadge } from '../../shared/ui';

export interface ChatSidebarRowProps {
  readonly chat: ChatSummary;
  readonly selected: boolean;
  readonly depth: number;
  readonly hasChildren?: boolean;
  readonly collapsed?: boolean;
  readonly onToggleCollapse?: () => void;
  readonly renaming: boolean;
  readonly renameDraft: string;
  readonly onRenameDraftChange: (value: string) => void;
  readonly onStartRename: () => void;
  readonly onCommitRename: () => void;
  readonly onCancelRename: () => void;
  readonly onSelect: (chat: ChatSummary) => void;
  readonly onTogglePin: (chat: ChatSummary) => void;
  readonly onToggleArchive: (chat: ChatSummary) => void;
  readonly onInterrupt: (chat: ChatSummary) => void;
  readonly onDelete: (chat: ChatSummary) => void;
  readonly onMarkUnread: (chat: ChatSummary) => void;
  readonly onRename: (chat: ChatSummary, title: string) => Promise<void> | void;
}

export function ChatSidebarRow(props: ChatSidebarRowProps): React.ReactElement {
  const { chat } = props;
  const composingRef = React.useRef(false);
  const savedRef = React.useRef(false);

  const menuItems: ContextMenuItem[] = [
    {
      id: 'pin',
      label: chat.pinned ? '取消置顶' : '置顶对话',
      icon: chat.pinned ? <PinOff size={13} /> : <Pin size={13} />,
      onSelect: () => props.onTogglePin(chat)
    },
    ...(!chat.archived
      ? [
          {
            id: 'unread',
            label: '标为未读',
            onSelect: () => props.onMarkUnread(chat)
          } satisfies ContextMenuItem
        ]
      : []),
    {
      id: 'rename',
      label: '重命名',
      onSelect: () => props.onStartRename()
    },
    ...(chat.running
      ? [
          {
            id: 'stop',
            label: '⏹ 停止运行',
            onSelect: () => props.onInterrupt(chat)
          } satisfies ContextMenuItem
        ]
      : []),
    {
      id: 'archive',
      label: chat.archived ? '恢复会话' : '归档会话',
      separatorBefore: true,
      onSelect: () => props.onToggleArchive(chat)
    },
    {
      id: 'delete',
      label: '删除会话',
      danger: true,
      onSelect: () => props.onDelete(chat)
    }
  ];
  const contextHandlers = useContextMenuTarget(menuItems, '会话操作菜单');

  const commitRename = (): void => {
    if (savedRef.current) return;
    savedRef.current = true;
    props.onCommitRename();
  };

  const isUnread = Boolean(chat.unreadCompletedAt) && !chat.archived && !chat.running;

  return (
    <div
      className={`shelf-item chat-sidebar-row ${props.selected ? 'active' : ''} ${
        chat.unreadCompletedAt ? 'has-unread' : ''
      }`}
      data-chat-id={chat.id}
      data-depth={props.depth}
      style={{
        marginLeft: Math.min(props.depth, 4) * 12,
        borderLeft: props.depth > 0 ? '2px solid var(--edge)' : undefined
      }}
      {...contextHandlers}
    >
      {props.depth > 0 ? (
        <span className="tree-branch-guide small muted mono" aria-hidden="true">
          └─
        </span>
      ) : null}
      {props.hasChildren ? (
        <button
          type="button"
          className="icon-btn tree-collapse-btn"
          aria-label={props.collapsed ? '展开子会话' : '折叠子会话'}
          aria-expanded={!props.collapsed}
          onClick={(event) => {
            event.stopPropagation();
            props.onToggleCollapse?.();
          }}
        >
          {props.collapsed ? '▸' : '▾'}
        </button>
      ) : null}
      <div className="shelf-item-main-wrap grow">
        {props.renaming ? (
          <input
            className="input inline-rename-input"
            aria-label="重命名对话"
            value={props.renameDraft}
            autoFocus
            onChange={(event) => props.onRenameDraftChange(event.target.value)}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onKeyDown={(event) => {
              if (composingRef.current) return;
              if (event.key === 'Enter') {
                event.preventDefault();
                commitRename();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                savedRef.current = true;
                props.onCancelRename();
              }
            }}
            onBlur={() => {
              if (!composingRef.current) commitRename();
            }}
          />
        ) : (
          <button
            type="button"
            className="shelf-item-main shelf-item-button"
            onClick={() => props.onSelect(chat)}
            onDoubleClick={(event) => {
              event.preventDefault();
              props.onStartRename();
            }}
          >
            <span className="shelf-item-title">
              {chat.running ? (
                <span className="running-breath-dot" aria-label="运行中" title="运行中" />
              ) : null}
              {isUnread ? (
                <span
                  className="unread-dot"
                  data-testid="unread-dot"
                  aria-label="未读完成"
                  title="后台执行完成未读"
                />
              ) : null}
              <span className="truncate">{chat.title || '未命名对话'}</span>
              {chat.pinned ? <Pin size={12} aria-label="已置顶" /> : null}
            </span>
            <span className="shelf-item-sub">
              <span className={`badge-dot ${chat.running ? 'warn' : 'ok'}`} />
              <span>{chat.running ? '运行中' : '空闲'}</span>
              <RuntimeBadge runtimeId={chat.runtimeId} model={chat.model} />
              {chat.branch ? (
                <span className="chip sidebar-branch-chip" title={chat.worktreePath ?? chat.branch}>
                  <GitBranch size={10} aria-hidden="true" />
                  {chat.branch}
                </span>
              ) : null}
            </span>
            {chat.cwd ? (
              <span className="small muted mono truncate">{shortPath(chat.cwd, 34)}</span>
            ) : (
              <span className="small muted">日常对话</span>
            )}
          </button>
        )}
      </div>
      {!props.renaming ? (
        <div className="shelf-item-actions chat-row-actions">
          {chat.archived ? (
            <>
              <button
                type="button"
                className="icon-btn"
                aria-label="恢复对话"
                title="恢复对话"
                onClick={(event) => {
                  event.stopPropagation();
                  props.onToggleArchive(chat);
                }}
              >
                <RotateCcw size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label="彻底删除对话"
                title="彻底删除对话"
                onClick={(event) => {
                  event.stopPropagation();
                  props.onDelete(chat);
                }}
              >
                <Trash2 size={13} aria-hidden="true" />
              </button>
            </>
          ) : chat.running ? (
            <button
              type="button"
              className="btn ghost sm stop-inline-btn"
              aria-label="停止对话"
              title="停止运行中的对话"
              onClick={(event) => {
                event.stopPropagation();
                props.onInterrupt(chat);
              }}
            >
              <Square size={11} aria-hidden="true" />
              ⏹ 停止
            </button>
          ) : (
            <button
              type="button"
              className="icon-btn archive-inline-btn"
              aria-label="归档对话"
              title="归档对话"
              onClick={(event) => {
                event.stopPropagation();
                props.onToggleArchive(chat);
              }}
            >
              <Archive size={13} aria-hidden="true" />
            </button>
          )}
        </div>
      ) : null}
    </div>
  );
}


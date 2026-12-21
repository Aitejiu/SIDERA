import * as React from 'react';
import {
  Archive,
  Download,
  FileText,
  Folder,
  GitBranch,
  MoreHorizontal,
  Pin,
  PinOff,
  RefreshCw,
  Share2,
  Terminal,
  X
} from 'lucide-react';
import { shortPath } from '../../shared/format';
import type { ChatDetailResponse, ChatSummary } from '../../shared/types';
import { RuntimeBadge } from '../../shared/ui';

export interface ChatHeaderBarProps {
  readonly chat: ChatSummary;
  readonly detail: ChatDetailResponse | null;
  readonly parentChat: ChatSummary | null;
  readonly childChats: readonly ChatSummary[];
  readonly titleDraft: string;
  readonly onTitleChange: (value: string) => void;
  readonly onSaveTitle: () => void;
  readonly onSelectChat: (chatId: string) => void;
  readonly onBackMobile: () => void;
  readonly running: boolean;
  readonly handoffPill: string | null;
  readonly onDismissHandoff: () => void;
  readonly onOpenShare: () => void;
  readonly onOpenShareReader: () => void;
  readonly onToggleTerminal: () => void;
  readonly terminalVisible: boolean;
  readonly terminalActive: boolean;
  readonly terminalEnabled: boolean;
  readonly changedFileCount: number;
  readonly additions: number;
  readonly deletions: number;
  readonly onOpenChanges: () => void;
  readonly onToggleDrawer: () => void;
  readonly drawerOpen: boolean;
  readonly onExportMarkdown: () => void;
  readonly onOpenTrace: (turnNumber?: number) => void;
  readonly onTogglePin: () => void;
  readonly onToggleArchive: () => void;
  readonly onSwitchRuntime: () => void;
}

function projectNameOf(chat: ChatSummary): string {
  if (chat.unbound === true) return '日常对话';
  const source = chat.repoRoot ?? chat.worktreePath ?? chat.cwd;
  if (!source) return '日常对话';
  const cleaned = source.replace(/\/+$/, '');
  return cleaned.split('/').pop() || cleaned;
}

export function ChatHeaderBar(props: ChatHeaderBarProps): React.ReactElement {
  const [childOpen, setChildOpen] = React.useState(false);
  const [menuOpen, setMenuOpen] = React.useState(false);
  const menuRef = React.useRef<HTMLDivElement | null>(null);
  const { chat } = props;

  React.useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  return (
    <header className="chat-header chat-lineage-header">
      <div className="chat-lineage-main">
        <button
          type="button"
          className="btn ghost sm mobile-back"
          onClick={props.onBackMobile}
        >
          ‹ 返回
        </button>
        <div className="chat-lineage-crumbs grow">
          <span className="lineage-project" title={chat.repoRoot ?? chat.cwd ?? undefined}>
            {projectNameOf(chat)}
          </span>
          {props.parentChat ? (
            <>
              <span className="lineage-sep" aria-hidden="true">/</span>
              <button
                type="button"
                className="lineage-parent-btn"
                title={`返回父会话：${props.parentChat.title}`}
                onClick={() => props.onSelectChat(props.parentChat!.id)}
              >
                {props.parentChat.title || '父会话'}
              </button>
            </>
          ) : null}
          <span className="lineage-sep" aria-hidden="true">/</span>
          <input
            className="chat-title-input lineage-title-input"
            aria-label="对话标题"
            value={props.titleDraft}
            onChange={(event) => props.onTitleChange(event.target.value)}
            onBlur={() => props.onSaveTitle()}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                props.onSaveTitle();
              }
              if (event.key === 'Escape') {
                props.onTitleChange(chat.title);
              }
            }}
          />
          {chat.branch ? (
            <span className="chip accent branch-capsule" title={chat.worktreePath ?? chat.branch}>
              <GitBranch size={11} aria-hidden="true" />🌿 {chat.branch}
            </span>
          ) : null}
        </div>
        <div className="detail-actions chat-header-actions">
          <button
            type="button"
            className="btn ghost sm"
            aria-label="分享"
            title="分享对话"
            onClick={props.onOpenShare}
          >
            <Share2 size={13} aria-hidden="true" />
            分享
          </button>
          {props.terminalEnabled ? (
            <button
              type="button"
              className={`btn ghost sm chat-terminal-toggle ${
                props.terminalVisible ? 'active' : ''
              }`}
              aria-label="工作区终端"
              aria-pressed={props.terminalVisible}
              title="工作区交互终端 (Ctrl+`)"
              onClick={props.onToggleTerminal}
            >
              <Terminal size={13} aria-hidden="true" />
              <span className="mono">&gt;_</span>
              {props.terminalActive ? (
                <span className="terminal-active-dot" aria-label="终端运行中" />
              ) : null}
            </button>
          ) : null}
          <button
            type="button"
            className="btn ghost sm changes-badge-btn"
            aria-label="查看变更"
            title="Git 变更统计"
            onClick={props.onOpenChanges}
          >
            ± 变更{props.changedFileCount > 0 ? ` +${props.additions} -${props.deletions}` : ' 0'}
          </button>
          <button
            type="button"
            className="btn ghost sm"
            aria-label="文件"
            aria-pressed={props.drawerOpen}
            title="工作区文件抽屉"
            onClick={props.onToggleDrawer}
          >
            <Folder size={13} aria-hidden="true" />
            文件
          </button>
          <button
            type="button"
            className="btn ghost sm"
            aria-label="切换运行时"
            title="切换运行时（保留历史与轮次）"
            disabled={!props.detail || props.running}
            onClick={props.onSwitchRuntime}
          >
            <RefreshCw size={13} aria-hidden="true" />
          </button>
          {props.childChats.length > 0 ? (
            <div className="child-chat-jump">
              <button
                type="button"
                className="btn ghost sm"
                aria-expanded={childOpen}
                onClick={() => setChildOpen((previous) => !previous)}
              >
                🔀 子任务 {props.childChats.length}
              </button>
              {childOpen ? (
                <div className="child-chat-popover" role="menu" aria-label="子任务会话">
                  {props.childChats.map((child) => (
                    <button
                      key={child.id}
                      type="button"
                      role="menuitem"
                      className="child-chat-item"
                      onClick={() => {
                        setChildOpen(false);
                        props.onSelectChat(child.id);
                      }}
                    >
                      <span className="truncate">{child.title || child.id}</span>
                      {child.branch ? <span className="small muted">🌿 {child.branch}</span> : null}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
          <div className="header-more-menu" ref={menuRef}>
            <button
              type="button"
              className="icon-btn"
              aria-label="更多对话操作"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((previous) => !previous)}
            >
              <MoreHorizontal size={15} aria-hidden="true" />
            </button>
            {menuOpen ? (
              <div className="header-more-popover" role="menu" aria-label="对话操作菜单">
                <button
                  type="button"
                  role="menuitem"
                  className="context-menu-item"
                  onClick={() => {
                    setMenuOpen(false);
                    props.onExportMarkdown();
                  }}
                >
                  <Download size={13} aria-hidden="true" />
                  导出 Markdown
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="context-menu-item"
                  onClick={() => {
                    setMenuOpen(false);
                    props.onOpenTrace();
                  }}
                >
                  查看全量 Trace 轨迹
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="context-menu-item"
                  onClick={() => {
                    setMenuOpen(false);
                    props.onOpenShareReader();
                  }}
                >
                  分享阅读检索
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="context-menu-item"
                  onClick={() => {
                    setMenuOpen(false);
                    props.onTogglePin();
                  }}
                >
                  {chat.pinned ? <PinOff size={13} aria-hidden="true" /> : <Pin size={13} aria-hidden="true" />}
                  {chat.pinned ? '取消置顶' : '置顶'}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="context-menu-item"
                  onClick={() => {
                    setMenuOpen(false);
                    props.onToggleArchive();
                  }}
                >
                  <Archive size={13} aria-hidden="true" />
                  {chat.archived ? '取消归档' : '归档'}
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </div>
      <div className="chat-lineage-sub row wrap">
        {props.detail ? (
          <RuntimeBadge
            runtimeId={props.detail.state.runtimeId}
            model={props.detail.state.model}
          />
        ) : null}
        {props.detail ? <span className="chip">第 {props.detail.state.turnCount} 轮</span> : null}
        {props.detail?.state.profileId ? (
          <span className="chip">角色 {props.detail.state.profileId}</span>
        ) : null}
        {props.running ? (
          <span className="chip warn">运行中</span>
        ) : (
          <span className="chip ok">空闲</span>
        )}
        <span className="small muted mono truncate" title={chat.cwd ?? undefined}>
          {chat.cwd ? shortPath(chat.cwd, 52) : '未绑定工作目录'}
        </span>
        <span className="small muted">第 {chat.turnCount} 轮</span>
        <FileText size={12} aria-hidden="true" />
      </div>
      {props.handoffPill ? (
        <div className="handoff-pill" role="status">
          <span className="grow">{props.handoffPill}</span>
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭交接提示"
            onClick={props.onDismissHandoff}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      ) : null}
    </header>
  );
}

import { FileDiff, FolderTree, GitBranch, PanelRightOpen, TerminalSquare } from 'lucide-react';

import type { WorkspaceDrawerTab } from './ChatWorkspaceDrawer.js';

export interface ChatRightMiniRailProps {
  readonly activeTab: WorkspaceDrawerTab;
  readonly changedFilesCount: number;
  readonly hasActiveTerminals: boolean;
  readonly onExpand: () => void;
  readonly onOpenTab: (tab: WorkspaceDrawerTab) => void;
}

export function ChatRightMiniRail({
  activeTab,
  changedFilesCount,
  hasActiveTerminals,
  onExpand,
  onOpenTab
}: ChatRightMiniRailProps) {
  const badgeText =
    changedFilesCount > 99 ? '99+' : changedFilesCount > 0 ? String(changedFilesCount) : null;

  return (
    <aside className="chat-right-mini-rail" aria-label="工作区工具缩略栏">
      <div className="chat-right-mini-rail__top">
        <button
          type="button"
          className="chat-mini-rail__btn"
          aria-label="展开工作区面板"
          title="展开工作区面板"
          onClick={onExpand}
        >
          <PanelRightOpen size={15} aria-hidden="true" />
        </button>
      </div>

      <div className="chat-mini-rail__divider" aria-hidden="true" />

      <div className="chat-right-mini-rail__tools">
        <button
          type="button"
          className={`chat-mini-rail__btn${activeTab === 'tree' ? ' is-remembered' : ''}`}
          aria-label="打开工作区文件面板"
          title="工作区文件"
          onClick={() => onOpenTab('tree')}
        >
          <FolderTree size={15} aria-hidden="true" />
        </button>

        <button
          type="button"
          className={`chat-mini-rail__btn${activeTab === 'git' ? ' is-remembered' : ''}`}
          aria-label="打开 Git 变更面板"
          title={changedFilesCount > 0 ? `Git 变更（${changedFilesCount} 项）` : 'Git 变更'}
          onClick={() => onOpenTab('git')}
        >
          <GitBranch size={15} aria-hidden="true" />
          {badgeText !== null ? (
            <span className="chat-right-mini-rail__badge tabular-nums" aria-hidden="true">
              {badgeText}
            </span>
          ) : null}
        </button>

        <button
          type="button"
          className={`chat-mini-rail__btn${activeTab === 'terminal' ? ' is-remembered' : ''}`}
          aria-label="打开项目终端面板"
          title={hasActiveTerminals ? '项目终端（有活跃终端）' : '项目终端'}
          onClick={() => onOpenTab('terminal')}
        >
          <TerminalSquare size={15} aria-hidden="true" />
          {hasActiveTerminals ? (
            <span className="chat-right-mini-rail__dot" aria-hidden="true" />
          ) : null}
        </button>
        <button
          type="button"
          className={`chat-mini-rail__btn${activeTab === 'diff' ? ' is-remembered' : ''}`}
          aria-label="打开变更对比面板"
          title="变更对比"
          onClick={() => onOpenTab('diff')}
        >
          <FileDiff size={15} aria-hidden="true" />
        </button>
      </div>
    </aside>
  );
}

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  FolderGit2,
  GitBranch,
  Link2,
  Plus,
  RefreshCw,
  X
} from 'lucide-react';

import { chatApi } from '../../shared/api/client.js';
import { ChatCopyButton } from './ChatCopyButton.js';
import type {
  ChatProjectRef,
  ChatWorkspaceChangedFile,
  ChatWorkspaceGitFileStatus,
  ChatWorkspaceSummary,
  ChatWorkspaceTreeEntry
} from './types.js';

interface ChatWorkspaceDrawerProps {
  readonly chatId: string;
  readonly chatDirectory: string | undefined;
  readonly workspaceSummary: ChatWorkspaceSummary | null;
  readonly summaryState: 'idle' | 'loading' | 'ready' | 'error';
  readonly summaryError: string | null;
  readonly open: boolean;
  readonly isOverlay?: boolean;
  readonly activeTab: 'tree' | 'git';
  readonly onTabChange: (tab: 'tree' | 'git') => void;
  readonly onRefresh: () => void;
  readonly refreshToken: number;
  readonly projectRefs: readonly ChatProjectRef[];
  readonly onInsertPath: (relativePath: string) => void;
  readonly onAddProjectRef: (relativePath: string) => void;
  readonly onClose: (restoreFocus?: boolean) => void;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = container.querySelectorAll<HTMLElement>(
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
  );
  return [...candidates].filter((el) => {
    const style = window.getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  });
}

interface TreeDirectoryState {
  readonly status: 'loading' | 'ready' | 'error';
  readonly entries: readonly ChatWorkspaceTreeEntry[];
  readonly totalEntries: number;
  readonly truncated: boolean;
  readonly error?: string;
}

function gitStatusCodeLabel(status: ChatWorkspaceGitFileStatus): string {
  switch (status) {
    case 'modified':
      return 'M';
    case 'added':
      return 'A';
    case 'deleted':
      return 'D';
    case 'renamed':
      return 'R';
    case 'untracked':
      return '?';
    case 'conflicted':
      return '!';
  }
}

function canInsertWorkspacePath(relativePath: string): boolean {
  return (
    relativePath.length > 0 &&
    !relativePath.includes('\\') &&
    !relativePath.includes('\n') &&
    !relativePath.includes('\r') &&
    !relativePath.includes('\0')
  );
}

function formatByteSize(bytes: number | null): string {
  if (bytes === null) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function gitBranchLabel(summary: ChatWorkspaceSummary | null): string {
  const git = summary?.git;
  if (!git) return '';
  if (git.branch !== null) return git.branch;
  if (git.detached) {
    return git.headShortSha ? `HEAD@${git.headShortSha}` : 'Detached HEAD';
  }
  return '初始分支';
}

function pruneLoadingDirStates(
  prev: Readonly<Record<string, TreeDirectoryState>>,
  onlyPath?: string
): Readonly<Record<string, TreeDirectoryState>> {
  if (onlyPath !== undefined) {
    if (prev[onlyPath]?.status !== 'loading') return prev;
    const { [onlyPath]: _removed, ...rest } = prev;
    return rest;
  }
  let changed = false;
  const next: Record<string, TreeDirectoryState> = {};
  for (const [key, entry] of Object.entries(prev)) {
    if (entry.status === 'loading') {
      changed = true;
      continue;
    }
    next[key] = entry;
  }
  return changed ? next : prev;
}

export function ChatWorkspaceDrawer({
  chatId,
  chatDirectory,
  workspaceSummary,
  summaryState,
  summaryError,
  open,
  isOverlay = false,
  activeTab,
  onTabChange,
  onRefresh,
  refreshToken,
  projectRefs,
  onInsertPath,
  onAddProjectRef,
  onClose
}: ChatWorkspaceDrawerProps) {
  const drawerRef = useRef<HTMLElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const closingRef = useRef(false);
  const requestClose = useCallback(
    (restoreFocus = false) => {
      closingRef.current = true;
      onClose(restoreFocus);
    },
    [onClose]
  );
  const [expandedDirs, setExpandedDirs] = useState<ReadonlySet<string>>(() => new Set());
  const [dirStates, setDirStates] = useState<Readonly<Record<string, TreeDirectoryState>>>({});
  const treeControllersRef = useRef<Map<string, AbortController>>(new Map());
  const treeGenerationRef = useRef(0);
  const contextKeyRef = useRef('');

  const abortAllTreeRequests = useCallback(() => {
    for (const controller of treeControllersRef.current.values()) {
      controller.abort();
    }
    treeControllersRef.current.clear();
    setDirStates((prev) => pruneLoadingDirStates(prev));
  }, []);

  const fetchTreeDir = useCallback(
    async (relativePath: string, expectedGeneration: number) => {
      if (chatDirectory === undefined) return;
      const existing = treeControllersRef.current.get(relativePath);
      existing?.abort();
      const controller = new AbortController();
      treeControllersRef.current.set(relativePath, controller);

      setDirStates((prev) => ({
        ...prev,
        [relativePath]: {
          status: 'loading',
          entries: prev[relativePath]?.entries ?? [],
          totalEntries: prev[relativePath]?.totalEntries ?? 0,
          truncated: prev[relativePath]?.truncated ?? false
        }
      }));

      try {
        const result = await chatApi.getChatWorkspaceTree(
          chatId,
          relativePath,
          controller.signal
        );
        if (
          controller.signal.aborted ||
          expectedGeneration !== treeGenerationRef.current ||
          result.chatId !== chatId ||
          result.relativePath !== relativePath
        ) {
          if (
            controller.signal.aborted &&
            expectedGeneration === treeGenerationRef.current &&
            (!treeControllersRef.current.has(relativePath) ||
              treeControllersRef.current.get(relativePath) === controller)
          ) {
            setDirStates((prev) => pruneLoadingDirStates(prev, relativePath));
          }
          return;
        }
        setDirStates((prev) => ({
          ...prev,
          [relativePath]: {
            status: 'ready',
            entries: result.status === 'ready' ? result.entries : [],
            totalEntries: result.status === 'ready' ? result.totalEntries : 0,
            truncated: result.status === 'ready' ? result.truncated : false
          }
        }));
      } catch (err) {
        if (controller.signal.aborted || expectedGeneration !== treeGenerationRef.current) {
          if (
            controller.signal.aborted &&
            expectedGeneration === treeGenerationRef.current &&
            (!treeControllersRef.current.has(relativePath) ||
              treeControllersRef.current.get(relativePath) === controller)
          ) {
            setDirStates((prev) => pruneLoadingDirStates(prev, relativePath));
          }
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        setDirStates((prev) => ({
          ...prev,
          [relativePath]: {
            status: 'error',
            entries: [],
            totalEntries: 0,
            truncated: false,
            error: message
          }
        }));
      } finally {
        if (treeControllersRef.current.get(relativePath) === controller) {
          treeControllersRef.current.delete(relativePath);
        }
      }
    },
    [chatDirectory, chatId]
  );

  // Reset tree cache on chatId / directory / manual refresh changes
  useEffect(() => {
    const nextKey = `${chatId}\u0000${chatDirectory ?? ''}\u0000${refreshToken}`;
    if (contextKeyRef.current === nextKey) return;
    contextKeyRef.current = nextKey;
    treeGenerationRef.current += 1;
    abortAllTreeRequests();
    setExpandedDirs(new Set());
    setDirStates({});
  }, [abortAllTreeRequests, chatDirectory, chatId, refreshToken]);

  // Lazy load root and recover any aborted expanded dirs ONLY when drawer is open AND tree tab is active AND directory is ready
  useEffect(() => {
    if (!open || activeTab !== 'tree') {
      abortAllTreeRequests();
      return;
    }
    if (chatDirectory === undefined || workspaceSummary?.status !== 'ready') {
      return;
    }
    const gen = treeGenerationRef.current;
    if (dirStates[''] === undefined && !treeControllersRef.current.has('')) {
      void fetchTreeDir('', gen);
    }
    for (const expandedDir of expandedDirs) {
      if (dirStates[expandedDir] === undefined && !treeControllersRef.current.has(expandedDir)) {
        void fetchTreeDir(expandedDir, gen);
      }
    }
  }, [
    abortAllTreeRequests,
    activeTab,
    chatDirectory,
    dirStates,
    expandedDirs,
    fetchTreeDir,
    open,
    workspaceSummary?.status
  ]);

  useEffect(() => () => abortAllTreeRequests(), [abortAllTreeRequests]);

  // Global Escape handler while open + overlay focus handover & focusin containment (CWUX2-06)
  useEffect(() => {
    if (!open) return;
    const handleDocKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const activeEl = document.activeElement as HTMLElement | null;
      const activeDialog = activeEl?.closest?.('[role="dialog"]');
      if (activeDialog && activeDialog !== drawerRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      requestClose(true);
    };
    document.addEventListener('keydown', handleDocKeyDown);
    return () => {
      document.removeEventListener('keydown', handleDocKeyDown);
    };
  }, [open, requestClose]);

  useEffect(() => {
    if (!open || !isOverlay) {
      closingRef.current = false;
      return;
    }
    closingRef.current = false;
    const target = closeBtnRef.current ?? drawerRef.current;
    target?.focus();
    const handleFocusIn = (event: FocusEvent) => {
      if (closingRef.current) return;
      const container = drawerRef.current;
      if (!container) return;
      const focusTarget = event.target as HTMLElement | null;
      if (focusTarget === null || container.contains(focusTarget)) return;
      const otherDialog = focusTarget.closest?.('[role="dialog"]');
      if (otherDialog && otherDialog !== container) return;
      (closeBtnRef.current ?? container).focus();
    };
    document.addEventListener('focusin', handleFocusIn);
    return () => {
      document.removeEventListener('focusin', handleFocusIn);
    };
  }, [isOverlay, open]);

  const gitChangedByPath = useMemo(() => {
    const map = new Map<string, ChatWorkspaceChangedFile>();
    for (const file of workspaceSummary?.git?.changedFiles ?? []) {
      map.set(file.path, file);
    }
    return map;
  }, [workspaceSummary?.git?.changedFiles]);

  const referencedPaths = useMemo(
    () =>
      new Set(
        projectRefs
          .filter((ref) => ref.lineStart === undefined && ref.lineEnd === undefined)
          .map((ref) => ref.relativePath)
      ),
    [projectRefs]
  );

  if (!open) return null;

  const git = workspaceSummary?.git ?? null;
  const projectAuthorized = workspaceSummary?.projectContextAuthorized === true;
  const refLimitReached = projectRefs.length >= 20;

  const toggleDirectory = (dirPath: string) => {
    setExpandedDirs((current) => {
      const next = new Set(current);
      if (next.has(dirPath)) {
        next.delete(dirPath);
        return next;
      }
      next.add(dirPath);
      return next;
    });
    if (dirStates[dirPath] === undefined) {
      void fetchTreeDir(dirPath, treeGenerationRef.current);
    }
  };

  const renderTreeRows = (relativePath: string, depth: number) => {
    const state = dirStates[relativePath];
    if (!state || state.status === 'loading') {
      return (
        <p className="workspace-drawer__status" style={{ paddingLeft: `${depth * 14 + 10}px` }}>
          正在读取目录…
        </p>
      );
    }
    if (state.status === 'error') {
      return (
        <div
          className="workspace-drawer__status workspace-drawer__status--error"
          style={{ paddingLeft: `${depth * 14 + 10}px` }}
        >
          <span>读取失败：{state.error ?? '目录不可用'}</span>
          <button
            type="button"
            className="quiet-button"
            onClick={() => void fetchTreeDir(relativePath, treeGenerationRef.current)}
          >
            重试
          </button>
        </div>
      );
    }
    if (state.entries.length === 0) {
      return (
        <p className="workspace-drawer__status" style={{ paddingLeft: `${depth * 14 + 10}px` }}>
          目录为空
        </p>
      );
    }

    return (
      <>
        <ul className="workspace-tree__list">
          {state.entries.map((entry) => {
            const isExpanded = entry.kind === 'directory' && expandedDirs.has(entry.path);
            const gitChange = gitChangedByPath.get(entry.path);
            const alreadyReferenced = referencedPaths.has(entry.path);
            const canInsert = entry.kind === 'file' && canInsertWorkspacePath(entry.path);
            const indentStyle = { paddingLeft: `${depth * 14 + 8}px` };

            return (
              <Fragment key={entry.path}>
                <li className="workspace-tree__item" style={indentStyle}>
                  {entry.kind === 'directory' ? (
                    <button
                      type="button"
                      className="workspace-tree__dir-btn"
                      aria-expanded={entry.expandable ? isExpanded : undefined}
                      disabled={!entry.expandable}
                      onClick={() => {
                        if (entry.expandable) toggleDirectory(entry.path);
                      }}
                    >
                      {entry.expandable ? (
                        isExpanded ? (
                          <ChevronDown size={13} aria-hidden="true" />
                        ) : (
                          <ChevronRight size={13} aria-hidden="true" />
                        )
                      ) : (
                        <span className="workspace-tree__spacer" aria-hidden="true" />
                      )}
                      <Folder size={14} aria-hidden="true" />
                      <span className="workspace-tree__name" title={entry.path}>
                        {entry.name}
                      </span>
                      {entry.ignoredOrHeavy ? (
                        <span className="workspace-tree__tag">产物/依赖</span>
                      ) : null}
                      {!entry.expandable ? (
                        <span className="workspace-tree__tag">不可展开</span>
                      ) : null}
                    </button>
                  ) : (
                    <div className="workspace-tree__file-row">
                      <span className="workspace-tree__file-label">
                        {entry.kind === 'symlink' ? (
                          <Link2 size={13} aria-hidden="true" />
                        ) : (
                          <FileText size={13} aria-hidden="true" />
                        )}
                        <span className="workspace-tree__name" title={entry.path}>
                          {entry.name}
                        </span>
                        {entry.kind === 'symlink' ? (
                          <span className="workspace-tree__tag">符号链接</span>
                        ) : entry.kind === 'other' ? (
                          <span className="workspace-tree__tag">特殊项</span>
                        ) : entry.sizeBytes !== null ? (
                          <span className="workspace-tree__size">
                            {formatByteSize(entry.sizeBytes)}
                          </span>
                        ) : null}
                        {gitChange !== undefined ? (
                          <span
                            className={`workspace-git-badge workspace-git-badge--${gitChange.status}`}
                            title={gitChange.status}
                          >
                            {gitStatusCodeLabel(gitChange.status)}
                          </span>
                        ) : null}
                      </span>
                      {entry.kind === 'file' ? (
                        <span className="workspace-tree__actions">
                          {canInsert ? (
                            <button
                              type="button"
                              className="workspace-tree__action-btn"
                              onClick={() => onInsertPath(entry.path)}
                              title={`插入路径 \`${entry.path}\``}
                            >
                              插入路径
                            </button>
                          ) : null}
                          {entry.referenceable ? (
                            <button
                              type="button"
                              className="workspace-tree__action-btn"
                              disabled={alreadyReferenced || refLimitReached}
                              title={
                                alreadyReferenced
                                  ? '已添加到当前输入引用'
                                  : refLimitReached
                                    ? '项目引用已达 20 项上限'
                                    : `添加 @ 引用：${entry.path}`
                              }
                              onClick={() => onAddProjectRef(entry.path)}
                            >
                              {alreadyReferenced ? '已引用' : '@ 引用'}
                            </button>
                          ) : null}
                        </span>
                      ) : null}
                    </div>
                  )}
                </li>
                {isExpanded ? renderTreeRows(entry.path, depth + 1) : null}
              </Fragment>
            );
          })}
        </ul>
        {state.truncated ? (
          <p className="workspace-drawer__truncated" style={{ paddingLeft: `${depth * 14 + 10}px` }}>
            已显示前 500 项（共 {state.totalEntries} 项）
          </p>
        ) : null}
      </>
    );
  };

  return (
    <>
      <div
        className="chat-workspace-backdrop"
        aria-hidden="true"
        onClick={() => requestClose(true)}
      />
      <aside
        ref={drawerRef}
        className="chat-workspace-drawer"
        aria-label="工作区文件与 Git 变更"
        {...(isOverlay ? { role: 'dialog', 'aria-modal': true } : {})}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            requestClose(true);
            return;
          }
          if (event.key === 'Tab' && isOverlay && drawerRef.current) {
            const focusable = getFocusableElements(drawerRef.current);
            if (focusable.length === 0) {
              event.preventDefault();
              drawerRef.current.focus();
              return;
            }
            const first = focusable[0]!;
            const last = focusable[focusable.length - 1]!;
            const active = document.activeElement as HTMLElement | null;
            if (event.shiftKey) {
              if (!active || !drawerRef.current.contains(active) || active === first) {
                event.preventDefault();
                last.focus();
              }
            } else if (!active || !drawerRef.current.contains(active) || active === last) {
              event.preventDefault();
              first.focus();
            }
          }
        }}
      >
        <div className="workspace-drawer__header">
          <div className="workspace-drawer__title-row">
            <div className="workspace-drawer__title-group">
              <FolderGit2 size={15} aria-hidden="true" />
              <strong>{workspaceSummary?.directoryName ?? '工作区文件'}</strong>
            </div>
            <div className="workspace-drawer__controls">
              <button
                type="button"
                className="workspace-drawer__icon-btn"
                aria-label="刷新工作区"
                title="刷新工作区与 Git 状态"
                onClick={onRefresh}
                disabled={summaryState === 'loading'}
              >
                <RefreshCw
                  size={14}
                  className={summaryState === 'loading' ? 'spin' : undefined}
                  aria-hidden="true"
                />
              </button>
              <button
                ref={closeBtnRef}
                type="button"
                className="workspace-drawer__icon-btn"
                aria-label="关闭工作区抽屉"
                title="关闭工作区抽屉"
                onClick={() => requestClose(true)}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          </div>

          {chatDirectory !== undefined ? (
            <div className="workspace-drawer__path-row">
              <code className="workspace-drawer__path" title={chatDirectory}>
                {chatDirectory}
              </code>
              <ChatCopyButton source={chatDirectory} kind="code" label="复制路径" />
            </div>
          ) : null}

          {workspaceSummary?.isGitRepo && git !== null ? (
            <div className="workspace-drawer__git-meta">
              <span className="chat-git-pill">
                <GitBranch size={12} aria-hidden="true" />
                {gitBranchLabel(workspaceSummary)}
              </span>
              {git.headShortSha ? (
                <code className="workspace-drawer__sha">{git.headShortSha}</code>
              ) : null}
              {git.isWorktree ? (
                <span
                  className="chat-git-pill chat-git-pill--worktree"
                  title={`独立 Git Worktree · 主仓库：${git.repoRoot}`}
                >
                  worktree
                </span>
              ) : null}
              {git.ahead > 0 || git.behind > 0 ? (
                <span className="workspace-drawer__ab">
                  {git.ahead > 0 ? `+${git.ahead}` : ''}
                  {git.ahead > 0 && git.behind > 0 ? ' / ' : ''}
                  {git.behind > 0 ? `-${git.behind}` : ''}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="workspace-drawer__tabs" role="tablist" aria-label="工作区视图">
          <button
            type="button"
            role="tab"
            className={`workspace-drawer__tab${activeTab === 'tree' ? ' is-active' : ''}`}
            aria-selected={activeTab === 'tree'}
            onClick={() => onTabChange('tree')}
          >
            文件树
          </button>
          <button
            type="button"
            role="tab"
            className={`workspace-drawer__tab${activeTab === 'git' ? ' is-active' : ''}`}
            aria-selected={activeTab === 'git'}
            onClick={() => onTabChange('git')}
          >
            <span>Git 变更</span>
            {git && git.statusAvailable ? (
              <span className="workspace-drawer__tab-count">{git.dirtySummary.total}</span>
            ) : null}
          </button>
        </div>

        <div className="workspace-drawer__body" role="tabpanel">
          {activeTab === 'tree' ? (
            chatDirectory === undefined || workspaceSummary?.status === 'no_directory' ? (
              <p className="workspace-drawer__empty">
                当前对话未关联项目目录；可使用 <code>/cd &lt;绝对路径&gt;</code>{' '}
                或在新建对话时选择项目文件夹。
              </p>
            ) : summaryState === 'error' ? (
              <div className="workspace-drawer__empty">
                <p>无法读取工作区信息：{summaryError ?? '请求失败'}</p>
                <button type="button" className="quiet-button" onClick={onRefresh}>
                  重试
                </button>
              </div>
            ) : workspaceSummary?.status === 'unauthorized' ? (
              <p className="workspace-drawer__empty">
                当前项目目录未在 <code>WORKBENCH_PROJECT_ROOT</code> 授权范围内，无法枚举文件树。
              </p>
            ) : workspaceSummary?.status === 'unavailable' ? (
              <p className="workspace-drawer__empty">
                当前工作区目录不可用（{workspaceSummary.reasonCode ?? 'unavailable'}），无法枚举文件树。
              </p>
            ) : workspaceSummary === null ? (
              <p className="workspace-drawer__status">正在加载工作区状态…</p>
            ) : (
              <>
                {renderTreeRows('', 0)}
                {!projectAuthorized ? (
                  <p className="workspace-drawer__hint">
                    当前可使用「插入路径」；如需服务端文件切片引用，可在启动服务时配置{' '}
                    <code>WORKBENCH_PROJECT_ROOT</code>。
                  </p>
                ) : null}
              </>
            )
          ) : chatDirectory === undefined || workspaceSummary?.status === 'no_directory' ? (
            <p className="workspace-drawer__empty">
              当前对话未关联项目目录；可使用 <code>/cd &lt;绝对路径&gt;</code> 关联项目目录后查看 Git 变更。
            </p>
          ) : summaryState === 'error' ? (
            <div className="workspace-drawer__empty">
              <p>无法读取 Git 变更状态：{summaryError ?? '请求失败'}</p>
              <button type="button" className="quiet-button" onClick={onRefresh}>
                重试
              </button>
            </div>
          ) : workspaceSummary?.status === 'unauthorized' ? (
            <p className="workspace-drawer__empty">
              当前目录未在 <code>WORKBENCH_PROJECT_ROOT</code> 授权范围内，无法检测 Git 状态。
            </p>
          ) : workspaceSummary?.status === 'unavailable' ? (
            <p className="workspace-drawer__empty">
              当前目录不可用（{workspaceSummary.reasonCode ?? 'unavailable'}）。
            </p>
          ) : !workspaceSummary?.isGitRepo || git === null ? (
            <p className="workspace-drawer__empty">
              当前目录不是 Git 仓库，可切换回「文件树」浏览目录文件。
            </p>
          ) : !git.statusAvailable ? (
            <div className="workspace-drawer__empty">
              <p>
                工作区变更状态暂不可用（原因：
                <code>{git.statusReasonCode ?? 'git_status_failed'}</code>）。
              </p>
              <p className="workspace-drawer__sub">
                已识别分支 <code>{gitBranchLabel(workspaceSummary)}</code>
                {git.headShortSha ? ` (${git.headShortSha})` : ''}。
              </p>
            </div>
          ) : (
            <div className="workspace-git__panel">
              <div className="workspace-git__summary">
                {git.dirtySummary.total === 0 ? (
                  <span className="workspace-git__clean">工作区干净，暂无未提交变更</span>
                ) : (
                  <>
                    {git.dirtySummary.modified > 0 ? (
                      <span className="workspace-git__stat">修改 {git.dirtySummary.modified}</span>
                    ) : null}
                    {git.dirtySummary.added > 0 ? (
                      <span className="workspace-git__stat">新增 {git.dirtySummary.added}</span>
                    ) : null}
                    {git.dirtySummary.deleted > 0 ? (
                      <span className="workspace-git__stat">删除 {git.dirtySummary.deleted}</span>
                    ) : null}
                    {git.dirtySummary.renamed > 0 ? (
                      <span className="workspace-git__stat">重命名 {git.dirtySummary.renamed}</span>
                    ) : null}
                    {git.dirtySummary.untracked > 0 ? (
                      <span className="workspace-git__stat">未跟踪 {git.dirtySummary.untracked}</span>
                    ) : null}
                    {git.dirtySummary.conflicted > 0 ? (
                      <span className="workspace-git__stat workspace-git__stat--conflict">
                        冲突 {git.dirtySummary.conflicted}
                      </span>
                    ) : null}
                  </>
                )}
              </div>

              {git.changedFiles.length > 0 ? (
                <ul className="workspace-git__files">
                  {git.changedFiles.map((file) => {
                    const alreadyReferenced = referencedPaths.has(file.path);
                    const canInsert = canInsertWorkspacePath(file.path);
                    return (
                      <li key={file.path} className="workspace-git__file">
                        <div className="workspace-git__file-info">
                          <span
                            className={`workspace-git-badge workspace-git-badge--${file.status}`}
                          >
                            {gitStatusCodeLabel(file.status)}
                          </span>
                          <span className="workspace-tree__name" title={file.path}>
                            {file.path}
                          </span>
                          {file.originalPath ? (
                            <span className="workspace-git__orig" title={file.originalPath}>
                              ← {file.originalPath}
                            </span>
                          ) : null}
                        </div>
                        <div className="workspace-git__file-meta">
                          <span className="workspace-git__scope">
                            {file.staged && file.unstaged
                              ? '暂存 + 工作区'
                              : file.staged
                                ? '暂存'
                                : file.unstaged
                                  ? '工作区'
                                  : '未跟踪'}
                          </span>
                          <span className="workspace-tree__actions">
                            {canInsert ? (
                              <button
                                type="button"
                                className="workspace-tree__action-btn"
                                onClick={() => onInsertPath(file.path)}
                              >
                                插入路径
                              </button>
                            ) : null}
                            {file.referenceable ? (
                              <button
                                type="button"
                                className="workspace-tree__action-btn"
                                disabled={alreadyReferenced || refLimitReached}
                                onClick={() => onAddProjectRef(file.path)}
                              >
                                <Plus size={11} aria-hidden="true" />
                                {alreadyReferenced ? '已引用' : '@ 引用'}
                              </button>
                            ) : null}
                          </span>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              ) : null}

              {git.changedFilesTruncated ? (
                <p className="workspace-drawer__truncated">
                  变更文件列表最多展示 200 条（总计 {git.dirtySummary.total} 条）。
                </p>
              ) : null}
            </div>
          )}
        </div>
      </aside>
    </>
  );
}

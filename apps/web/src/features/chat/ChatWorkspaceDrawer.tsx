import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AtSign,
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  FileDiff,
  FileText,
  Folder,
  FolderGit2,
  GitBranch,
  Link2,
  PanelRightClose,
  Plus,
  RefreshCw,
  Rows2,
  Search,
  TerminalSquare,
  X
} from 'lucide-react';

import { PaneResizeHandle } from '../../app/PaneResizeHandle.js';
import {
  RIGHT_TERMINAL_RATIO_DEFAULT,
  RIGHT_TERMINAL_RATIO_MAX,
  RIGHT_TERMINAL_RATIO_MIN,
  type WorkbenchRightPanelLayout
} from '../../app/workbenchLayoutPrefs.js';
import { chatApi } from '../../shared/api/client.js';
import { ChatCopyButton } from './ChatCopyButton.js';
import { ChatProjectTerminalDrawer } from './ChatProjectTerminalDrawer.js';
import { OpenInAppButton } from './OpenInAppButton.js';
import type { TurnDiffReviewRequest } from './TurnChangesCard.js';
import { WorkspaceDiffReviewPane } from './WorkspaceDiffReviewPane.js';
import type { InteractiveTerminalSnapshot } from '../terminals/types.js';
import type {
  ChatProjectRef,
  ChatWorkspaceChangedFile,
  ChatWorkspaceGitFileStatus,
  ChatWorkspaceSummary,
  ChatWorkspaceTreeEntry,
  RuntimeInstallation
} from './types.js';

export type WorkspaceDrawerTab = 'tree' | 'git' | 'terminal' | 'diff';

interface ChatWorkspaceDrawerProps {
  readonly chatId: string;
  readonly chatDirectory: string | undefined;
  readonly workspaceSummary: ChatWorkspaceSummary | null;
  readonly summaryState: 'idle' | 'loading' | 'ready' | 'error';
  readonly summaryError: string | null;
  readonly open: boolean;
  readonly isOverlay?: boolean;
  readonly activeTab: WorkspaceDrawerTab;
  readonly onTabChange: (tab: WorkspaceDrawerTab) => void;
  readonly layoutMode?: WorkbenchRightPanelLayout;
  readonly onLayoutModeChange?: (next: WorkbenchRightPanelLayout) => void;
  readonly splitTerminalOpen?: boolean;
  readonly terminalRatio?: number;
  readonly onTerminalRatioChange?: (next: number) => void;
  readonly onTerminalRatioReset?: () => void;
  readonly runtimes?: readonly RuntimeInstallation[];
  readonly runtimePreferences?: Readonly<Record<string, string>>;
  readonly onOpenTerminalFull?: (terminal: InteractiveTerminalSnapshot) => void;
  readonly onOpenRuntimes?: () => void;
  readonly onCloseTerminal?: () => void;
  readonly onActiveTerminalsChange?: (hasActive: boolean) => void;
  readonly onTreeEntriesLoaded?: (
    chatId: string,
    directory: string | undefined,
    relativePath: string,
    entries: readonly ChatWorkspaceTreeEntry[]
  ) => void;
  readonly onRefresh: () => void;
  readonly refreshToken: number;
  readonly projectRefs: readonly ChatProjectRef[];
  readonly onInsertPath: (relativePath: string) => void;
  readonly onAddProjectRef: (relativePath: string) => void;
  readonly onClose: (restoreFocus?: boolean) => void;
  readonly turnDiffReview?: TurnDiffReviewRequest | null;
  readonly turnDiffReviewDirectoryChanged?: boolean;
  readonly onClearTurnDiffReview?: () => void;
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

const EMPTY_RUNTIMES: readonly RuntimeInstallation[] = [];
const EMPTY_RUNTIME_PREFS: Readonly<Record<string, string>> = {};

function clampTerminalRatio(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return RIGHT_TERMINAL_RATIO_DEFAULT;
  }
  return Math.round(
    Math.min(RIGHT_TERMINAL_RATIO_MAX, Math.max(RIGHT_TERMINAL_RATIO_MIN, value)) * 100
  ) / 100;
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
  layoutMode = 'tabs',
  onLayoutModeChange,
  splitTerminalOpen = true,
  terminalRatio = RIGHT_TERMINAL_RATIO_DEFAULT,
  onTerminalRatioChange,
  onTerminalRatioReset,
  runtimes = EMPTY_RUNTIMES,
  runtimePreferences = EMPTY_RUNTIME_PREFS,
  onOpenTerminalFull,
  onOpenRuntimes,
  onCloseTerminal,
  onActiveTerminalsChange,
  onTreeEntriesLoaded,
  onRefresh,
  refreshToken,
  projectRefs,
  onInsertPath,
  onAddProjectRef,
  onClose,
  turnDiffReview = null,
  turnDiffReviewDirectoryChanged,
  onClearTurnDiffReview
}: ChatWorkspaceDrawerProps) {
  const drawerRef = useRef<HTMLElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const closingRef = useRef(false);
  const [filterText, setFilterText] = useState('');
  const [splitHeight, setSplitHeight] = useState(500);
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
  const topTab: 'tree' | 'git' | 'diff' =
    activeTab === 'git' ? 'git' : activeTab === 'diff' ? 'diff' : 'tree';
  const showFileTree =
    layoutMode === 'split-terminal' ? topTab === 'tree' : activeTab === 'tree';
  const showGitTab =
    layoutMode === 'split-terminal' ? topTab === 'git' : activeTab === 'git';
  const showDiffTab =
    layoutMode === 'split-terminal' ? topTab === 'diff' : activeTab === 'diff';
  const showTerminalTab = layoutMode === 'tabs' && activeTab === 'terminal';
  const showSplitTerminal = layoutMode === 'split-terminal' && splitTerminalOpen;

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
        const entries = result.status === 'ready' ? result.entries : [];
        if (result.status === 'ready') {
          onTreeEntriesLoaded?.(chatId, chatDirectory, relativePath, entries);
        }
        setDirStates((prev) => ({
          ...prev,
          [relativePath]: {
            status: 'ready',
            entries,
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
    [chatDirectory, chatId, onTreeEntriesLoaded]
  );

  // Reset tree cache & filter on chatId / directory / manual refresh changes
  useEffect(() => {
    const nextKey = `${chatId}\u0000${chatDirectory ?? ''}\u0000${refreshToken}`;
    if (contextKeyRef.current === nextKey) return;
    contextKeyRef.current = nextKey;
    treeGenerationRef.current += 1;
    abortAllTreeRequests();
    setExpandedDirs(new Set());
    setDirStates({});
    setFilterText('');
  }, [abortAllTreeRequests, chatDirectory, chatId, refreshToken]);

  // Measure vertical split container height for pixel-accurate horizontal PaneResizeHandle
  useEffect(() => {
    if (!open || !showSplitTerminal) return;
    const node = splitContainerRef.current;
    if (!node) return;
    const updateHeight = () => {
      const measured = Math.round(node.getBoundingClientRect().height);
      if (measured > 0) setSplitHeight(measured);
    };
    updateHeight();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(updateHeight);
      observer.observe(node);
    }
    window.addEventListener('resize', updateHeight);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', updateHeight);
    };
  }, [open, showSplitTerminal]);

  // Lazy load root and recover any aborted expanded dirs ONLY when drawer is open AND tree tab is active AND directory is ready
  useEffect(() => {
    if (!open || !showFileTree) {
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
    chatDirectory,
    dirStates,
    expandedDirs,
    fetchTreeDir,
    open,
    showFileTree,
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
      if (focusTarget.closest?.('[data-open-in-app-menu]')) return;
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
  const normalizedFilter = filterText.trim().toLowerCase();
  const clampedRatio = clampTerminalRatio(terminalRatio);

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

  const entryMatchesFilter = (entry: ChatWorkspaceTreeEntry, query: string): boolean => {
    if (query === '') return true;
    if (
      entry.name.toLowerCase().includes(query) ||
      entry.path.toLowerCase().includes(query)
    ) {
      return true;
    }
    if (entry.kind !== 'directory') return false;
    const childState = dirStates[entry.path];
    if (!childState || childState.status !== 'ready') return false;
    return childState.entries.some((child) => entryMatchesFilter(child, query));
  };

  const hasFilteredDescendant = (dirPath: string, query: string): boolean => {
    if (query === '') return false;
    const childState = dirStates[dirPath];
    if (!childState || childState.status !== 'ready') return false;
    return childState.entries.some((child) => entryMatchesFilter(child, query));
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

    const visibleEntries =
      normalizedFilter === ''
        ? state.entries
        : state.entries.filter((entry) => entryMatchesFilter(entry, normalizedFilter));

    if (visibleEntries.length === 0 && depth === 0) {
      return (
        <p className="workspace-drawer__empty" role="status">
          没有匹配筛选条件的工作区文件。
        </p>
      );
    }

    return (
      <>
        <ul className="workspace-tree__list">
          {visibleEntries.map((entry) => {
            const isExpanded =
              entry.kind === 'directory' &&
              (expandedDirs.has(entry.path) ||
                (normalizedFilter !== '' && hasFilteredDescendant(entry.path, normalizedFilter)));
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
                          <span className="workspace-tree__size tabular-nums">
                            {formatByteSize(entry.sizeBytes)}
                          </span>
                        ) : null}
                      </span>
                      <div className="workspace-tree__row-right">
                        {gitChange !== undefined ? (
                          <span
                            className={`workspace-git-badge workspace-git-badge--${gitChange.status}`}
                            title={gitChange.status}
                          >
                            {gitStatusCodeLabel(gitChange.status)}
                          </span>
                        ) : null}
                        {entry.kind === 'file' ? (
                          <span className="workspace-tree__actions">
                            <OpenInAppButton chatId={chatId} relativePath={entry.path} compact />
                            <ChatCopyButton source={entry.path} kind="code" />
                            {canInsert ? (
                              <button
                                type="button"
                                className="workspace-tree__action-btn"
                                aria-label="插入路径"
                                onClick={() => onInsertPath(entry.path)}
                                title={`插入路径 \`${entry.path}\``}
                              >
                                <Plus size={12} aria-hidden="true" />
                              </button>
                            ) : null}
                            {entry.referenceable ? (
                              <button
                                type="button"
                                className="workspace-tree__action-btn"
                                aria-label={alreadyReferenced ? '已引用' : '@ 引用'}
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
                                {alreadyReferenced ? (
                                  <Check size={12} aria-hidden="true" />
                                ) : (
                                  <AtSign size={12} aria-hidden="true" />
                                )}
                              </button>
                            ) : null}
                          </span>
                        ) : null}
                      </div>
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

  const renderGitFileRow = (file: ChatWorkspaceChangedFile) => {
    const alreadyReferenced = referencedPaths.has(file.path);
    const canInsert = canInsertWorkspacePath(file.path);
    return (
      <li key={file.path} className="workspace-git__file workspace-tree__file-row">
        <div className="workspace-git__file-info">
          <FileText size={13} aria-hidden="true" />
          <span className="workspace-tree__name" title={file.path}>
            {file.path}
          </span>
          {file.originalPath ? (
            <span className="workspace-git__orig" title={file.originalPath}>
              ← {file.originalPath}
            </span>
          ) : null}
        </div>
        <div className="workspace-tree__row-right">
          {file.staged && file.unstaged ? (
            <span className="workspace-git__scope-tag" title="暂存且工作区存在继续修改">
              S+U
            </span>
          ) : null}
          <span
            className={`workspace-git-badge workspace-git-badge--${file.status}`}
            title={file.status}
          >
            {gitStatusCodeLabel(file.status)}
          </span>
          <span className="workspace-tree__actions">
            <ChatCopyButton source={file.path} kind="code" />
            {canInsert ? (
              <button
                type="button"
                className="workspace-tree__action-btn"
                aria-label="插入路径"
                title={`插入路径 \`${file.path}\``}
                onClick={() => onInsertPath(file.path)}
              >
                <Plus size={12} aria-hidden="true" />
              </button>
            ) : null}
            {file.referenceable ? (
              <button
                type="button"
                className="workspace-tree__action-btn"
                aria-label={alreadyReferenced ? '已引用' : '@ 引用'}
                disabled={alreadyReferenced || refLimitReached}
                title={
                  alreadyReferenced
                    ? '已添加到当前输入引用'
                    : refLimitReached
                      ? '项目引用已达 20 项上限'
                      : `添加 @ 引用：${file.path}`
                }
                onClick={() => onAddProjectRef(file.path)}
              >
                {alreadyReferenced ? (
                  <Check size={12} aria-hidden="true" />
                ) : (
                  <AtSign size={12} aria-hidden="true" />
                )}
              </button>
            ) : null}
          </span>
        </div>
      </li>
    );
  };

  const renderTreeOrGitContent = () => {
    if (showFileTree) {
      if (chatDirectory === undefined || workspaceSummary?.status === 'no_directory') {
        return (
          <p className="workspace-drawer__empty">
            当前对话未关联项目目录；可使用顶部「切换工作区目录」或 <code>/cd &lt;绝对路径&gt;</code> 关联目录。
          </p>
        );
      }
      if (summaryState === 'error') {
        return (
          <div className="workspace-drawer__empty">
            <p>无法读取工作区信息：{summaryError ?? '请求失败'}</p>
            <button type="button" className="quiet-button" onClick={onRefresh}>
              重试
            </button>
          </div>
        );
      }
      if (workspaceSummary?.status === 'unauthorized') {
        return (
          <p className="workspace-drawer__empty">
            当前项目目录未在 <code>WORKBENCH_PROJECT_ROOT</code> 授权范围内，无法枚举文件树。
          </p>
        );
      }
      if (workspaceSummary?.status === 'unavailable') {
        return (
          <p className="workspace-drawer__empty">
            当前工作区目录不可用（{workspaceSummary.reasonCode ?? 'unavailable'}），无法枚举文件树。
          </p>
        );
      }
      if (workspaceSummary === null) {
        return <p className="workspace-drawer__status">正在加载工作区状态…</p>;
      }
      return (
        <>
          {renderTreeRows('', 0)}
          {!projectAuthorized ? (
            <p className="workspace-drawer__hint">
              当前可使用「插入路径」；如需服务端文件切片引用，可在启动服务时配置{' '}
              <code>WORKBENCH_PROJECT_ROOT</code>。
            </p>
          ) : null}
        </>
      );
    }

    if (showGitTab) {
      if (chatDirectory === undefined || workspaceSummary?.status === 'no_directory') {
        return (
          <p className="workspace-drawer__empty">
            当前对话未关联项目目录；关联项目目录后即可查看 Git 变更。
          </p>
        );
      }
      if (summaryState === 'error') {
        return (
          <div className="workspace-drawer__empty">
            <p>无法读取 Git 变更状态：{summaryError ?? '请求失败'}</p>
            <button type="button" className="quiet-button" onClick={onRefresh}>
              重试
            </button>
          </div>
        );
      }
      if (workspaceSummary?.status === 'unauthorized') {
        return (
          <p className="workspace-drawer__empty">
            当前目录未在 <code>WORKBENCH_PROJECT_ROOT</code> 授权范围内，无法检测 Git 状态。
          </p>
        );
      }
      if (workspaceSummary?.status === 'unavailable') {
        return (
          <p className="workspace-drawer__empty">
            当前目录不可用（{workspaceSummary.reasonCode ?? 'unavailable'}）。
          </p>
        );
      }
      if (!workspaceSummary?.isGitRepo || git === null) {
        return (
          <p className="workspace-drawer__empty">
            当前目录不是 Git 仓库，可切换回「文件」浏览目录文件。
          </p>
        );
      }
      if (!git.statusAvailable) {
        return (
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
        );
      }

      const filteredChangedFiles =
        normalizedFilter === ''
          ? git.changedFiles
          : git.changedFiles.filter(
              (file) =>
                file.path.toLowerCase().includes(normalizedFilter) ||
                (file.originalPath?.toLowerCase().includes(normalizedFilter) ?? false)
            );
      const stagedFiles = filteredChangedFiles.filter((file) => file.staged);
      const changesFiles = filteredChangedFiles.filter((file) => !file.staged);

      return (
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

          {git.changedFiles.length > 0 && filteredChangedFiles.length === 0 ? (
            <p className="workspace-drawer__empty" role="status">
              没有匹配筛选条件的 Git 变更文件。
            </p>
          ) : (
            <>
              {stagedFiles.length > 0 ? (
                <section className="workspace-git__group" aria-label="暂存的变更">
                  <div className="workspace-git__group-head">
                    <span>暂存的变更 (Staged)</span>
                    <span className="workspace-git__group-count tabular-nums">
                      {stagedFiles.length}
                    </span>
                  </div>
                  <ul className="workspace-git__files">{stagedFiles.map(renderGitFileRow)}</ul>
                </section>
              ) : null}
              {changesFiles.length > 0 ? (
                <section className="workspace-git__group" aria-label="工作区变更">
                  <div className="workspace-git__group-head">
                    <span>工作区变更 (Changes)</span>
                    <span className="workspace-git__group-count tabular-nums">
                      {changesFiles.length}
                    </span>
                  </div>
                  <ul className="workspace-git__files">{changesFiles.map(renderGitFileRow)}</ul>
                </section>
              ) : null}
            </>
          )}

          {git.changedFilesTruncated ? (
            <p className="workspace-drawer__truncated">
              变更文件列表最多展示 200 条（总计 {git.dirtySummary.total} 条）。
            </p>
          ) : null}
        </div>
      );
    }

    return null;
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
          if (event.defaultPrevented) return;
          const activeInMenu = document.activeElement as HTMLElement | null;
          if (activeInMenu?.closest?.('[data-open-in-app-menu="true"]')) return;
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
              <FolderGit2 size={14} aria-hidden="true" />
              <strong>{workspaceSummary?.directoryName ?? '工作区'}</strong>
            </div>
            <div className="workspace-drawer__controls">
              {onLayoutModeChange ? (
                <button
                  type="button"
                  className={`workspace-drawer__icon-btn${
                    layoutMode === 'split-terminal' ? ' is-active' : ''
                  }`}
                  aria-label="切换右侧面板分屏模式"
                  aria-pressed={layoutMode === 'split-terminal'}
                  title={
                    layoutMode === 'split-terminal'
                      ? '切换为单栏页签模式（文件 · Git 变更 · 终端）'
                      : '切换为上下分屏模式（上方文件/Git · 下方终端）'
                  }
                  onClick={() =>
                    onLayoutModeChange(
                      layoutMode === 'split-terminal' ? 'tabs' : 'split-terminal'
                    )
                  }
                >
                  {layoutMode === 'split-terminal' ? (
                    <Columns2 size={14} aria-hidden="true" />
                  ) : (
                    <Rows2 size={14} aria-hidden="true" />
                  )}
                </button>
              ) : null}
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
                aria-label="收起工作区面板"
                title="收起工作区面板"
                onClick={() => requestClose(true)}
              >
                <PanelRightClose size={14} aria-hidden="true" />
              </button>
            </div>
          </div>

          {chatDirectory !== undefined ? (
            <div className="workspace-drawer__path-row">
              <code className="workspace-drawer__path" title={chatDirectory}>
                {chatDirectory}
              </code>
              <ChatCopyButton source={chatDirectory} kind="code" />
            </div>
          ) : null}

          {workspaceSummary?.isGitRepo && git !== null ? (
            <div className="workspace-drawer__git-meta">
              <span className="chat-git-pill">
                <GitBranch size={11} aria-hidden="true" />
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
                <span className="workspace-drawer__ab tabular-nums">
                  {git.ahead > 0 ? `+${git.ahead}` : ''}
                  {git.ahead > 0 && git.behind > 0 ? ' / ' : ''}
                  {git.behind > 0 ? `-${git.behind}` : ''}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>

        <div
          ref={splitContainerRef}
          className={`workspace-drawer__split${showSplitTerminal ? ' is-split' : ''}`}
          style={
            showSplitTerminal
              ? {
                  gridTemplateRows: `minmax(0, ${Math.round(
                    (1 - clampedRatio) * 1000
                  )}fr) auto minmax(0, ${Math.round(clampedRatio * 1000)}fr)`
                }
              : undefined
          }
        >
          <div className="workspace-drawer__upper">
            <div
              className={`workspace-drawer__tabs ${
                layoutMode === 'tabs'
                  ? 'workspace-drawer__tabs--four'
                  : 'workspace-drawer__tabs--three'
              }`}
              role="tablist"
              aria-label="工作区视图"
            >
              <button
                type="button"
                role="tab"
                className={`workspace-drawer__tab${showFileTree ? ' is-active' : ''}`}
                aria-selected={showFileTree}
                onClick={() => onTabChange('tree')}
              >
                文件
              </button>
              <button
                type="button"
                role="tab"
                className={`workspace-drawer__tab${showGitTab ? ' is-active' : ''}`}
                aria-selected={showGitTab}
                onClick={() => onTabChange('git')}
              >
                <span>Git 变更</span>
                {git && git.statusAvailable ? (
                  <span className="workspace-drawer__tab-count tabular-nums">
                    {git.dirtySummary.total}
                  </span>
                ) : null}
              </button>
              <button
                type="button"
                role="tab"
                className={`workspace-drawer__tab${showDiffTab ? ' is-active' : ''}`}
                aria-selected={showDiffTab}
                onClick={() => onTabChange('diff')}
              >
                <FileDiff size={12} aria-hidden="true" />
                <span>变更对比</span>
              </button>
              {layoutMode === 'tabs' ? (
                <button
                  type="button"
                  role="tab"
                  className={`workspace-drawer__tab${showTerminalTab ? ' is-active' : ''}`}
                  aria-selected={showTerminalTab}
                  onClick={() => onTabChange('terminal')}
                >
                  <TerminalSquare size={12} aria-hidden="true" />
                  <span>终端</span>
                </button>
              ) : null}
            </div>

            {!showTerminalTab && !showDiffTab ? (
              <div className="workspace-drawer__filter">
                <Search size={13} aria-hidden="true" />
                <input
                  type="search"
                  aria-label="筛选工作区文件"
                  placeholder="筛选文件…"
                  value={filterText}
                  spellCheck={false}
                  onChange={(event) => setFilterText(event.target.value)}
                />
                {filterText !== '' ? (
                  <button
                    type="button"
                    className="workspace-drawer__filter-clear"
                    aria-label="清空文件筛选"
                    onClick={() => setFilterText('')}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            ) : null}

            <div
              className={`workspace-drawer__body${
                showTerminalTab ? ' workspace-drawer__body--terminal' : ''
              }${showDiffTab ? ' workspace-drawer__body--diff' : ''}`}
              role="tabpanel"
            >
              {showTerminalTab ? (
                <ChatProjectTerminalDrawer
                  chatId={chatId}
                  chatDirectory={chatDirectory}
                  runtimes={runtimes}
                  runtimePreferences={runtimePreferences}
                  onClose={() => {
                    if (onCloseTerminal) {
                      onCloseTerminal();
                    } else {
                      requestClose(true);
                    }
                  }}
                  {...(onOpenTerminalFull === undefined ? {} : { onOpenTerminalFull })}
                  {...(onOpenRuntimes === undefined ? {} : { onOpenRuntimes })}
                  {...(onActiveTerminalsChange === undefined ? {} : { onActiveTerminalsChange })}
                />
              ) : showDiffTab ? (
                <WorkspaceDiffReviewPane
                  chatId={chatId}
                  chatDirectory={chatDirectory}
                  workspaceSummary={workspaceSummary}
                  workspaceSummaryState={summaryState}
                  turnReview={turnDiffReview}
                  {...(turnDiffReviewDirectoryChanged === undefined
                    ? {}
                    : { workspaceDirectoryChanged: turnDiffReviewDirectoryChanged })}
                  onClearTurnReview={onClearTurnDiffReview ?? (() => {})}
                />
              ) : (
                renderTreeOrGitContent()
              )}
            </div>
          </div>

          {showSplitTerminal ? (
            <>
              <PaneResizeHandle
                orientation="horizontal"
                invertDelta
                value={Math.round(splitHeight * clampedRatio)}
                min={Math.round(splitHeight * RIGHT_TERMINAL_RATIO_MIN)}
                max={Math.round(splitHeight * RIGHT_TERMINAL_RATIO_MAX)}
                defaultValue={Math.round(splitHeight * RIGHT_TERMINAL_RATIO_DEFAULT)}
                step={16}
                label="调整右侧终端分屏高度"
                onChange={(nextPx) => {
                  const ratio =
                    Math.round(
                      Math.min(
                        RIGHT_TERMINAL_RATIO_MAX,
                        Math.max(
                          RIGHT_TERMINAL_RATIO_MIN,
                          nextPx / Math.max(1, splitHeight)
                        )
                      ) * 100
                    ) / 100;
                  onTerminalRatioChange?.(ratio);
                }}
                onReset={onTerminalRatioReset}
              />
              <div className="workspace-drawer__terminal-pane">
                <ChatProjectTerminalDrawer
                  chatId={chatId}
                  chatDirectory={chatDirectory}
                  runtimes={runtimes}
                  runtimePreferences={runtimePreferences}
                  onClose={() => {
                    if (onCloseTerminal) {
                      onCloseTerminal();
                    } else {
                      requestClose(true);
                    }
                  }}
                  {...(onOpenTerminalFull === undefined ? {} : { onOpenTerminalFull })}
                  {...(onOpenRuntimes === undefined ? {} : { onOpenRuntimes })}
                  {...(onActiveTerminalsChange === undefined ? {} : { onActiveTerminalsChange })}
                />
              </div>
            </>
          ) : null}
        </div>
      </aside>
    </>
  );
}

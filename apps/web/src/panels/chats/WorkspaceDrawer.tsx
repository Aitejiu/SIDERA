import * as React from 'react';
import {
  AtSign,
  Check,
  Copy,
  FileText,
  Folder,
  FolderTree,
  GitBranch,
  GitCompareArrows,
  RefreshCw,
  WrapText,
  X
} from 'lucide-react';
import { apiFetch, apiRequest, errorMessage } from '../../shared/api';
import { openContextMenu } from '../../shared/context-menu';
import {
  detectLanguage,
  highlightCode,
  splitLines
} from '../../shared/code-highlight';
import { formatBytes } from '../../shared/format';
import type {
  AuthMode,
  LocalAppDescriptor,
  LocalAppsResponse,
  WorkspaceFileResponse,
  WorkspaceGitDiff,
  WorkspaceGitStatus,
  WorkspaceTreeEntry,
  WorkspaceTreeResponse
} from '../../shared/types';
import { Spinner, Tabs, notice } from '../../shared/ui';
import { DiffBlock, SplitDiffBlock, parseDiffCounts } from './WorkspaceDiffViews';
import { WorkspaceFilePreview } from './WorkspaceFilePreview';
import { WorkspaceTreeView } from './WorkspaceTreeView';
import { ExternalOpenSplit } from './ExternalOpenSplit';

export interface WorkspaceFileFocusRequest {
  readonly nonce: number;
  readonly path: string;
  readonly lineStart?: number;
  readonly lineEnd?: number;
}

export interface WorkspaceDrawerProps {
  readonly open: boolean;
  readonly authMode: AuthMode;
  readonly cwd: string | null;
  readonly focusRequest?: WorkspaceFileFocusRequest | null;
  readonly onClose: () => void;
  readonly onQuoteFile: (path: string, lines?: string) => void;
  readonly onGitStats?: (
    changedFileCount: number,
    additions: number,
    deletions: number
  ) => void;
}


export function WorkspaceDrawer(props: WorkspaceDrawerProps): React.ReactElement | null {
  const [tab, setTab] = React.useState<'tree' | 'file' | 'git'>('tree');
  const [treePath, setTreePath] = React.useState('');
  const [treeEntries, setTreeEntries] = React.useState<WorkspaceTreeEntry[]>([]);
  const [treeLoading, setTreeLoading] = React.useState(false);
  const [filePreview, setFilePreview] = React.useState<WorkspaceFileResponse | null>(null);
  const [highlightRange, setHighlightRange] = React.useState<{
    readonly start: number;
    readonly end: number;
  } | null>(null);
  const [gitStatus, setGitStatus] = React.useState<WorkspaceGitStatus | null>(null);
  const [gitDiff, setGitDiff] = React.useState<WorkspaceGitDiff | null>(null);
  const [gitDiffLoading, setGitDiffLoading] = React.useState(false);
  const [diffMode, setDiffMode] = React.useState<'unified' | 'split'>('unified');
  const [error, setError] = React.useState<string | null>(null);
  const [localApps, setLocalApps] = React.useState<readonly LocalAppDescriptor[]>([]);
  const [preferredAppId, setPreferredAppId] = React.useState<string>(() => {
    try {
      return window.localStorage.getItem('sidera.preferred-editor') ?? '';
    } catch {
      return '';
    }
  });
  const [appsMenuOpen, setAppsMenuOpen] = React.useState(false);

  const loadTree = React.useCallback(
    async (pathValue: string): Promise<void> => {
      if (!props.cwd) return;
      setTreeLoading(true);
      setError(null);
      try {
        const response = await apiFetch<WorkspaceTreeResponse>(
          `/api/workspace/tree?root=${encodeURIComponent(props.cwd)}&path=${encodeURIComponent(pathValue)}`
        );
        setTreePath(response.path);
        setTreeEntries([...response.entries]);
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setTreeLoading(false);
      }
    },
    [props.cwd]
  );

  const loadGitStatus = React.useCallback(async (): Promise<void> => {
    if (!props.cwd) return;
    try {
      const response = await apiFetch<WorkspaceGitStatus>(
        `/api/workspace/git-status?root=${encodeURIComponent(props.cwd)}`
      );
      if (Array.isArray(response.files) && typeof response.isGitRepo === 'boolean') {
        setGitStatus(response);
        props.onGitStats?.(response.files.length, 0, 0);
      }
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [props.cwd, props.onGitStats]);

  const previewFile = React.useCallback(
    async (
      pathValue: string,
      range?: { readonly start: number; readonly end: number } | null
    ): Promise<void> => {
      if (!props.cwd) return;
      setError(null);
      try {
        const response = await apiFetch<WorkspaceFileResponse>(
          `/api/workspace/file?root=${encodeURIComponent(props.cwd)}&path=${encodeURIComponent(pathValue)}`
        );
        setFilePreview(response);
        setHighlightRange(range ?? null);
        setTab('file');
      } catch (err) {
        setError(errorMessage(err));
      }
    },
    [props.cwd]
  );

  const loadGitDiff = React.useCallback(
    async (pathValue?: string): Promise<void> => {
      if (!props.cwd) return;
      setGitDiffLoading(true);
      setError(null);
      try {
        const query = `root=${encodeURIComponent(props.cwd)}${
          pathValue !== undefined ? `&path=${encodeURIComponent(pathValue)}` : ''
        }`;
        const response = await apiFetch<WorkspaceGitDiff>(`/api/workspace/git-diff?${query}`);
        if (typeof response.diff === 'string') {
          setGitDiff(response);
          const counts = parseDiffCounts(response.diff);
          if (props.onGitStats) {
            const statusCount = gitStatus?.files.length ?? 0;
            props.onGitStats(statusCount, counts.additions, counts.deletions);
          }
        }
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setGitDiffLoading(false);
      }
    },
    [props.cwd, props.onGitStats, gitStatus?.files.length]
  );

  React.useEffect(() => {
    if (!props.open || !props.cwd) return;
    void loadTree('');
    void loadGitStatus();
  }, [props.open, props.cwd, loadTree, loadGitStatus]);

  React.useEffect(() => {
    if (!props.open || props.authMode !== 'local_loopback') {
      setLocalApps([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const response = await apiFetch<LocalAppsResponse>('/api/local-apps');
        if (cancelled) return;
        const apps = Array.isArray(response.apps) ? response.apps : [];
        setLocalApps(apps.filter((app) => app.installed && (app.kind === 'editor' || app.kind === 'system')));
      } catch {
        if (!cancelled) setLocalApps([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [props.open, props.authMode]);

  React.useEffect(() => {
    if (!props.open || !props.focusRequest) return;
    const request = props.focusRequest;
    void previewFile(
      request.path,
      request.lineStart !== undefined
        ? {
            start: request.lineStart,
            end: request.lineEnd ?? request.lineStart
          }
        : null
    );
  }, [props.open, props.focusRequest?.nonce, props.focusRequest?.path, previewFile]);

  if (!props.open) return null;

  const preferredApp =
    localApps.find((app) => app.id === preferredAppId) ??
    localApps.find((app) => app.kind === 'editor') ??
    localApps[0] ??
    null;

  const openInExternal = async (app: LocalAppDescriptor): Promise<void> => {
    if (!props.cwd) return;
    try {
      await apiRequest('POST', '/api/workspace/open-local', {
        appId: app.id,
        directory: props.cwd
      });
      setPreferredAppId(app.id);
      try {
        window.localStorage.setItem('sidera.preferred-editor', app.id);
      } catch {
        // Best-effort preference persistence.
      }
      notice(`已在 ${app.name} 打开工作区`, 'ok');
    } catch (err) {
      notice(errorMessage(err), 'bad');
    }
  };

  return (
    <aside className="workspace-drawer" aria-label="工作区文件与 Git 抽屉">
      <div className="drawer-head">
        <div className="row">
          <FolderTree size={15} aria-hidden="true" />
          <strong>工作区文件与 Git</strong>
        </div>
        <div className="row wrap">
          {props.authMode === 'local_loopback' ? (
            <ExternalOpenSplit
              preferredApp={preferredApp}
              apps={localApps}
              menuOpen={appsMenuOpen}
              onMenuOpenChange={setAppsMenuOpen}
              onOpen={(app) => void openInExternal(app)}
              disabled={!props.cwd}
              menuAriaLabel="选择外部编辑器"
              menuLabel="外部打开应用"
            />
          ) : null}
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭文件抽屉"
            onClick={props.onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div className="drawer-body">
        <Tabs
          ariaLabel="工作区抽屉标签"
          active={tab}
          onChange={(next) => {
            const nextTab = next as 'tree' | 'file' | 'git';
            setTab(nextTab);
            if (nextTab === 'git' && !gitStatus) void loadGitStatus();
            if (nextTab === 'tree' && treeEntries.length === 0) void loadTree('');
          }}
          tabs={[
            { id: 'tree', label: '文件树', icon: <Folder size={13} aria-hidden="true" /> },
            { id: 'file', label: '源码预览', icon: <FileText size={13} aria-hidden="true" /> },
            {
              id: 'git',
              label: `Git 变更${gitStatus ? ` (${gitStatus.files.length})` : ''}`,
              icon: <GitBranch size={13} aria-hidden="true" />
            }
          ]}
        />
        {error ? <div className="error-text">{error}</div> : null}
        {tab === 'tree' ? (
          <WorkspaceTreeView
            treePath={treePath}
            entries={treeEntries}
            loading={treeLoading}
            onLoadTree={loadTree}
            onPreviewFile={(pathValue) => void previewFile(pathValue, null)}
            onQuoteFile={props.onQuoteFile}
          />
        ) : null}
        {tab === 'file' ? (
          filePreview ? (
            <WorkspaceFilePreview
              filePreview={filePreview}
              highlightRange={highlightRange}
              onClose={() => setFilePreview(null)}
              onQuoteFile={props.onQuoteFile}
            />
          ) : (
            <span className="small muted">在文件树中选择文件以高亮预览。</span>
          )
        ) : null}
        {tab === 'git' ? (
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
                  <div className="row wrap">
                    {gitDiff.truncated ? <span className="chip warn">已截断 256 KiB</span> : null}
                    {gitDiff.untracked ? <span className="chip">未追踪文件预览</span> : null}
                    <div className="segmented" role="group" aria-label="Diff 视图切换">
                      <button
                        type="button"
                        className={`segment ${diffMode === 'unified' ? 'active' : ''}`}
                        aria-pressed={diffMode === 'unified'}
                        onClick={() => setDiffMode('unified')}
                      >
                        Unified
                      </button>
                      <button
                        type="button"
                        className={`segment ${diffMode === 'split' ? 'active' : ''}`}
                        aria-pressed={diffMode === 'split'}
                        onClick={() => setDiffMode('split')}
                      >
                        Split
                      </button>
                    </div>
                  </div>
                </div>
                {gitDiff.diff.trim().length > 0 ? (
                  diffMode === 'unified' ? (
                    <DiffBlock diff={gitDiff.diff} />
                  ) : (
                    <SplitDiffBlock diff={gitDiff.diff} />
                  )
                ) : (
                  <span className="small muted">未发现差异内容。</span>
                )}
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </aside>
  );
}

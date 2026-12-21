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
import { ApiError, apiFetch, apiRequest, errorMessage } from '../../shared/api';
import { openContextMenu } from '../../shared/context-menu';
import { useFederation } from '../../shared/federation/FederationContext';
import { downloadWorkspacePath, uploadWorkspaceFile } from '../../shared/peer-transfer/uploads';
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
import { Modal, Spinner, Tabs, askConfirm, notice } from '../../shared/ui';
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
  readonly chatId?: string | null;
  readonly onClose: () => void;
  readonly onQuoteFile: (path: string, lines?: string) => void;
  readonly onGitStats?: (
    changedFileCount: number,
    additions: number,
    deletions: number
  ) => void;
}


export function WorkspaceDrawer(props: WorkspaceDrawerProps): React.ReactElement | null {
  const federation = useFederation();
  const [tab, setTab] = React.useState<'tree' | 'file' | 'git'>('tree');
  const uploadInputRef = React.useRef<HTMLInputElement | null>(null);
  const pendingUploadDirRef = React.useRef('');
  const [uploadingFiles, setUploadingFiles] = React.useState<number>(0);
  const [transferTarget, setTransferTarget] = React.useState<{
    readonly path: string;
    readonly kind: 'file' | 'dir';
    readonly name: string;
  } | null>(null);
  const [transferBusy, setTransferBusy] = React.useState<string | null>(null);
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

  const remoteMachines = federation.machines.filter((machine) => !machine.isSelf);
  const hasRemoteMachines = federation.isFederated && remoteMachines.length > 0;

  const requestUploadToDir = (dirPath: string): void => {
    if (!props.chatId) {
      notice('请先打开一个已绑定工作区的对话再上传文件', 'warn');
      return;
    }
    pendingUploadDirRef.current = dirPath;
    uploadInputRef.current?.click();
  };

  const handleWorkspaceFiles = async (files: readonly File[]): Promise<void> => {
    if (!props.chatId || files.length === 0) return;
    const targetDir = pendingUploadDirRef.current;
    setUploadingFiles((count) => count + files.length);
    try {
      for (const file of files) {
        await uploadWorkspaceFile({ chatId: props.chatId, file, targetDir });
        notice(`已上传 ${file.name} 到 ${targetDir || '工作区根目录'}`, 'ok');
      }
      await loadTree(targetDir || treePath);
    } catch (err) {
      notice(errorMessage(err), 'bad');
    } finally {
      setUploadingFiles((count) => Math.max(0, count - files.length));
      pendingUploadDirRef.current = '';
    }
  };

  const downloadPath = (relativePath: string): void => {
    if (!props.chatId) {
      notice('请先打开一个已绑定工作区的对话再下载', 'warn');
      return;
    }
    const name = relativePath.split('/').pop() || 'download';
    downloadWorkspacePath(props.chatId, relativePath, name);
  };

  const sendToMachine = async (
    machineId: string,
    confirmRelayOver20Mb: boolean
  ): Promise<void> => {
    if (!props.chatId || !transferTarget) return;
    setTransferBusy(machineId);
    const parentDir = transferTarget.path.includes('/')
      ? transferTarget.path.slice(0, transferTarget.path.lastIndexOf('/'))
      : '';
    try {
      await apiRequest('POST', '/api/peer-transfer/transfers', {
        targetMachineId: machineId,
        sourceChatId: props.chatId,
        sourcePath: transferTarget.path,
        targetScope: 'workspace_relative',
        targetDir: parentDir,
        ...(confirmRelayOver20Mb ? { confirmRelayOver20Mb: true } : {})
      });
      notice('已提交跨机发送任务，可在右下角传输坞查看进度', 'ok');
      setTransferTarget(null);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'relay_traffic_confirmation_required') {
        const confirmed = await askConfirm({
          title: '跨机中继流量确认',
          message: `「${transferTarget.name}」超过 20 MiB 且当前无直连通道，将经中继发送；确认继续吗？`,
          confirmLabel: '确认发送'
        });
        if (confirmed) {
          await sendToMachine(machineId, true);
          return;
        }
        notice('已保留在本地，未发送', 'info');
        return;
      }
      notice(errorMessage(err), 'bad');
    } finally {
      setTransferBusy(null);
    }
  };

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
            className="btn ghost sm"
            title="上传任意格式文件到当前目录"
            disabled={!props.chatId || uploadingFiles > 0}
            onClick={() => requestUploadToDir(treePath)}
          >
            {uploadingFiles > 0 ? '上传中…' : '上传文件'}
          </button>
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
      <input
        ref={uploadInputRef}
        type="file"
        multiple
        aria-label="上传工作区文件"
        style={{ display: 'none' }}
        onChange={(event) => {
          const files = event.target.files ? Array.from(event.target.files) : [];
          event.target.value = '';
          void handleWorkspaceFiles(files);
        }}
      />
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
            onDownloadPath={(pathValue) => downloadPath(pathValue)}
            onSendToMachine={(pathValue, kind, name) =>
              setTransferTarget({ path: pathValue, kind, name })
            }
            onUploadToDir={(pathValue) => requestUploadToDir(pathValue)}
            hasRemoteMachines={hasRemoteMachines}
          />
        ) : null}
        {tab === 'file' ? (
          filePreview ? (
            <WorkspaceFilePreview
              filePreview={filePreview}
              highlightRange={highlightRange}
              onClose={() => setFilePreview(null)}
              onQuoteFile={props.onQuoteFile}
              onUpload={(pathValue) =>
                requestUploadToDir(
                  pathValue.includes('/')
                    ? pathValue.slice(0, pathValue.lastIndexOf('/'))
                    : ''
                )
              }
              onDownload={(pathValue) => downloadPath(pathValue)}
              {...(hasRemoteMachines
                ? {
                    onSendToMachine: (pathValue: string) =>
                      setTransferTarget({
                        path: pathValue,
                        kind: 'file',
                        name: pathValue.split('/').pop() ?? pathValue
                      })
                  }
                : {})}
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
      <Modal
        open={transferTarget !== null}
        title="发送到其他机器"
        width={520}
        onClose={() => setTransferTarget(null)}
        footer={
          <button type="button" className="btn ghost" onClick={() => setTransferTarget(null)}>
            取消
          </button>
        }
      >
        <div className="col">
          <span className="small muted">
            将「{transferTarget?.name}」单遍流式发送到目标机器；若无直连且超过 20 MiB 会先确认中继流量。
          </span>
          {remoteMachines.length === 0 ? (
            <span className="small muted">尚未连接其他机器，请先在左下角「多机互联」中添加机器。</span>
          ) : (
            remoteMachines.map((machine) => (
              <button
                key={machine.machineId}
                type="button"
                className="btn subtle"
                disabled={!machine.online || transferBusy !== null}
                onClick={() => void sendToMachine(machine.machineId, false)}
              >
                {transferBusy === machine.machineId ? '正在提交…' : `发送到 ${machine.alias ?? machine.label}`}
                {machine.online ? '' : '（离线）'}
              </button>
            ))
          )}
        </div>
      </Modal>
    </aside>
  );
}

import { useEffect, useRef, useState } from 'react';
import { Check, Copy, FileDiff } from 'lucide-react';

import { chatApi, chatWorkspaceFilePreviewUrl } from '../../shared/api/client.js';
import { StudioSelect } from '../../shared/ui/StudioSelect.js';
import { firstChangedNewLine, isPreviewableImagePath } from './diffUtils.js';
import { OpenInAppButton } from './OpenInAppButton.js';
import type { TurnDiffReviewRequest } from './TurnChangesCard.js';
import { UnifiedDiffView, type DiffViewLayout } from './UnifiedDiffView.js';
import type {
  ChatTurnSnapshot,
  ChatWorkspaceChangedFile,
  ChatWorkspaceFileDiff,
  ChatWorkspaceSummary,
  ChatWorkspaceTextPreview
} from './types.js';

export interface WorkspaceDiffReviewPaneProps {
  readonly chatId: string;
  readonly chatDirectory: string | undefined;
  readonly workspaceSummary: ChatWorkspaceSummary | null;
  readonly workspaceSummaryState?: 'idle' | 'loading' | 'ready' | 'error';
  readonly turnReview: TurnDiffReviewRequest | null;
  readonly latestTurnReview?: TurnDiffReviewRequest | null;
  readonly onSelectTurnReview?: (request: TurnDiffReviewRequest) => void;
  readonly workspaceDirectoryChanged?: boolean;
  readonly onClearTurnReview: () => void;
  readonly requestedLayout?: { readonly layout: DiffViewLayout; readonly seq: number } | null;
}

type TurnSnapState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly snapshot: ChatTurnSnapshot }
  | { readonly kind: 'error'; readonly message: string };

type LivePreviewState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading'; readonly path: string }
  | { readonly kind: 'ready'; readonly path: string; readonly preview: ChatWorkspaceTextPreview }
  | { readonly kind: 'error'; readonly path: string; readonly message: string };

type LiveFileDiffState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading'; readonly path: string }
  | { readonly kind: 'ready'; readonly path: string; readonly diff: ChatWorkspaceFileDiff }
  | { readonly kind: 'error'; readonly path: string; readonly message: string };

export function WorkspaceDiffReviewPane({
  chatId,
  chatDirectory,
  workspaceSummary,
  workspaceSummaryState = 'ready',
  turnReview,
  latestTurnReview = null,
  onSelectTurnReview,
  workspaceDirectoryChanged,
  onClearTurnReview,
  requestedLayout = null
}: WorkspaceDiffReviewPaneProps) {
  const [layout, setLayout] = useState<DiffViewLayout>('unified');
  const [selectedPath, setSelectedPath] = useState<string>('');
  const [turnSnapState, setTurnSnapState] = useState<TurnSnapState>({ kind: 'idle' });
  const [livePreview, setLivePreview] = useState<LivePreviewState>({ kind: 'idle' });
  const [liveFileDiff, setLiveFileDiff] = useState<LiveFileDiffState>({ kind: 'idle' });
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (requestedLayout !== null) {
      setLayout(requestedLayout.layout);
    }
  }, [requestedLayout]);

  const ownerRef = useRef(chatId);
  ownerRef.current = chatId;

  const gitFiles: readonly ChatWorkspaceChangedFile[] =
    workspaceSummary?.git?.changedFiles ?? [];

  useEffect(() => {
    setCopied(false);
    if (turnReview !== null) {
      const target =
        turnReview.initialFilePath ?? turnReview.summary.files[0]?.file ?? '';
      setSelectedPath(target);
      return;
    }
    setSelectedPath((current) =>
      gitFiles.some((item) => item.path === current)
        ? current
        : gitFiles[0]?.path ?? ''
    );
  }, [chatId, gitFiles, turnReview]);

  useEffect(() => {
    if (turnReview === null) {
      setTurnSnapState({ kind: 'idle' });
      return;
    }
    if (turnReview.snapshot !== undefined) {
      setTurnSnapState({ kind: 'ready', snapshot: turnReview.snapshot });
      return;
    }
    const controller = new AbortController();
    setTurnSnapState({ kind: 'loading' });
    chatApi
      .getChatTurnSnapshot(turnReview.chatId, turnReview.executionId, controller.signal)
      .then((snapshot) => {
        if (controller.signal.aborted || ownerRef.current !== chatId) return;
        setTurnSnapState({ kind: 'ready', snapshot });
      })
      .catch(() => {
        if (controller.signal.aborted || ownerRef.current !== chatId) return;
        setTurnSnapState({ kind: 'error', message: '本轮快照读取失败。' });
      });
    return () => controller.abort();
  }, [chatId, turnReview]);

  const activeGitFile =
    turnReview === null
      ? gitFiles.find((item) => item.path === selectedPath) ?? gitFiles[0]
      : undefined;

  useEffect(() => {
    if (turnReview !== null || activeGitFile === undefined) {
      setLiveFileDiff({ kind: 'idle' });
      setLivePreview({ kind: 'idle' });
      return;
    }
    if (isPreviewableImagePath(activeGitFile.path)) {
      setLiveFileDiff({ kind: 'idle' });
      setLivePreview({ kind: 'idle' });
      return;
    }
    const controller = new AbortController();
    const targetPath = activeGitFile.path;
    setLiveFileDiff({ kind: 'loading', path: targetPath });
    setLivePreview({ kind: 'idle' });

    chatApi
      .getChatWorkspaceFileDiff(chatId, targetPath, controller.signal)
      .then((diff) => {
        if (controller.signal.aborted || ownerRef.current !== chatId) return;
        setLiveFileDiff({ kind: 'ready', path: targetPath, diff });
        if (
          activeGitFile.status !== 'deleted' &&
          diff.status !== 'ready' &&
          diff.status !== 'binary' &&
          diff.status !== 'too_large'
        ) {
          setLivePreview({ kind: 'loading', path: targetPath });
          chatApi
            .getChatWorkspaceFilePreviewText(chatId, targetPath, controller.signal)
            .then((preview) => {
              if (controller.signal.aborted || ownerRef.current !== chatId) return;
              setLivePreview({ kind: 'ready', path: targetPath, preview });
            })
            .catch((error: unknown) => {
              if (controller.signal.aborted || ownerRef.current !== chatId) return;
              setLivePreview({
                kind: 'error',
                path: targetPath,
                message: error instanceof Error ? error.message : '无法读取文件预览。'
              });
            });
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || ownerRef.current !== chatId) return;
        setLiveFileDiff({
          kind: 'error',
          path: targetPath,
          message: error instanceof Error ? error.message : '无法读取工作区文件差异。'
        });
      });
    return () => controller.abort();
  }, [activeGitFile, chatId, turnReview]);

  if (chatDirectory === undefined) {
    return (
      <p className="workspace-drawer__empty">
        当前对话未关联项目目录；关联工作区后可在右侧直接进行变更对比与跳转本地编辑器。
      </p>
    );
  }

  if (turnReview === null && workspaceSummary === null) {
    return (
      <p className="workspace-drawer__empty">
        {workspaceSummaryState === 'error'
          ? '当前工作区变更读取失败。'
          : workspaceSummaryState === 'ready'
            ? '当前工作区变更信息不可用。'
            : '正在读取当前工作区变更…'}
      </p>
    );
  }

  const readySnapshot =
    turnSnapState.kind === 'ready' && turnSnapState.snapshot.status === 'ready'
      ? turnSnapState.snapshot
      : null;
  const turnDirectoryChanged =
    workspaceDirectoryChanged ?? (turnReview?.workspaceDirectoryChanged === true);
  const canOpenTurnTargets = chatDirectory !== undefined && !turnDirectoryChanged;
  const turnSourceIsAuthoritative =
    readySnapshot !== null || turnReview?.summary.source === 'authoritative';

  const turnFiles =
    readySnapshot !== null
      ? readySnapshot.files
      : (turnReview?.summary.files.map((item) => ({
          file: item.file,
          status: item.status,
          additions: item.additions,
          deletions: item.deletions,
          patchStatus: 'omitted' as const,
          more: false,
          patch: undefined as string | undefined
        })) ?? []);

  const selectedTurnFile =
    turnReview !== null
      ? turnFiles.find((item) => item.file === selectedPath) ?? turnFiles[0]
      : undefined;

  const fileChoices =
    turnReview !== null
      ? turnFiles.map((item) => ({ path: item.file, label: `${item.file} (+${item.additions} -${item.deletions})` }))
      : gitFiles.map((item) => ({ path: item.path, label: `${item.path} (${item.status})` }));

  const activePath =
    turnReview !== null ? selectedTurnFile?.file : activeGitFile?.path;
  const activeStatus =
    turnReview !== null ? selectedTurnFile?.status : activeGitFile?.status;
  const workingTreePatch =
    turnReview === null &&
    liveFileDiff.kind === 'ready' &&
    liveFileDiff.path === activePath &&
    liveFileDiff.diff.status === 'ready' &&
    typeof liveFileDiff.diff.patch === 'string' &&
    liveFileDiff.diff.patch.trim() !== ''
      ? liveFileDiff.diff.patch
      : undefined;

  const activePatch = turnReview !== null ? selectedTurnFile?.patch : workingTreePatch;
  const copySource =
    turnReview !== null
      ? selectedTurnFile?.patch
      : workingTreePatch !== undefined
        ? workingTreePatch
        : livePreview.kind === 'ready' && livePreview.path === activePath
          ? livePreview.preview.content
          : undefined;
  const jumpLine = firstChangedNewLine(activePatch);

  return (
    <div className="diff-review-pane" role="region" aria-label="工作区变更对比">
      <div className="diff-review-pane__source">
        <span className="diff-review-pane__source-label">
          <FileDiff size={13} aria-hidden="true" />
          <span>
            {turnReview !== null
              ? turnReview.turnNumber !== undefined
                ? turnSourceIsAuthoritative
                  ? `第 ${turnReview.turnNumber} 轮改动快照`
                  : `第 ${turnReview.turnNumber} 轮已观测文件操作`
                : turnSourceIsAuthoritative
                  ? '本轮改动快照'
                  : '本轮已观测文件操作'
              : '当前工作区未提交变更'}
          </span>
        </span>
        <div className="diff-review-pane__mode" role="group" aria-label="变更来源切换">
          <button
            type="button"
            className={`diff-review-pane__mode-btn${turnReview !== null ? ' is-active' : ''}`}
            aria-pressed={turnReview !== null}
            disabled={turnReview === null && latestTurnReview === null}
            title={
              turnReview === null && latestTurnReview === null
                ? '当前会话暂无含文件改动的已完成轮次'
                : undefined
            }
            onClick={() => {
              if (turnReview === null && latestTurnReview !== null) {
                onSelectTurnReview?.(latestTurnReview);
              }
            }}
          >
            本轮改动
          </button>
          <button
            type="button"
            className={`diff-review-pane__mode-btn${turnReview === null ? ' is-active' : ''}`}
            aria-pressed={turnReview === null}
            onClick={onClearTurnReview}
          >
            工作区未提交改动
          </button>
        </div>
      </div>

      {fileChoices.length === 0 ? (
        <p className="workspace-drawer__empty">
          {turnReview !== null
            ? readySnapshot !== null
              ? '本轮最终无净文件变更。'
              : '当前轮快照无文件差异条目。'
            : workspaceSummary?.isGitRepo
              ? '当前工作区干净，暂无未提交变更；也可以从助手卡片点击「在侧边栏对比」。'
              : '当前目录非 Git 仓库；运行含文件改动的轮次后可从改动卡片直接对比。'}
        </p>
      ) : (
        <>
          <div className="diff-review-pane__toolbar">
            <StudioSelect
              className="diff-review-pane__select"
              ariaLabel="选择对比文件"
              size="sm"
              placeholder="选择对比文件"
              value={activePath ?? ''}
              searchable
              options={fileChoices.map((choice) => ({
                value: choice.path,
                label: choice.label
              }))}
              onChange={(path) => {
                setSelectedPath(path);
                setCopied(false);
              }}
            />

            <div className="diff-review-pane__controls">
              {turnReview !== null || activeGitFile !== undefined ? (
                <div className="diff-review-pane__mode" role="group" aria-label="对比视图格式">
                  <button
                    type="button"
                    className={`diff-review-pane__mode-btn${layout === 'unified' ? ' is-active' : ''}`}
                    aria-pressed={layout === 'unified'}
                    onClick={() => setLayout('unified')}
                  >
                    Unified
                  </button>
                  <button
                    type="button"
                    className={`diff-review-pane__mode-btn${layout === 'split' ? ' is-active' : ''}`}
                    aria-pressed={layout === 'split'}
                    onClick={() => setLayout('split')}
                  >
                    Split
                  </button>
                </div>
              ) : null}

              {copySource ? (
                <button
                  type="button"
                  className="workspace-tree__action-btn"
                  aria-label={turnReview !== null ? '复制差异内容' : '复制文件内容'}
                  title={turnReview !== null ? '复制补丁' : '复制文件内容'}
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(copySource);
                      setCopied(true);
                    } catch {
                      setCopied(false);
                    }
                  }}
                >
                  {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                </button>
              ) : null}

              {activePath !== undefined &&
              activeStatus !== 'deleted' &&
              (turnReview === null || canOpenTurnTargets) ? (
                <OpenInAppButton
                  chatId={chatId}
                  relativePath={activePath}
                  {...(jumpLine === undefined ? {} : { line: jumpLine })}
                  compact
                />
              ) : turnDirectoryChanged ? (
                <span className="diff-review-pane__dir-note">目录已变更</span>
              ) : null}
            </div>
          </div>

          <div className="diff-review-pane__body">
            {turnReview !== null ? (
              <>
                {!turnSourceIsAuthoritative ? (
                  <p className="workspace-drawer__status">
                    以下为本轮工具观测到的文件操作，非最终工作区权威快照。
                  </p>
                ) : null}
                {turnSnapState.kind === 'loading' ? (
                  <p className="workspace-drawer__status">正在加载快照差异…</p>
                ) : null}
                {turnSnapState.kind === 'error' ? (
                  <p className="workspace-drawer__status">{turnSnapState.message}</p>
                ) : null}
                {turnSnapState.kind === 'ready' && turnSnapState.snapshot.status !== 'ready' ? (
                  <p className="workspace-drawer__status">
                    当前执行快照暂不可用（{turnSnapState.snapshot.reasonCode}）。
                  </p>
                ) : null}
                {turnDirectoryChanged ? (
                  <p className="workspace-drawer__status">
                    工作区目录已变更，无法在当前目录打开历史轮次文件；仅展示本轮历史快照补丁。
                  </p>
                ) : null}
                {selectedTurnFile?.patchStatus === 'truncated' || readySnapshot?.truncated ? (
                  <p className="workspace-drawer__status">
                    补丁内容过长已截断，完整变更请在本地编辑器查看。
                  </p>
                ) : null}
                {activePath !== undefined &&
                activeStatus !== 'deleted' &&
                canOpenTurnTargets &&
                isPreviewableImagePath(activePath) ? (
                  <div className="diff-review-pane__image-preview">
                    <img
                      src={chatWorkspaceFilePreviewUrl(chatId, activePath)}
                      alt={activePath}
                      loading="lazy"
                    />
                  </div>
                ) : null}
                {activePatch ? (
                  <UnifiedDiffView
                    patch={activePatch}
                    layout={layout}
                    filePath={activePath}
                  />
                ) : turnSnapState.kind !== 'loading' ? (
                  <p className="workspace-drawer__empty">
                    {selectedTurnFile?.patchStatus === 'omitted'
                      ? '补丁正文已省略（二进制文件或超过单轮快照上限）。'
                      : '该文件在此轮快照中未返回文本补丁正文。'}
                  </p>
                ) : null}
              </>
            ) : activeGitFile !== undefined ? (
              isPreviewableImagePath(activeGitFile.path) ? (
                <div className="diff-review-pane__image-preview">
                  <img
                    src={chatWorkspaceFilePreviewUrl(chatId, activeGitFile.path)}
                    alt={activeGitFile.path}
                    loading="lazy"
                  />
                </div>
              ) : workingTreePatch !== undefined ? (
                <UnifiedDiffView
                  patch={workingTreePatch}
                  layout={layout}
                  filePath={activeGitFile.path}
                />
              ) : liveFileDiff.kind === 'loading' ? (
                <p className="workspace-drawer__status">正在计算工作区文件差异…</p>
              ) : liveFileDiff.kind === 'ready' && liveFileDiff.diff.status === 'binary' ? (
                <p className="workspace-drawer__empty">
                  该文件为二进制或非 UTF-8 文件，暂不支持文本 Diff 对比。
                </p>
              ) : liveFileDiff.kind === 'ready' && liveFileDiff.diff.status === 'too_large' ? (
                <p className="workspace-drawer__empty">
                  文件或差异补丁超过 256 KiB 对比上限，请在本地编辑器查看。
                </p>
              ) : activeGitFile.status === 'deleted' ? (
                <p className="workspace-drawer__empty">
                  <code>{activeGitFile.path}</code> 已从工作区删除。
                </p>
              ) : liveFileDiff.kind === 'error' && livePreview.kind !== 'ready' ? (
                <p className="workspace-drawer__status">{liveFileDiff.message}</p>
              ) : livePreview.kind === 'loading' ? (
                <p className="workspace-drawer__status">正在读取只读文件内容…</p>
              ) : livePreview.kind === 'error' ? (
                <p className="workspace-drawer__status">{livePreview.message}</p>
              ) : livePreview.kind === 'ready' ? (
                <div className="diff-review-pane__live-file">
                  <p className="diff-review-pane__live-note">
                    实时工作区只读内容（{activeGitFile.status}
                    {livePreview.preview.truncated ? ' · 已按 256 KiB 上限截断' : ''}）
                  </p>
                  <pre className="diff-review-pane__pre">{livePreview.preview.content}</pre>
                </div>
              ) : null
            ) : null}
          </div>
        </>
      )}
    </div>
  );
}

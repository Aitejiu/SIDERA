import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  Copy,
  FileCode2,
  Maximize2,
  X
} from 'lucide-react';

import {
  chatApi,
  chatWorkspaceFilePreviewUrl
} from '../../shared/api/client.js';
import {
  firstChangedNewLine,
  isPreviewableImagePath,
  leafFileName
} from './diffUtils.js';
import { OpenInAppButton } from './OpenInAppButton.js';
import { UnifiedDiffView } from './UnifiedDiffView.js';
import type {
  ChatTurnChangesSummary,
  ChatTurnSnapshot,
  ChatTurnSnapshotFile,
  ChatTurnSnapshotFileStatus
} from './types.js';

export interface TurnDiffReviewRequest {
  readonly chatId: string;
  readonly executionId: string;
  readonly turnNumber?: number;
  readonly summary: ChatTurnChangesSummary;
  readonly snapshot?: ChatTurnSnapshot;
  readonly initialFilePath?: string;
  readonly workspaceDirectoryChanged?: boolean;
}

export interface TurnChangesCardProps {
  readonly chatId: string;
  readonly executionId: string;
  readonly turnNumber?: number;
  readonly summary: ChatTurnChangesSummary;
  readonly hasWorkspaceDirectory?: boolean;
  readonly workspaceDirectoryChanged?: boolean;
  readonly loadSnapshot?: (
    chatId: string,
    executionId: string,
    signal: AbortSignal
  ) => Promise<ChatTurnSnapshot>;
  readonly onOpenDiffInDrawer?: (request: TurnDiffReviewRequest) => void;
}

type SnapshotLoadState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly snapshot: ChatTurnSnapshot }
  | { readonly kind: 'error'; readonly message: string };

function summaryHeadline(summary: ChatTurnChangesSummary): string {
  if (summary.source === 'observed_tools') {
    return `已观测文件操作 ${summary.fileCount} 项`;
  }
  const first = summary.files[0];
  if (summary.fileCount === 1 && first !== undefined) {
    const name = leafFileName(first.file);
    if (first.status === 'added') return `已新建 ${name}`;
    if (first.status === 'deleted') return `已删除 ${name}`;
    return `已编辑 ${name}`;
  }
  return `已编辑 ${summary.fileCount}${summary.more ? '+' : ''} 个文件`;
}

function summaryFromSnapshot(snapshot: ChatTurnSnapshot): ChatTurnChangesSummary {
  const files = snapshot.status === 'ready' ? snapshot.files : [];
  return {
    source: 'authoritative',
    fileCount: files.length,
    additions: files.reduce((sum, item) => sum + item.additions, 0),
    deletions: files.reduce((sum, item) => sum + item.deletions, 0),
    more: snapshot.status === 'ready' ? snapshot.more : false,
    truncated: snapshot.status === 'ready' ? snapshot.truncated : false,
    files: files.map((item) => ({
      file: item.file,
      status: item.status,
      additions: item.additions,
      deletions: item.deletions
    }))
  };
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const selector =
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
  return [...container.querySelectorAll<HTMLElement>(selector)].filter((element) => {
    if (element.hasAttribute('hidden') || element.getAttribute('aria-hidden') === 'true') {
      return false;
    }
    const style = window.getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden';
  });
}

function statusBadgeCode(status: ChatTurnSnapshotFileStatus): string {
  return status === 'added' ? 'A' : status === 'deleted' ? 'D' : 'M';
}

export function TurnChangesCard({
  chatId,
  executionId,
  turnNumber,
  summary,
  hasWorkspaceDirectory = true,
  workspaceDirectoryChanged = false,
  loadSnapshot,
  onOpenDiffInDrawer
}: TurnChangesCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [snapshotState, setSnapshotState] = useState<SnapshotLoadState>({ kind: 'idle' });
  const [expandedFiles, setExpandedFiles] = useState<ReadonlySet<string>>(() => new Set());
  const [copiedFile, setCopiedFile] = useState<string | null>(null);
  const [brokenImages, setBrokenImages] = useState<ReadonlySet<string>>(() => new Set());
  const [lightboxPath, setLightboxPath] = useState<string | null>(null);

  const ownerRef = useRef(`${chatId}\u0000${executionId}`);
  const controllerRef = useRef<AbortController | null>(null);
  const lightboxTriggerRef = useRef<HTMLButtonElement | null>(null);
  const lightboxRef = useRef<HTMLDivElement | null>(null);
  const lightboxCloseRef = useRef<HTMLButtonElement | null>(null);
  const canOpenWorkspaceTargets = hasWorkspaceDirectory && !workspaceDirectoryChanged;

  useEffect(() => {
    if (!canOpenWorkspaceTargets) {
      setLightboxPath(null);
    }
  }, [canOpenWorkspaceTargets]);

  useEffect(() => {
    ownerRef.current = `${chatId}\u0000${executionId}`;
    controllerRef.current?.abort();
    controllerRef.current = null;
    setExpanded(false);
    setSnapshotState({ kind: 'idle' });
    setExpandedFiles(new Set());
    setCopiedFile(null);
    setBrokenImages(new Set());
    setLightboxPath(null);
    return () => {
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, [chatId, executionId]);

  useEffect(() => {
    if (lightboxPath === null) return;
    const dialog = lightboxRef.current;
    lightboxCloseRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        const menu = document.querySelector('[data-open-in-app-menu]');
        if (menu !== null) return;
        event.preventDefault();
        event.stopPropagation();
        setLightboxPath(null);
        window.requestAnimationFrame(() => lightboxTriggerRef.current?.focus());
        return;
      }
      if (event.key !== 'Tab' || dialog === null) return;
      const active = document.activeElement as HTMLElement | null;
      if (active?.closest('[data-open-in-app-menu]')) return;
      const focusables = getFocusableElements(dialog);
      if (focusables.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      if (event.shiftKey && (active === first || active === null || !dialog.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || active === null || !dialog.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as HTMLElement | null;
      if (target === null || dialog === null) return;
      if (dialog.contains(target) || target.closest('[data-open-in-app-menu]')) return;
      (lightboxCloseRef.current ?? dialog).focus();
    };
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('focusin', onFocusIn);
    };
  }, [lightboxPath]);

  const fetchSnapshot = useCallback(async () => {
    if (snapshotState.kind === 'loading') return;
    if (snapshotState.kind === 'ready' && snapshotState.snapshot.status === 'ready') return;
    const owner = `${chatId}\u0000${executionId}`;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setSnapshotState({ kind: 'loading' });
    try {
      const loader =
        loadSnapshot ??
        ((nextChatId: string, nextExecutionId: string, signal: AbortSignal) =>
          chatApi.getChatTurnSnapshot(nextChatId, nextExecutionId, signal));
      const result = await loader(chatId, executionId, controller.signal);
      if (controller.signal.aborted || ownerRef.current !== owner) return;
      setSnapshotState({ kind: 'ready', snapshot: result });
      if (result.status === 'ready' && result.files.length === 1 && result.files[0]) {
        setExpandedFiles(new Set([result.files[0].file]));
      }
    } catch {
      if (controller.signal.aborted || ownerRef.current !== owner) return;
      setSnapshotState({ kind: 'error', message: '本轮详细差异读取失败。' });
    }
  }, [chatId, executionId, loadSnapshot, snapshotState]);

  const snapshotNeedsReload =
    snapshotState.kind === 'idle' ||
    snapshotState.kind === 'error' ||
    (snapshotState.kind === 'ready' && snapshotState.snapshot.status !== 'ready');

  const toggleCard = () => {
    const next = !expanded;
    setExpanded(next);
    if (next && snapshotNeedsReload) {
      void fetchSnapshot();
    }
  };

  const toggleFileRow = (filePath: string) => {
    setExpandedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(filePath)) next.delete(filePath);
      else next.add(filePath);
      return next;
    });
  };

  const openDiffInSidebar = (initialFilePath?: string) => {
    onOpenDiffInDrawer?.({
      chatId,
      executionId,
      ...(turnNumber === undefined ? {} : { turnNumber }),
      summary: displaySummary,
      ...(snapshotState.kind === 'ready' ? { snapshot: snapshotState.snapshot } : {}),
      ...(initialFilePath === undefined ? {} : { initialFilePath }),
      ...(workspaceDirectoryChanged ? { workspaceDirectoryChanged: true } : {})
    });
  };

  const copyPatch = async (filePath: string, patch: string) => {
    try {
      await navigator.clipboard.writeText(patch);
      setCopiedFile(filePath);
    } catch {
      setCopiedFile(null);
    }
  };

  const readySnapshot =
    snapshotState.kind === 'ready' && snapshotState.snapshot.status === 'ready'
      ? snapshotState.snapshot
      : null;
  const authoritativeEmpty = readySnapshot !== null && readySnapshot.files.length === 0;
  const displaySummary =
    readySnapshot !== null
      ? summary.source === 'authoritative' && summary.fileCount > 0
        ? summary
        : summaryFromSnapshot(readySnapshot)
      : summary;
  const rows: readonly {
    readonly file: string;
    readonly status: ChatTurnSnapshotFileStatus;
    readonly additions: number;
    readonly deletions: number;
    readonly detail?: ChatTurnSnapshotFile;
  }[] = authoritativeEmpty
    ? []
    : readySnapshot !== null && readySnapshot.files.length > 0
      ? readySnapshot.files.map((item) => ({
          file: item.file,
          status: item.status,
          additions: item.additions,
          deletions: item.deletions,
          detail: item
        }))
      : summary.files.map((item) => ({
          file: item.file,
          status: item.status,
          additions: item.additions,
          deletions: item.deletions
        }));

  const headerOpenTarget =
    displaySummary.fileCount === 1 &&
    displaySummary.files[0] !== undefined &&
    displaySummary.files[0].status !== 'deleted'
      ? displaySummary.files[0].file
      : undefined;

  return (
    <section className="turn-changes-card" aria-label="本轮文件改动摘要">
      <div className="turn-changes-card__bar">
        <button
          type="button"
          className="turn-changes-card__toggle"
          aria-expanded={expanded}
          onClick={toggleCard}
        >
          {expanded ? (
            <ChevronDown size={14} aria-hidden="true" />
          ) : (
            <ChevronRight size={14} aria-hidden="true" />
          )}
          <span className="turn-changes-card__title">
            {authoritativeEmpty ? '本轮最终无净文件变更' : summaryHeadline(displaySummary)}
          </span>
          {!authoritativeEmpty && displaySummary.source === 'authoritative' ? (
            <span className="turn-changes-card__stats tabular-nums">
              <span className="turn-changes__add">+{displaySummary.additions}</span>
              <span className="turn-changes__del">-{displaySummary.deletions}</span>
            </span>
          ) : null}
        </button>

        <div className="turn-changes-card__actions">
          {onOpenDiffInDrawer ? (
            <button
              type="button"
              className="quiet-button turn-changes-card__sidebar-btn"
              onClick={() => openDiffInSidebar()}
            >
              <Columns2 size={12} aria-hidden="true" />
              <span>在侧边栏对比</span>
            </button>
          ) : null}
          {workspaceDirectoryChanged ? (
            <span
              className="turn-changes-card__dir-note"
              title="工作区目录已变更，无法在当前目录打开历史轮次文件"
            >
              目录已变更
            </span>
          ) : canOpenWorkspaceTargets ? (
            <OpenInAppButton
              chatId={chatId}
              {...(headerOpenTarget === undefined ? {} : { relativePath: headerOpenTarget })}
            />
          ) : null}
        </div>
      </div>

      {expanded ? (
        <div className="turn-changes-card__body">
          {snapshotState.kind === 'loading' ? (
            <p className="turn-changes-card__status" role="status">
              正在按需加载完整差异快照…
            </p>
          ) : null}
          {workspaceDirectoryChanged ? (
            <p className="turn-changes-card__status" role="status">
              工作区目录已变更，仅展示本轮历史快照补丁；无法在当前目录打开历史轮次文件。
            </p>
          ) : null}
          {authoritativeEmpty ? (
            <p className="turn-changes-card__status" role="status">
              本轮最终无净文件变更（权威快照）。
            </p>
          ) : null}
          {snapshotState.kind === 'error' ? (
            <p className="turn-changes-card__status" role="alert">
              {snapshotState.message}（仅展示终态摘要计数）
              <button
                type="button"
                className="quiet-button turn-changes-card__retry"
                onClick={() => void fetchSnapshot()}
              >
                重试
              </button>
            </p>
          ) : null}
          {snapshotState.kind === 'ready' && snapshotState.snapshot.status !== 'ready' ? (
            <p className="turn-changes-card__status" role="status">
              详细文本补丁暂不可用（{snapshotState.snapshot.reasonCode}），以下为改动文件摘要。
              <button
                type="button"
                className="quiet-button turn-changes-card__retry"
                onClick={() => void fetchSnapshot()}
              >
                重试
              </button>
            </p>
          ) : null}

          <ul className="turn-changes-card__files">
            {rows.map((row) => {
              const detail = row.detail;
              const isFileOpen = expandedFiles.has(row.file);
              const firstLine = firstChangedNewLine(detail?.patch);
              const isImage = isPreviewableImagePath(row.file) && row.status !== 'deleted';
              const previewBroken = brokenImages.has(row.file);
              return (
                <li key={row.file} className="turn-changes-card__file">
                  <div className="turn-changes-card__file-head">
                    <button
                      type="button"
                      className="turn-changes-card__file-toggle"
                      aria-expanded={isFileOpen}
                      onClick={() => toggleFileRow(row.file)}
                    >
                      <span
                        className={`workspace-git-badge workspace-git-badge--${row.status}`}
                        title={row.status}
                      >
                        {statusBadgeCode(row.status)}
                      </span>
                      <code className="turn-changes-card__path" title={row.file}>
                        {row.file}
                      </code>
                      <span className="turn-changes-card__counts tabular-nums">
                        <span className="turn-changes__add">+{row.additions}</span>
                        <span className="turn-changes__del">-{row.deletions}</span>
                      </span>
                    </button>

                    <div className="turn-changes-card__file-actions">
                      {detail?.patch ? (
                        <button
                          type="button"
                          className="workspace-tree__action-btn"
                          aria-label={`复制 ${row.file} 补丁`}
                          title="复制补丁"
                          onClick={() => void copyPatch(row.file, detail.patch!)}
                        >
                          {copiedFile === row.file ? (
                            <Check size={12} aria-hidden="true" />
                          ) : (
                            <Copy size={12} aria-hidden="true" />
                          )}
                        </button>
                      ) : null}
                      {onOpenDiffInDrawer ? (
                        <button
                          type="button"
                          className="quiet-button turn-changes-card__row-diff-btn"
                          onClick={() => openDiffInSidebar(row.file)}
                        >
                          在侧边栏对比
                        </button>
                      ) : null}
                      {canOpenWorkspaceTargets && row.status !== 'deleted' ? (
                        <OpenInAppButton
                          chatId={chatId}
                          relativePath={row.file}
                          {...(firstLine === undefined ? {} : { line: firstLine })}
                          compact
                        />
                      ) : null}
                    </div>
                  </div>

                  {isImage && canOpenWorkspaceTargets ? (
                    <div className="turn-changes-card__image-box">
                      {!previewBroken ? (
                        <button
                          type="button"
                          className="turn-changes-card__thumb-btn"
                          aria-label={`放大预览图片 ${row.file}`}
                          onClick={(event) => {
                            lightboxTriggerRef.current = event.currentTarget;
                            setLightboxPath(row.file);
                          }}
                        >
                          <img
                            className="turn-changes-card__thumb"
                            src={chatWorkspaceFilePreviewUrl(chatId, row.file)}
                            alt={row.file}
                            loading="lazy"
                            onError={() =>
                              setBrokenImages((prev) => new Set(prev).add(row.file))
                            }
                          />
                          <span className="turn-changes-card__zoom-chip">
                            <Maximize2 size={11} aria-hidden="true" />
                            <span>预览大图</span>
                          </span>
                        </button>
                      ) : (
                        <div className="turn-changes-card__image-fallback">
                          <FileCode2 size={14} aria-hidden="true" />
                          <span>无法内嵌预览此图片，可直接在本机应用中打开：</span>
                          <OpenInAppButton chatId={chatId} relativePath={row.file} />
                        </div>
                      )}
                    </div>
                  ) : null}

                  {isFileOpen ? (
                    <div className="turn-changes-card__diff-wrap">
                      {detail?.patch ? (
                        <>
                          {detail.patchStatus === 'truncated' ? (
                            <p className="turn-changes-card__note">
                              补丁已按安全预算截断；完整变更请在右侧对比或本地编辑器查看。
                            </p>
                          ) : null}
                          <UnifiedDiffView patch={detail.patch} filePath={row.file} />
                        </>
                      ) : snapshotState.kind === 'loading' ? (
                        <p className="turn-changes-card__note">正在加载补丁正文…</p>
                      ) : (
                        <p className="turn-changes-card__note">
                          {detail?.patchStatus === 'omitted'
                            ? '此文件差异正文已省略（二进制文件或超过单轮快照上限）。'
                            : '当前无内联补丁文本，可使用「在侧边栏对比」或本地打开查看最新文件。'}
                        </p>
                      )}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>

          {readySnapshot?.truncated || readySnapshot?.more ? (
            <p className="turn-changes-card__note">
              部分文件差异已按预算截断或限流；摘要保留全部已观测变动范围。
            </p>
          ) : null}
        </div>
      ) : null}

      {lightboxPath !== null && canOpenWorkspaceTargets ? (
        <div
          className="image-lightbox-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`图片预览 ${lightboxPath}`}
          onClick={() => {
            setLightboxPath(null);
            window.requestAnimationFrame(() => lightboxTriggerRef.current?.focus());
          }}
        >
          <div
            ref={lightboxRef}
            className="image-lightbox"
            tabIndex={-1}
            onClick={(event) => event.stopPropagation()}
          >
            <header className="image-lightbox__head">
              <code>{lightboxPath}</code>
              <div className="image-lightbox__actions">
                <OpenInAppButton chatId={chatId} relativePath={lightboxPath} />
                <button
                  ref={lightboxCloseRef}
                  type="button"
                  className="quiet-button"
                  aria-label="关闭图片预览"
                  onClick={() => {
                    setLightboxPath(null);
                    window.requestAnimationFrame(() => lightboxTriggerRef.current?.focus());
                  }}
                >
                  <X size={14} aria-hidden="true" />
                  <span>关闭</span>
                </button>
              </div>
            </header>
            <div className="image-lightbox__stage">
              <img
                src={chatWorkspaceFilePreviewUrl(chatId, lightboxPath)}
                alt={lightboxPath}
              />
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}

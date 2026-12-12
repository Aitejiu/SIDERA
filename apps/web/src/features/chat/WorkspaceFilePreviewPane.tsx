import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Check, Clipboard, Code2, Image as ImageIcon, LoaderCircle, Plus } from 'lucide-react';

import { ApiError, chatApi } from '../../shared/api/client.js';
import { highlightCode } from '../../shared/ui/codeHighlight.js';
import { fileLabel, type WorkspaceFileTarget } from './MarkdownFileLink.js';
import { getPreferredLocalAppId } from './OpenInAppButton.js';
import { workspaceImageUrl } from './ZoomableImage.js';

export interface WorkspaceFilePreviewPaneProps {
  readonly chatId: string;
  readonly chatDirectory?: string;
  readonly target: WorkspaceFileTarget;
  readonly onBack: () => void;
  readonly onAddProjectRef: (target: WorkspaceFileTarget) => void;
}

const IMAGE_EXTENSIONS = /\.(?:png|jpe?g|gif|webp|svg)$/i;

function languageForPath(path: string): string {
  const extension = path.split('.').pop()?.toLowerCase() ?? '';
  return extension;
}

function formatWorkspacePreviewError(error: unknown, requestedPath: string): string {
  if (error instanceof ApiError) {
    switch (error.reasonCode) {
      case 'workspace_path_not_found':
        return `未在当前工作区找到文件「${requestedPath}」（可能尚未创建、已移动或位于其他分支）。`;
      case 'workspace_path_ambiguous':
        return error.message;
      case 'workspace_binary_file_unsupported':
      case 'workspace_file_binary':
        return '该文件为二进制或非 UTF-8 编码文件，暂不支持文本预览，可点击右上角「在编辑器打开」。';
      case 'workspace_preview_too_large':
      case 'workspace_file_too_large':
        return '文件体积超过预览上限，可点击右上角「在编辑器打开」。';
      case 'workspace_symlink_refused':
        return '出于安全限制，暂不支持预览工作区内的符号链接文件。';
      case 'workspace_not_a_file':
        return '目标路径是目录而非普通文件，无法预览。';
      case 'workspace_unsupported_file_type':
        return '仅支持预览工作区内的常规文件。';
      case 'project_not_authorized':
      case 'workspace_not_authorized':
        return '当前工作区未在授权范围内，无法预览文件。';
      case 'workspace_no_directory':
        return '当前对话尚未关联工作区目录。';
      case 'workspace_path_invalid':
        return '文件路径无效或包含不支持的字符。';
      case 'local_app_unavailable':
        return '所选本机应用不可用，请在右上角下拉菜单重新选择。';
      case 'local_open_failed':
        return '在本地编辑器打开失败，请确认编辑器已安装且文件存在。';
      default:
        break;
    }
  }
  const raw = error instanceof Error ? error.message : String(error);
  if (/does not exist|ENOENT/i.test(raw)) {
    return `未在当前工作区找到文件「${requestedPath}」（可能尚未创建、已移动或位于其他分支）。`;
  }
  if (/binary|UTF-8/i.test(raw)) {
    return '该文件为二进制或非 UTF-8 编码文件，暂不支持文本预览，可点击右上角「在编辑器打开」。';
  }
  if (/too large|exceeds maximum/i.test(raw)) {
    return '文件体积超过预览上限，可点击右上角「在编辑器打开」。';
  }
  return raw;
}

export function WorkspaceFilePreviewPane({
  chatId,
  chatDirectory,
  target,
  onBack,
  onAddProjectRef
}: WorkspaceFilePreviewPaneProps) {
  const [state, setState] = useState<
    | { readonly status: 'loading' }
    | {
        readonly status: 'ready';
        readonly resolvedPath: string;
        readonly content: string;
        readonly truncated: boolean;
      }
    | { readonly status: 'error'; readonly message: string }
  >({ status: 'loading' });
  const [openError, setOpenError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [copied, setCopied] = useState(false);
  const [selectedRange, setSelectedRange] = useState<{
    readonly lineStart?: number;
    readonly lineEnd?: number;
  }>({ lineStart: target.lineStart, lineEnd: target.lineEnd });
  const lineRefs = useRef(new Map<number, HTMLDivElement>());
  const anchorLineRef = useRef<number | undefined>(target.lineStart);
  const isImage = IMAGE_EXTENSIONS.test(target.relativePath);

  useEffect(() => {
    setSelectedRange({ lineStart: target.lineStart, lineEnd: target.lineEnd });
    anchorLineRef.current = target.lineStart;
  }, [target.lineEnd, target.lineStart, target.relativePath]);

  useEffect(() => {
    setOpenError(null);
    if (isImage) {
      setState({
        status: 'ready',
        resolvedPath: target.relativePath,
        content: '',
        truncated: false
      });
      return;
    }
    const controller = new AbortController();
    setState({ status: 'loading' });
    void chatApi
      .getChatWorkspaceFilePreviewText(chatId, target.relativePath, controller.signal)
      .then((preview) => {
        if (controller.signal.aborted) return;
        const resolvedPath =
          typeof preview.path === 'string' && preview.path.trim() !== ''
            ? preview.path
            : target.relativePath;
        setState({
          status: 'ready',
          resolvedPath,
          content: preview.content,
          truncated: preview.truncated
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setState({
          status: 'error',
          message: formatWorkspacePreviewError(error, target.relativePath)
        });
      });
    return () => controller.abort();
  }, [chatId, isImage, target.relativePath]);

  const activeRelativePath =
    state.status === 'ready' ? state.resolvedPath : target.relativePath;
  const language = languageForPath(activeRelativePath);
  const lineTokens = useMemo(() => {
    if (state.status !== 'ready' || isImage) return [] as Array<Array<{ kind: string; text: string }>>;
    const tokens = highlightCode(state.content, language);
    const rows: Array<Array<{ kind: string; text: string }>> = [[]];
    for (const token of tokens) {
      const parts = token.text.split('\n');
      parts.forEach((part, index) => {
        if (index > 0) rows.push([]);
        if (part !== '') rows[rows.length - 1]!.push({ kind: token.kind, text: part });
      });
    }
    return rows;
  }, [isImage, language, state]);

  const effectiveTarget: WorkspaceFileTarget = {
    relativePath: activeRelativePath,
    ...(selectedRange.lineStart === undefined
      ? {}
      : { lineStart: selectedRange.lineStart, lineEnd: selectedRange.lineEnd })
  };

  useEffect(() => {
    if (effectiveTarget.lineStart === undefined) return;
    const element = lineRefs.current.get(effectiveTarget.lineStart);
    element?.scrollIntoView?.({ block: 'center' });
  }, [effectiveTarget.lineStart, state.status]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const selectLine = (lineNumber: number, shiftKey: boolean) => {
    if (shiftKey) {
      const anchor = anchorLineRef.current ?? selectedRange.lineStart ?? lineNumber;
      setSelectedRange({
        lineStart: Math.min(anchor, lineNumber),
        lineEnd: Math.max(anchor, lineNumber)
      });
      return;
    }
    anchorLineRef.current = lineNumber;
    setSelectedRange({ lineStart: lineNumber, lineEnd: lineNumber });
  };

  const openExternal = async () => {
    if (opening) return;
    setOpening(true);
    setOpenError(null);
    const preferredAppId = getPreferredLocalAppId();
    try {
      await chatApi.openLocalWorkspaceTarget(chatId, {
        relativePath: activeRelativePath,
        ...(effectiveTarget.lineStart === undefined ? {} : { line: effectiveTarget.lineStart }),
        ...(preferredAppId === null ? {} : { appId: preferredAppId })
      });
    } catch (error) {
      setOpenError(formatWorkspacePreviewError(error, activeRelativePath));
    } finally {
      setOpening(false);
    }
  };

  const copyRelativePath = async () => {
    try {
      await navigator.clipboard.writeText(activeRelativePath);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  return (
    <section className="workspace-file-preview" aria-label="工作区文件预览">
      <header className="workspace-file-preview__head">
        <button type="button" className="quiet-button" onClick={onBack}>
          <ArrowLeft size={13} aria-hidden="true" />
          返回文件树
        </button>
        <code className="workspace-file-preview__path" title={fileLabel(effectiveTarget)}>
          {fileLabel(effectiveTarget)}
        </code>
        <div className="workspace-file-preview__actions">
          <button
            type="button"
            className="quiet-button"
            onClick={() =>
              onAddProjectRef({
                relativePath: effectiveTarget.relativePath,
                ...(effectiveTarget.lineStart === undefined
                  ? {}
                  : { lineStart: effectiveTarget.lineStart, lineEnd: effectiveTarget.lineEnd })
              })
            }
          >
            <Plus size={13} aria-hidden="true" />@ 引用到输入框
          </button>
          <button
            type="button"
            className="quiet-button"
            aria-label="复制相对路径"
            title={`复制相对路径 ${activeRelativePath}`}
            onClick={() => void copyRelativePath()}
          >
            {copied ? <Check size={13} aria-hidden="true" /> : <Clipboard size={13} aria-hidden="true" />}
            {copied ? '已复制' : '复制相对路径'}
          </button>
          <button
            type="button"
            className="quiet-button"
            disabled={opening}
            onClick={() => void openExternal()}
          >
            <Code2 size={13} aria-hidden="true" />
            在编辑器打开
          </button>
        </div>
      </header>
      {openError !== null ? (
        <p className="form-error" role="alert">
          {openError}
        </p>
      ) : null}
      {state.status === 'loading' ? (
        <p className="workspace-file-preview__status" role="status">
          <LoaderCircle size={14} className="spin" aria-hidden="true" />
          正在读取文件…
        </p>
      ) : state.status === 'error' ? (
        <p className="workspace-file-preview__status workspace-file-preview__status--error" role="alert">
          读取失败：{state.message}
        </p>
      ) : isImage ? (
        <div className="workspace-file-preview__image">
          <ImageIcon size={18} aria-hidden="true" />
          <img
            src={workspaceImageUrl(chatId, target.relativePath)}
            alt={target.relativePath}
          />
        </div>
      ) : (
        <div className="workspace-file-preview__code" role="region" aria-label="文件源码">
          {lineTokens.map((tokens, index) => {
            const lineNumber = index + 1;
            const highlighted =
              effectiveTarget.lineStart !== undefined &&
              lineNumber >= effectiveTarget.lineStart &&
              lineNumber <= (effectiveTarget.lineEnd ?? effectiveTarget.lineStart);
            return (
              <div
                key={lineNumber}
                ref={(node) => {
                  if (node === null) lineRefs.current.delete(lineNumber);
                  else lineRefs.current.set(lineNumber, node);
                }}
                className={`workspace-file-preview__line${highlighted ? ' is-highlighted-line' : ''}`}
                data-line={lineNumber}
              >
                <button
                  type="button"
                  className="workspace-file-preview__ln tabular-nums"
                  aria-label={`选择第 ${lineNumber} 行`}
                  aria-pressed={highlighted}
                  onClick={(event) => selectLine(lineNumber, event.shiftKey)}
                >
                  {lineNumber}
                </button>
                <code>
                  {tokens.map((token, tokenIndex) => (
                    <span
                      key={tokenIndex}
                      className={`chat-code__token chat-code__token--${token.kind}`}
                    >
                      {token.text}
                    </span>
                  ))}
                  {tokens.length === 0 ? '\u00A0' : null}
                </code>
              </div>
            );
          })}
          {state.truncated ? (
            <p className="workspace-file-preview__status" role="status">
              文件较大，预览已截断。
            </p>
          ) : null}
        </div>
      )}
      {chatDirectory !== undefined ? (
        <p className="workspace-file-preview__hint sr-only">完整路径：{chatDirectory}</p>
      ) : null}
    </section>
  );
}

import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ExternalLink, Image as ImageIcon, LoaderCircle, Plus } from 'lucide-react';

import { chatApi } from '../../shared/api/client.js';
import { highlightCode } from '../../shared/ui/codeHighlight.js';
import type { WorkspaceFileTarget } from './MarkdownFileLink.js';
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

export function WorkspaceFilePreviewPane({
  chatId,
  chatDirectory,
  target,
  onBack,
  onAddProjectRef
}: WorkspaceFilePreviewPaneProps) {
  const [state, setState] = useState<
    | { readonly status: 'loading' }
    | { readonly status: 'ready'; readonly content: string; readonly truncated: boolean }
    | { readonly status: 'error'; readonly message: string }
  >({ status: 'loading' });
  const [openError, setOpenError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const lineRefs = useRef(new Map<number, HTMLDivElement>());
  const isImage = IMAGE_EXTENSIONS.test(target.relativePath);

  useEffect(() => {
    if (isImage) {
      setState({ status: 'ready', content: '', truncated: false });
      return;
    }
    const controller = new AbortController();
    setState({ status: 'loading' });
    void chatApi
      .getChatWorkspaceFilePreviewText(chatId, target.relativePath, controller.signal)
      .then((preview) => {
        if (controller.signal.aborted) return;
        setState({ status: 'ready', content: preview.content, truncated: preview.truncated });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setState({
          status: 'error',
          message: error instanceof Error ? error.message : String(error)
        });
      });
    return () => controller.abort();
  }, [chatId, isImage, target.relativePath]);

  const language = languageForPath(target.relativePath);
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

  useEffect(() => {
    if (target.lineStart === undefined) return;
    const element = lineRefs.current.get(target.lineStart);
    element?.scrollIntoView?.({ block: 'center' });
  }, [state.status, target.lineStart]);

  const openExternal = async () => {
    if (opening) return;
    setOpening(true);
    setOpenError(null);
    try {
      await chatApi.openLocalWorkspaceTarget(chatId, {
        relativePath: target.relativePath,
        ...(target.lineStart === undefined ? {} : { line: target.lineStart })
      });
    } catch (error) {
      setOpenError(error instanceof Error ? error.message : String(error));
    } finally {
      setOpening(false);
    }
  };

  return (
    <section className="workspace-file-preview" aria-label="工作区文件预览">
      <header className="workspace-file-preview__head">
        <button type="button" className="quiet-button" onClick={onBack}>
          <ArrowLeft size={13} aria-hidden="true" />
          返回文件树
        </button>
        <code className="workspace-file-preview__path" title={target.relativePath}>
          {target.relativePath}
          {target.lineStart === undefined ? '' : `:${target.lineStart}-${target.lineEnd}`}
        </code>
        <div className="workspace-file-preview__actions">
          <button
            type="button"
            className="quiet-button"
            onClick={() =>
              onAddProjectRef({
                relativePath: target.relativePath,
                ...(target.lineStart === undefined
                  ? {}
                  : { lineStart: target.lineStart, lineEnd: target.lineEnd })
              })
            }
          >
            <Plus size={13} aria-hidden="true" />@ 引用到输入框
          </button>
          <button
            type="button"
            className="quiet-button"
            disabled={opening}
            onClick={() => void openExternal()}
          >
            <ExternalLink size={13} aria-hidden="true" />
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
              target.lineStart !== undefined &&
              lineNumber >= target.lineStart &&
              lineNumber <= (target.lineEnd ?? target.lineStart);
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
                <span className="workspace-file-preview__ln tabular-nums">{lineNumber}</span>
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

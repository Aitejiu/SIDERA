import * as React from 'react';
import { AtSign, Check, Copy, WrapText, X } from 'lucide-react';
import {
  detectLanguage,
  highlightCode,
  splitLines
} from '../../shared/code-highlight';
import { formatBytes } from '../../shared/format';
import type { WorkspaceFileResponse } from '../../shared/types';
import { notice } from '../../shared/ui';

export interface WorkspaceFilePreviewProps {
  readonly filePreview: WorkspaceFileResponse;
  readonly highlightRange: { readonly start: number; readonly end: number } | null;
  readonly onClose: () => void;
  readonly onQuoteFile: (path: string, lines?: string) => void;
  readonly onDownload?: (path: string) => void;
  readonly onSendToMachine?: (path: string) => void;
  readonly onUpload?: (path: string) => void;
}

export function WorkspaceFilePreview(props: WorkspaceFilePreviewProps): React.ReactElement {
  const [selectedRange, setSelectedRange] = React.useState<{
    readonly start: number;
    readonly end: number;
  } | null>(null);
  const [wrapLines, setWrapLines] = React.useState(true);
  const [copied, setCopied] = React.useState(false);
  const highlightLineRef = React.useRef<HTMLSpanElement | null>(null);
  const lines = splitLines(props.filePreview.content);
  const language = detectLanguage(props.filePreview.path);
  const quoteLines =
    selectedRange === null
      ? undefined
      : selectedRange.start === selectedRange.end
        ? String(selectedRange.start)
        : `${selectedRange.start}-${selectedRange.end}`;

  React.useEffect(() => {
    if (selectedRange === null) {
      const range = props.highlightRange;
      if (range) {
        setSelectedRange({ start: range.start, end: range.end });
      }
    }
  }, [props.highlightRange, props.filePreview.path, selectedRange]);

  React.useEffect(() => {
    if (!props.highlightRange) return;
    const node = highlightLineRef.current;
    if (node && typeof node.scrollIntoView === 'function') {
      try {
        node.scrollIntoView({ block: 'center' });
      } catch {
        // Ignore unsupported scroll options.
      }
    }
  }, [props.highlightRange, props.filePreview.path]);

  return (
            <div className="card code-preview-card" data-testid="file-preview">
              <div className="row between wrap">
                <strong className="mono truncate">{props.filePreview.path}</strong>
                <div className="row wrap">
                  <span className="chip">{formatBytes(props.filePreview.size)}</span>
                  {props.filePreview.binary ? <span className="chip warn">二进制</span> : null}
                  {props.filePreview.truncated ? <span className="chip">已截断</span> : null}
                  <button
                    type="button"
                    className="btn ghost sm"
                    aria-pressed={wrapLines}
                    onClick={() => setWrapLines((previous) => !previous)}
                  >
                    <WrapText size={12} aria-hidden="true" />
                    自动换行
                  </button>
                  <button
                    type="button"
                    className="btn ghost sm"
                    onClick={async () => {
                      try {
                        await navigator.clipboard?.writeText(props.filePreview.content);
                        setCopied(true);
                        setTimeout(() => setCopied(false), 1500);
                      } catch {
                        notice('复制失败', 'warn');
                      }
                    }}
                  >
                    {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                    {copied ? '已复制' : '复制'}
                  </button>
                  {props.onUpload ? (
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() => props.onUpload?.(props.filePreview.path)}
                    >
                      上传文件到此目录
                    </button>
                  ) : null}
                  {props.onDownload ? (
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() => props.onDownload?.(props.filePreview.path)}
                    >
                      下载到当前设备
                    </button>
                  ) : null}
                  {props.onSendToMachine ? (
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() => props.onSendToMachine?.(props.filePreview.path)}
                    >
                      发送到其他机器…
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="关闭文件预览"
                    onClick={() => props.onClose()}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                </div>
              </div>
              {props.filePreview.binary ? (
                <span className="small muted">二进制文件不展示文本内容。</span>
              ) : (
                <>
                  <div className={`code-preview-lines ${wrapLines ? 'wrap' : 'nowrap'}`}>
                    {lines.map((line, index) => {
                      const lineNumber = index + 1;
                      const highlighted =
                        props.highlightRange !== null &&
                        lineNumber >= props.highlightRange.start &&
                        lineNumber <= props.highlightRange.end;
                      const selected =
                        selectedRange !== null &&
                        lineNumber >= selectedRange.start &&
                        lineNumber <= selectedRange.end;
                      const isFirstHighlight =
                        highlighted && props.highlightRange?.start === lineNumber;
                      return (
                        <span
                          key={lineNumber}
                          ref={isFirstHighlight ? highlightLineRef : undefined}
                          className={`code-line ${highlighted ? 'hl' : ''} ${
                            selected ? 'selected' : ''
                          }`}
                          data-line={lineNumber}
                          data-highlight-line={highlighted ? 'true' : undefined}
                        >
                          <button
                            type="button"
                            className="line-number-btn"
                            aria-label={`选择第 ${lineNumber} 行`}
                            aria-pressed={selected}
                            onClick={(event) => {
                              setSelectedRange((previous) =>
                                event.shiftKey && previous
                                  ? {
                                      start: Math.min(previous.start, lineNumber),
                                      end: Math.max(previous.start, lineNumber)
                                    }
                                  : { start: lineNumber, end: lineNumber }
                              );
                            }}
                          >
                            {lineNumber}
                          </button>
                          <code dangerouslySetInnerHTML={{ __html: highlightCode(line, language) }} />
                        </span>
                      );
                    })}
                  </div>
                  <button
                    type="button"
                    className="btn primary sm"
                    onClick={() => props.onQuoteFile(props.filePreview.path, quoteLines)}
                  >
                    <AtSign size={13} aria-hidden="true" />
                    + @ 引用选中行段
                    {quoteLines ? ` (${quoteLines})` : ''}
                  </button>
                </>
              )}
            </div>
  );
}

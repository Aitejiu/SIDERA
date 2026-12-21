import * as React from 'react';
import { FileText, GitFork, Pencil, Quote } from 'lucide-react';
import { formatTime } from '../../shared/format';
import {
  useContextMenuTarget,
  type ContextMenuItem
} from '../../shared/context-menu';
import type {
  LedgerToolSummary,
  LedgerTurnCompleted
} from '../../shared/types';
import { MarkdownView, RuntimeBadge } from '../../shared/ui';
import { ConversationShareCard } from './ConversationShare';
import { DispatchWakeupCard } from './DispatchWakeupCard';


type AssistantSegment =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'dispatch_wakeup'; readonly raw: string }
  | { readonly kind: 'conversation_share'; readonly raw: string };

const SPECIAL_BLOCK_RE =
  /<sidera_dispatch_wakeup>[\s\S]*?<\/sidera_dispatch_wakeup>|<sidera_conversation_share\b[^>]*>[\s\S]*?<\/sidera_conversation_share>/gi;

export function splitAssistantBlocks(content: string): readonly AssistantSegment[] {
  const segments: AssistantSegment[] = [];
  let cursor = 0;
  const regex = new RegExp(SPECIAL_BLOCK_RE.source, 'gi');
  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    if (match.index > cursor) {
      const text = content.slice(cursor, match.index);
      if (text.length > 0) segments.push({ kind: 'text', text });
    }
    const raw = match[0];
    if (raw.toLowerCase().startsWith('<sidera_dispatch_wakeup')) {
      segments.push({ kind: 'dispatch_wakeup', raw });
    } else {
      segments.push({ kind: 'conversation_share', raw });
    }
    cursor = match.index + raw.length;
  }
  if (cursor < content.length) {
    const rest = content.slice(cursor);
    if (rest.length > 0) segments.push({ kind: 'text', text: rest });
  }
  if (segments.length === 0) segments.push({ kind: 'text', text: content });
  return segments;
}

function ToolCallsBlock(props: {
  readonly tools: readonly LedgerToolSummary[];
  readonly onOpenBlob: (blobId: string) => void;
  readonly onOpenTrace: () => void;
}): React.ReactElement | null {
  if (props.tools.length === 0) return null;
  const hasFailed = props.tools.some((tool) => tool.status === 'failed');
  return (
    <div className="tool-cards">
      <details className="thinking-timeline" open={hasFailed} data-testid="thinking-timeline">
        <summary>
          <span>思考与工具时间线 · {props.tools.length} 步</span>
          {hasFailed ? <span className="chip warn">含失败步骤</span> : null}
        </summary>
        <div className="col">
          {props.tools.map((tool) => (
            <details
              className={`tool-card ${tool.status === 'failed' ? 'failed' : ''}`}
              key={tool.callId}
              open={tool.status === 'failed' ? true : undefined}
            >
              <summary>
                <span className={`chip ${tool.status === 'failed' ? 'warn' : ''}`}>
                  {tool.status}
                </span>
                <span className="mono">{tool.toolName}</span>
                <span className="truncate small muted">{tool.preview}</span>
              </summary>
              <pre className="tool-preview">{tool.preview}</pre>
              {tool.blobId ? (
                <button
                  type="button"
                  className="btn subtle sm"
                  onClick={() => props.onOpenBlob(tool.blobId!)}
                >
                  <FileText size={13} aria-hidden="true" />
                  查看完整输出
                </button>
              ) : null}
            </details>
          ))}
        </div>
      </details>
      <button type="button" className="btn ghost sm" onClick={props.onOpenTrace}>
        打开 Trace 轨迹
      </button>
    </div>
  );
}

export function ChatTurnCard(props: {
  readonly entry: LedgerTurnCompleted;
  readonly workspaceFiles: readonly string[];
  readonly cwd: string;
  readonly onOpenBlob: (blobId: string) => void;
  readonly onOpenFile: (path: string, lineStart?: number, lineEnd?: number) => void;
  readonly onQuoteFile: (path: string, lineStart?: number, lineEnd?: number) => void;
  readonly onQuoteText: (text: string) => void;
  readonly onEditUserText: (text: string) => void;
  readonly onFork: (upToTurn?: number) => void;
  readonly onOpenTrace: (turnNumber?: number) => void;
  readonly onOpenShareReader: () => void;
}): React.ReactElement {
  const { entry } = props;
  const [userExpanded, setUserExpanded] = React.useState(false);
  const [selectionQuote, setSelectionQuote] = React.useState<string | null>(null);
  const userText = entry.userText ?? '';
  const longUserText = userText.length > 420 || userText.split('\n').length > 10;
  const shownUserText =
    longUserText && !userExpanded ? `${userText.slice(0, 360)}…` : userText;
  const segments = React.useMemo(
    () => splitAssistantBlocks(entry.assistantText ?? ''),
    [entry.assistantText]
  );

  const menuItems: ContextMenuItem[] = [
    {
      id: 'copy',
      label: '复制用户消息',
      onSelect: () => {
        try {
          void navigator.clipboard?.writeText(userText);
        } catch {
          // Clipboard is best-effort.
        }
      }
    },
    {
      id: 'quote',
      label: '引用追问',
      icon: <Quote size={13} />,
      onSelect: () => props.onQuoteText(`> ${userText}\n`)
    },
    {
      id: 'edit',
      label: '编辑重发',
      icon: <Pencil size={13} />,
      onSelect: () => props.onEditUserText(userText)
    },
    {
      id: 'fork',
      label: '从此轮分叉 (Fork)',
      icon: <GitFork size={13} />,
      separatorBefore: true,
      onSelect: () => props.onFork(entry.turnNumber)
    }
  ];
  const userContextHandlers = useContextMenuTarget(menuItems, '消息气泡操作菜单');

  return (
    <article className="turn-card" data-turn-number={entry.turnNumber}>
      <div className="turn-head">
        <span className="chip">第 {entry.turnNumber} 轮</span>
        <RuntimeBadge runtimeId={entry.runtimeId} model={entry.model} />
        <span>{formatTime(entry.timestamp)}</span>
        <span className="grow" />
        <button
          type="button"
          className="btn ghost sm"
          onClick={() => props.onFork(entry.turnNumber)}
          aria-label="从此轮分叉 (Fork)"
        >
          <GitFork size={12} aria-hidden="true" />
          从此轮分叉 (Fork)
        </button>
      </div>
      {userText ? (
        <div className="bubble user" {...userContextHandlers}>
          <div className="bubble-label">用户</div>
          <div className="user-bubble-text">{shownUserText}</div>
          {longUserText ? (
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => setUserExpanded((previous) => !previous)}
            >
              {userExpanded ? '收起长提问' : '展开长提问'}
            </button>
          ) : null}
          {entry.attachments && entry.attachments.length > 0 ? (
            <div className="row wrap" style={{ marginTop: 6 }}>
              {entry.attachments.map((attachment) => (
                <span className="attachment-chip" key={attachment.path}>
                  <FileText size={12} aria-hidden="true" />@{attachment.path}
                </span>
              ))}
            </div>
          ) : null}
          <div className="row wrap turn-bubble-actions">
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => props.onEditUserText(userText)}
            >
              <Pencil size={11} aria-hidden="true" />
              编辑重发
            </button>
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => props.onFork(entry.turnNumber)}
            >
              <GitFork size={11} aria-hidden="true" />
              从此轮分叉
            </button>
          </div>
        </div>
      ) : null}
      <ToolCallsBlock
        tools={entry.toolSummaries}
        onOpenBlob={props.onOpenBlob}
        onOpenTrace={() => props.onOpenTrace(entry.turnNumber)}
      />
      {entry.assistantText ? (
        <div
          className="bubble assistant"
          onMouseUp={() => {
            try {
              const selected = window.getSelection?.()?.toString().trim() ?? '';
              if (selected.length > 0) setSelectionQuote(selected);
              else setSelectionQuote(null);
            } catch {
              setSelectionQuote(null);
            }
          }}
        >
          <div className="bubble-label">助手回复</div>
          {segments.map((segment, index) =>
            segment.kind === 'dispatch_wakeup' ? (
              <DispatchWakeupCard key={`dispatch-${index}`} raw={segment.raw} />
            ) : segment.kind === 'conversation_share' ? (
              <ConversationShareCard
                key={`share-${index}`}
                raw={segment.raw}
                onOpenReader={() => props.onOpenShareReader()}
              />
            ) : (
              <MarkdownView
                key={`text-${index}`}
                content={segment.text}
                workspaceFiles={props.workspaceFiles}
                cwd={props.cwd}
                onOpenFile={props.onOpenFile}
              />
            )
          )}
          {selectionQuote ? (
            <button
              type="button"
              className="selection-quote-btn"
              data-testid="selection-quote-button"
              onClick={() => {
                props.onQuoteText(`> ${selectionQuote}\n`);
                setSelectionQuote(null);
              }}
            >
              <Quote size={12} aria-hidden="true" />
              ❝ 引用追问
            </button>
          ) : null}
        </div>
      ) : null}
      {entry.fileChanges && entry.fileChanges.length > 0 ? (
        <div className="row wrap">
          {entry.fileChanges.map((change) => (
            <button
              type="button"
              className="chip chip-button"
              key={`${change.kind}-${change.path}`}
              onClick={() => props.onQuoteFile(change.path)}
            >
              {change.kind === 'add' ? 'A' : change.kind === 'modify' ? 'M' : 'D'} {change.path}
            </button>
          ))}
        </div>
      ) : null}
    </article>
  );
}

import * as React from 'react';
import { FileSearch, Share2 } from 'lucide-react';
import { MarkdownView } from '../../shared/ui';

export interface ParsedShareEnvelope {
  readonly shareId: string;
  readonly mode: 'selected_turns' | 'summary_and_index' | string;
  readonly title: string;
  readonly sourceChatId: string;
  readonly createdAt: string;
  readonly body: string;
}

export function parseShareEnvelope(raw: string): ParsedShareEnvelope | null {
  const openTag = /<sidera_conversation_share\b([^>]*)>([\s\S]*?)<\/sidera_conversation_share>/i.exec(raw);
  if (!openTag) return null;
  const attributesRaw = openTag[1] ?? '';
  const attributes: Record<string, string> = {};
  const attrRegex = /([A-Za-z0-9_-]+)="([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(attributesRaw)) !== null) {
    attributes[match[1]!] = match[2]!;
  }
  return {
    shareId: attributes.id ?? 'share',
    mode: attributes.mode ?? 'selected_turns',
    title: attributes.title ?? '对话分享',
    sourceChatId: attributes['source-chat'] ?? '',
    createdAt: attributes['created-at'] ?? '',
    body: (openTag[2] ?? '').trim()
  };
}

export function ConversationShareCard(props: {
  readonly raw: string;
  readonly onOpenReader?: (shareId: string) => void;
}): React.ReactElement {
  const [expanded, setExpanded] = React.useState(false);
  const parsed = React.useMemo(() => parseShareEnvelope(props.raw), [props.raw]);
  if (!parsed) {
    return (
      <div className="conversation-share-card" data-testid="conversation-share-card">
        <div className="row">
          <Share2 size={15} aria-hidden="true" />
          <strong>对话分享</strong>
        </div>
        <div className="small muted">分享内容格式无效</div>
      </div>
    );
  }
  const preview = parsed.body
    .replace(/^#+\s*/gm, '')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 150);
  const modeLabel = parsed.mode === 'summary_and_index' ? '总结与索引' : '精选轮次';
  return (
    <div
      className="conversation-share-card"
      data-testid="conversation-share-card"
      data-share-id={parsed.shareId}
    >
      <div className="conversation-share-head">
        <span className="conversation-share-badge">
          <Share2 size={14} aria-hidden="true" />
          对话分享
        </span>
        <span className="chip">{modeLabel}</span>
        {parsed.createdAt ? (
          <span className="small muted">{parsed.createdAt.slice(0, 16).replace('T', ' ')}</span>
        ) : null}
      </div>
      <div className="conversation-share-title">{parsed.title}</div>
      <div className="small muted">{preview}{parsed.body.length > 150 ? '…' : ''}</div>
      <div className="row wrap">
        <button
          type="button"
          className="btn ghost sm"
          onClick={() => setExpanded((previous) => !previous)}
        >
          {expanded ? '收起分享内容' : '展开分享内容'}
        </button>
        {props.onOpenReader ? (
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => props.onOpenReader?.(parsed.shareId)}
          >
            <FileSearch size={13} aria-hidden="true" />
            打开分享阅读
          </button>
        ) : null}
      </div>
      {expanded ? (
        <div className="conversation-share-body">
          <MarkdownView content={parsed.body} />
        </div>
      ) : null}
    </div>
  );
}


import * as React from 'react';
import { MessageCircleQuestion, Quote, X } from 'lucide-react';
import { formatTime } from '../../shared/format';
import type { ChatSideQuestionResponse } from '../../shared/types';

export interface SideQuestionRecord {
  readonly localId: string;
  readonly result: ChatSideQuestionResponse;
}

function formatTokens(result: ChatSideQuestionResponse): string | null {
  const usage = result.usage;
  if (!usage) return null;
  const total = usage.inputTokens + usage.outputTokens;
  return `${total} tokens（入 ${usage.inputTokens} / 出 ${usage.outputTokens}）`;
}

export function SideQuestionCard(props: {
  readonly record: SideQuestionRecord;
  readonly onQuote: (answer: string) => void;
  readonly onRemove: (localId: string) => void;
}): React.ReactElement {
  const { result } = props.record;
  const tokens = formatTokens(result);
  const mechanismLabel = result.mechanism === 'native_fork' ? '原生 fork' : '只读旁路';
  return (
    <div
      className="side-question-card"
      data-testid="side-question-card"
      data-side-question-mechanism={result.mechanism}
    >
      <div className="row between wrap">
        <div className="row wrap">
          <MessageCircleQuestion size={14} aria-hidden="true" />
          <strong>旁路快问</strong>
          <span className="small muted">旁路快问 · 未计入主对话上下文</span>
        </div>
        <div className="row wrap">
          <span className="chip" title={result.mechanism}>
            {mechanismLabel}
          </span>
          {tokens ? <span className="chip">{tokens}</span> : null}
          {result.answeredAt ? (
            <span className="small muted">{formatTime(result.answeredAt)}</span>
          ) : null}
        </div>
      </div>
      <div className="small muted" style={{ marginTop: 4 }}>
        问：{result.question}
      </div>
      {result.ok && result.answer ? (
        <div className="side-question-answer">{result.answer}</div>
      ) : (
        <div className="side-question-answer failed">
          {result.errorMessage ?? '旁路快问未返回结果'}
        </div>
      )}
      <div className="row wrap">
        {result.ok && result.answer ? (
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => props.onQuote(result.answer!)}
          >
            <Quote size={12} aria-hidden="true" />
            引用到输入框
          </button>
        ) : null}
        <button
          type="button"
          className="btn ghost sm"
          onClick={() => props.onRemove(props.record.localId)}
        >
          <X size={12} aria-hidden="true" />
          移除
        </button>
      </div>
    </div>
  );
}

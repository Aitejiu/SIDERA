import * as React from 'react';
import { ArrowDown, Clock, Search, X } from 'lucide-react';
import type {
  ChatDetailResponse,
  LedgerEntry,
  LedgerTurnCompleted,
  ShellRecordDto
} from '../../shared/types';
import { EmptyState, MarkdownView, RuntimeBadge, Spinner } from '../../shared/ui';
import { ChatTurnCard } from './ChatTurnCard';
import { ShellCommandCard } from './ShellCommandCard';
import { SideQuestionCard, type SideQuestionRecord } from './SideQuestionCard';

export { splitAssistantBlocks } from './ChatTurnCard';

export function useStickToBottom(dependency: unknown): {
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly stuck: boolean;
  readonly onScroll: () => void;
  readonly scrollToBottom: () => void;
} {
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const [stuck, setStuck] = React.useState(true);

  const scrollToBottom = React.useCallback(() => {
    const node = containerRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
    setStuck(true);
  }, []);

  const onScroll = React.useCallback(() => {
    const node = containerRef.current;
    if (!node) return;
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
    setStuck(distance <= 64);
  }, []);

  React.useEffect(() => {
    if (stuck) scrollToBottom();
  }, [dependency, stuck, scrollToBottom]);

  return { containerRef, stuck, onScroll, scrollToBottom };
}


export interface ChatStreamProps {
  readonly detail: ChatDetailResponse | null;
  readonly loading: boolean;
  readonly running: boolean;
  readonly streaming: boolean;
  readonly liveText: string;
  readonly runtimeId: string;
  readonly model: string | null;
  readonly workspaceFiles: readonly string[];
  readonly cwd: string;
  readonly sideQuestions: readonly SideQuestionRecord[];
  readonly shellRecords: readonly ShellRecordDto[];
  readonly findOpen: boolean;
  readonly onCloseFind: () => void;
  readonly onOpenBlob: (blobId: string) => void;
  readonly onOpenFile: (path: string, lineStart?: number, lineEnd?: number) => void;
  readonly onQuoteFile: (path: string, lineStart?: number, lineEnd?: number) => void;
  readonly onQuoteText: (text: string) => void;
  readonly onEditUserText: (text: string) => void;
  readonly onFork: (upToTurn?: number) => void;
  readonly onOpenTrace: (turnNumber?: number) => void;
  readonly onOpenShareReader: () => void;
  readonly onRemoveSideQuestion: (localId: string) => void;
  readonly onQuoteSideAnswer: (answer: string) => void;
}

export function ChatStream(props: ChatStreamProps): React.ReactElement {
  const [findQuery, setFindQuery] = React.useState('');
  const [elapsedSeconds, setElapsedSeconds] = React.useState(0);
  const previousCountRef = React.useRef(0);
  const [unreadTurn, setUnreadTurn] = React.useState<number | null>(null);
  const { containerRef, stuck, onScroll, scrollToBottom } = useStickToBottom(
    `${props.detail?.ledger.length ?? 0}:${props.liveText.length}:${props.sideQuestions.length}`
  );

  React.useEffect(() => {
    if (!props.findOpen) setFindQuery('');
  }, [props.findOpen]);

  React.useEffect(() => {
    if (!props.running) {
      setElapsedSeconds(0);
      return;
    }
    const startedAt = Date.now();
    setElapsedSeconds(0);
    const timer = setInterval(() => {
      setElapsedSeconds(Math.max(1, Math.floor((Date.now() - startedAt) / 1000)));
    }, 1000);
    return () => clearInterval(timer);
  }, [props.running]);

  React.useEffect(() => {
    const ledger = props.detail?.ledger ?? [];
    const previous = previousCountRef.current;
    if (previous > 0 && ledger.length > previous && !stuck) {
      const nextTurn = [...ledger]
        .reverse()
        .find((entry) => entry.kind === 'turn_completed');
      if (nextTurn && nextTurn.kind === 'turn_completed') {
        setUnreadTurn(nextTurn.turnNumber);
      }
    }
    previousCountRef.current = ledger.length;
  }, [props.detail?.ledger, stuck]);

  const findMatches = React.useMemo(() => {
    const keyword = findQuery.trim().toLowerCase();
    if (!keyword || !props.detail) return 0;
    let total = 0;
    for (const entry of props.detail.ledger) {
      if (entry.kind !== 'turn_completed') continue;
      const haystack = `${entry.userText}\n${entry.assistantText}`.toLowerCase();
      let index = haystack.indexOf(keyword);
      while (index !== -1) {
        total += 1;
        index = haystack.indexOf(keyword, index + keyword.length);
      }
    }
    return total;
  }, [findQuery, props.detail]);

  const renderEntry = (entry: LedgerEntry): React.ReactElement => {
    if (entry.kind === 'turn_completed') {
      return (
        <React.Fragment key={`turn-${entry.seq}`}>
          {unreadTurn === entry.turnNumber ? (
            <div className="unread-divider" data-testid="unread-divider">
              以下为新消息
            </div>
          ) : null}
          <ChatTurnCard
            entry={entry}
            workspaceFiles={props.workspaceFiles}
            cwd={props.cwd}
            onOpenBlob={props.onOpenBlob}
            onOpenFile={props.onOpenFile}
            onQuoteFile={props.onQuoteFile}
            onQuoteText={props.onQuoteText}
            onEditUserText={props.onEditUserText}
            onFork={props.onFork}
            onOpenTrace={props.onOpenTrace}
            onOpenShareReader={props.onOpenShareReader}
          />
        </React.Fragment>
      );
    }
    if (entry.kind === 'compaction_checkpoint') {
      return (
        <div className="compaction-card" key={`compact-${entry.seq}`}>
          <div className="row between wrap">
            <strong>
              <Clock size={13} aria-hidden="true" /> 上下文压缩检查点（覆盖至第 {entry.coveredThroughTurn} 轮）
            </strong>
            <span className="chip">
              {entry.visibility === 'plaintext' ? '明文摘要' : '不透明摘要'}
            </span>
          </div>
          <div className="small muted" style={{ marginTop: 6 }}>
            {entry.summaryText ?? '（无可读摘要正文）'}
          </div>
        </div>
      );
    }
    return (
      <div className="switch-divider" key={`switch-${entry.seq}`}>
        <span>
          已从 <RuntimeBadge runtimeId={entry.fromRuntimeId} /> 切换到{' '}
          <RuntimeBadge runtimeId={entry.toRuntimeId} />（第 {entry.atTurnNumber} 轮，历史与轮次保持连续）
        </span>
      </div>
    );
  };

  const turns = (props.detail?.ledger ?? []).filter(
    (entry): entry is LedgerTurnCompleted => entry.kind === 'turn_completed'
  );

  const jumpToTurn = (turnNumber: number): void => {
    const target = document.querySelector(`[data-turn-number="${turnNumber}"]`);
    if (target instanceof HTMLElement && typeof target.scrollIntoView === 'function') {
      try {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } catch {
        // Ignore unsupported scroll options.
      }
    }
  };

  return (
    <div className="chat-stream-wrap">
      <div
        className="message-list"
        aria-label="消息流"
        ref={containerRef}
        onScroll={onScroll}
      >
        {props.findOpen ? (
          <div className="find-bar" role="search" aria-label="会话内查找条">
            <Search size={13} aria-hidden="true" />
            <input
              className="input grow"
              aria-label="会话内查找"
              placeholder="输入关键词（⌘F 会话内查找）"
              value={findQuery}
              autoFocus
              onChange={(event) => setFindQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  props.onCloseFind();
                }
              }}
            />
            <span className="small muted">
              {findQuery.trim().length > 0 ? `匹配 ${findMatches} 处` : '⌘F 会话内查找'}
            </span>
            <button
              type="button"
              className="icon-btn"
              aria-label="关闭会话内查找"
              onClick={props.onCloseFind}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        ) : null}
        {props.loading && !props.detail ? <Spinner label="加载会话账本…" /> : null}
        {(props.detail?.ledger ?? []).map(renderEntry)}
        {props.detail && (props.running || props.streaming || props.liveText.length > 0) ? (
          <article className="turn-card" data-live-turn="true">
            <div className="turn-head">
              <span className="chip accent">实时</span>
              <RuntimeBadge runtimeId={props.runtimeId} model={props.model} />
              <span className="small muted" data-testid="live-elapsed">
                已运行 {elapsedSeconds}s
              </span>
            </div>
            <div className="bubble assistant">
              {props.liveText.length > 0 ? (
                <MarkdownView
                  content={props.liveText}
                  workspaceFiles={props.workspaceFiles}
                  cwd={props.cwd}
                  onOpenFile={props.onOpenFile}
                />
              ) : (
                <div className="typing-dots" aria-label="正在生成">
                  <span />
                  <span />
                  <span />
                </div>
              )}
            </div>
          </article>
        ) : null}
        {props.detail &&
        props.detail.ledger.length === 0 &&
        !props.running &&
        !props.liveText &&
        props.sideQuestions.length === 0 &&
        props.shellRecords.length === 0 ? (
          <EmptyState
            title="开始第一条消息"
            hint="输入问题，或在下方通过 @ 引用工作区文件。"
          />
        ) : null}
        {props.sideQuestions.map((record) => (
          <SideQuestionCard
            key={record.localId}
            record={record}
            onQuote={props.onQuoteSideAnswer}
            onRemove={props.onRemoveSideQuestion}
          />
        ))}
        {props.shellRecords.map((record) => (
          <ShellCommandCard key={record.id} record={record} />
        ))}
      </div>
      {!stuck ? (
        <button
          type="button"
          className="jump-latest-btn"
          onClick={() => {
            scrollToBottom();
            setUnreadTurn(null);
          }}
        >
          <ArrowDown size={13} aria-hidden="true" />
          ↓ 最新消息
        </button>
      ) : null}
      <div className="timeline-minimap" aria-label="回合刻度条">
        {turns.map((turn) => (
          <button
            key={turn.turnNumber}
            type="button"
            className="timeline-tick"
            aria-label={`第 ${turn.turnNumber} 轮刻度`}
            title={`跳到第 ${turn.turnNumber} 轮`}
            onClick={() => jumpToTurn(turn.turnNumber)}
          >
            {turn.turnNumber}
          </button>
        ))}
      </div>
    </div>
  );
}

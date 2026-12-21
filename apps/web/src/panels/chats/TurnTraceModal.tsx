import * as React from 'react';
import { Search, X } from 'lucide-react';
import { formatTime } from '../../shared/format';
import type { LedgerEntry, LedgerTurnCompleted } from '../../shared/types';
import { EmptyState, Modal, RuntimeBadge } from '../../shared/ui';

export interface TraceEvent {
  readonly id: string;
  readonly turnNumber: number;
  readonly lane: 'input' | 'model' | 'tool';
  readonly title: string;
  readonly detail: string;
  readonly status?: string;
  readonly timestamp?: string;
}

function turnsFromEntries(entries: readonly LedgerEntry[]): readonly LedgerTurnCompleted[] {
  return entries.filter((entry): entry is LedgerTurnCompleted => entry.kind === 'turn_completed');
}

export function buildTraceEvents(entries: readonly LedgerEntry[]): readonly TraceEvent[] {
  const events: TraceEvent[] = [];
  for (const turn of turnsFromEntries(entries)) {
    events.push({
      id: `turn-${turn.turnNumber}-input`,
      turnNumber: turn.turnNumber,
      lane: 'input',
      title: `第 ${turn.turnNumber} 轮用户输入`,
      detail: turn.userText || '（无文本输入）',
      timestamp: turn.timestamp
    });
    events.push({
      id: `turn-${turn.turnNumber}-model`,
      turnNumber: turn.turnNumber,
      lane: 'model',
      title: `${turn.runtimeId}${turn.model ? ` · ${turn.model}` : ''} 回复`,
      detail: turn.assistantText || '（无文本回复）',
      timestamp: turn.timestamp
    });
    for (const tool of turn.toolSummaries) {
      events.push({
        id: `turn-${turn.turnNumber}-tool-${tool.callId}`,
        turnNumber: turn.turnNumber,
        lane: 'tool',
        title: `${tool.toolName} · ${tool.status}`,
        detail: tool.preview || '（无输出预览）',
        status: tool.status,
        timestamp: turn.timestamp
      });
    }
  }
  return events;
}

export function TurnTraceModal(props: {
  readonly open: boolean;
  readonly entries: readonly LedgerEntry[];
  readonly focusTurnNumber?: number | null;
  readonly onClose: () => void;
}): React.ReactElement | null {
  const [filter, setFilter] = React.useState<'all' | 'failed' | 'tool'>('all');
  const [query, setQuery] = React.useState('');
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const events = React.useMemo(() => buildTraceEvents(props.entries), [props.entries]);

  React.useEffect(() => {
    if (!props.open) return;
    setFilter('all');
    setQuery('');
    const first = events[0];
    setSelectedId(first?.id ?? null);
  }, [props.open, events]);

  const visibleEvents = React.useMemo(() => {
    const keyword = query.trim().toLowerCase();
    return events.filter((event) => {
      if (props.focusTurnNumber !== undefined && props.focusTurnNumber !== null) {
        if (event.turnNumber !== props.focusTurnNumber) return false;
      }
      if (filter === 'failed' && event.status !== 'failed') return false;
      if (filter === 'tool' && event.lane !== 'tool') return false;
      if (!keyword) return true;
      return `${event.title} ${event.detail}`.toLowerCase().includes(keyword);
    });
  }, [events, filter, query, props.focusTurnNumber]);

  const selectedEvent =
    visibleEvents.find((event) => event.id === selectedId) ??
    visibleEvents[0] ??
    events.find((event) => event.id === selectedId) ??
    null;

  const laneEvents = (lane: TraceEvent['lane']): readonly TraceEvent[] =>
    visibleEvents.filter((event) => event.lane === lane);

  const renderLane = (lane: TraceEvent['lane'], label: string): React.ReactElement => (
    <div className="trace-lane" data-lane={lane} aria-label={`${label}泳道`}>
      <div className="trace-lane-title">{label}</div>
      <div className="col trace-lane-list">
        {laneEvents(lane).length === 0 ? (
          <span className="small muted">暂无事件</span>
        ) : (
          laneEvents(lane).map((event) => (
            <button
              type="button"
              key={event.id}
              className={`trace-event ${selectedEvent?.id === event.id ? 'active' : ''} ${
                event.status === 'failed' ? 'failed' : ''
              }`}
              onClick={() => setSelectedId(event.id)}
            >
              <span className="row between">
                <strong className="small">第 {event.turnNumber} 轮 · {event.title}</strong>
                {event.timestamp ? (
                  <span className="small muted">{formatTime(event.timestamp)}</span>
                ) : null}
              </span>
              <span className="small muted truncate">{event.detail.slice(0, 100)}</span>
            </button>
          ))
        )}
      </div>
    </div>
  );

  return (
    <Modal
      open={props.open}
      title="Trace 轨迹检视器"
      width={960}
      onClose={props.onClose}
      footer={
        <button type="button" className="btn ghost" onClick={props.onClose}>
          关闭
        </button>
      }
    >
      <div className="trace-modal" data-testid="trace-modal">
        <div className="row wrap trace-toolbar">
          <div className="segmented" role="group" aria-label="Trace 筛选">
            {(
              [
                ['all', '全部'],
                ['tool', '仅工具'],
                ['failed', '仅失败']
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`segment ${filter === id ? 'active' : ''}`}
                aria-pressed={filter === id}
                onClick={() => setFilter(id)}
              >
                {label}
              </button>
            ))}
          </div>
          <label className="search-box grow">
            <Search size={14} aria-hidden="true" />
            <input
              type="search"
              aria-label="搜索轨迹"
              placeholder="搜索输入、模型回复或工具输出…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          {props.focusTurnNumber ? (
            <span className="chip">仅第 {props.focusTurnNumber} 轮</span>
          ) : null}
        </div>
        {events.length === 0 ? (
          <EmptyState title="暂无 Trace 轨迹" hint="完成至少一轮对话后即可查看三泳道事件时间轴。" />
        ) : (
          <>
            <div className="trace-lanes">
              {renderLane('input', '输入')}
              {renderLane('model', '模型')}
              {renderLane('tool', '工具')}
            </div>
            <div className="trace-detail card soft" aria-label="事件详情">
              {selectedEvent ? (
                <>
                  <div className="row wrap">
                    <span className="chip">{selectedEvent.lane}</span>
                    <strong>第 {selectedEvent.turnNumber} 轮 · {selectedEvent.title}</strong>
                    {selectedEvent.status ? (
                      <span className={`chip ${selectedEvent.status === 'failed' ? 'warn' : ''}`}>
                        {selectedEvent.status}
                      </span>
                    ) : null}
                  </div>
                  <pre className="trace-detail-pre">{selectedEvent.detail}</pre>
                </>
              ) : (
                <span className="small muted">选择左侧事件查看详情。</span>
              )}
            </div>
          </>
        )}
        {props.open ? (
          <button type="button" className="sr-only" onClick={() => setSelectedId(null)}>
            <X size={12} aria-hidden="true" />
            清除选择
          </button>
        ) : null}
        <div className="small muted">
          {visibleEvents.length} / {events.length} 条事件 · 输入 | 模型 | 工具 三泳道
        </div>
      </div>
    </Modal>
  );
}

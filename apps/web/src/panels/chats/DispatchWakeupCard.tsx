import * as React from 'react';
import { BellRing, CheckCircle2, ChevronDown, ChevronRight, GitBranch } from 'lucide-react';

export interface DispatchWakeupReceipt {
  readonly subtaskId?: string;
  readonly subtopicId?: string;
  readonly role?: string;
  readonly profileId?: string;
  readonly branch?: string | null;
  readonly status?: string;
  readonly summary?: string;
  readonly question?: string;
  readonly commit?: string | null;
  readonly diff?: {
    readonly additions?: number;
    readonly deletions?: number;
    readonly files?: number;
  } | null;
  readonly occurredAt?: string;
}

export interface DispatchWakeupPayload {
  readonly kind?: string;
  readonly managerChatId?: string;
  readonly spaceId?: string | null;
  readonly generatedAt?: string;
  readonly count?: number;
  readonly readableSummary?: string;
  readonly receipts?: readonly DispatchWakeupReceipt[];
}

export function parseDispatchWakeup(raw: string): DispatchWakeupPayload | null {
  let inner = raw.trim();
  const fullMatch = /<sidera_dispatch_wakeup>([\s\S]*?)<\/sidera_dispatch_wakeup>/i.exec(inner);
  if (fullMatch) inner = fullMatch[1] ?? '';
  inner = inner.replace(/<\/?sidera_dispatch_wakeup>/gi, '').trim();
  if (inner.length === 0) return null;
  try {
    const parsed = JSON.parse(inner) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as DispatchWakeupPayload;
    }
  } catch {
    if (inner.length > 0) {
      return { readableSummary: inner, receipts: [] };
    }
  }
  return null;
}

export function DispatchWakeupCard(props: {
  readonly raw: string;
  readonly defaultOpen?: boolean;
}): React.ReactElement {
  const [open, setOpen] = React.useState(props.defaultOpen ?? false);
  const payload = React.useMemo(() => parseDispatchWakeup(props.raw), [props.raw]);
  const receipts = payload?.receipts ?? [];
  const count = typeof payload?.count === 'number' ? payload.count : receipts.length;
  const summaryText =
    payload?.readableSummary?.replace(/^.*\n/, '').trim() ??
    (receipts.length > 0
      ? `${receipts.length} 条子任务回执已合并送达`
      : '收到后台子任务回执');

  return (
    <div className="dispatch-wakeup-card" data-testid="dispatch-wakeup-card">
      <button
        type="button"
        className="dispatch-wakeup-head"
        aria-expanded={open}
        onClick={() => setOpen((previous) => !previous)}
      >
        {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
        <BellRing size={14} aria-hidden="true" />
        <span className="grow">
          <strong>子任务回执汇总</strong>
          <span className="chip" style={{ marginLeft: 8 }}>
            {count} 条
          </span>
        </span>
        <span className="small muted">{summaryText.slice(0, 80)}</span>
      </button>
      {open ? (
        <div className="dispatch-wakeup-body">
          {receipts.length === 0 ? (
            <div className="small muted">{summaryText}</div>
          ) : (
            <div className="col">
              {receipts.map((receipt, index) => (
                <div
                  className="dispatch-receipt-row"
                  key={`${receipt.subtaskId ?? receipt.subtopicId ?? index}-${index}`}
                >
                  <div className="row wrap">
                    <CheckCircle2 size={13} aria-hidden="true" />
                    <span className="chip">{receipt.role ?? receipt.profileId ?? '子任务'}</span>
                    <span className="chip">{receipt.status ?? 'completed'}</span>
                    {receipt.branch ? (
                      <span className="chip accent">
                        <GitBranch size={11} aria-hidden="true" />
                        {receipt.branch}
                      </span>
                    ) : null}
                    {receipt.subtaskId ?? receipt.subtopicId ? (
                      <span className="small muted mono">
                        {receipt.subtaskId ?? receipt.subtopicId}
                      </span>
                    ) : null}
                  </div>
                  <div className="small">{receipt.summary ?? receipt.question ?? '已完成'}</div>
                  {receipt.diff ? (
                    <div className="small muted">
                      变更 {receipt.diff.files ?? 0} 文件 · +{receipt.diff.additions ?? 0} -
                      {receipt.diff.deletions ?? 0}
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

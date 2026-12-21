import { useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Bell,
  CheckCircle2,
  ChevronDown,
  GitBranch,
  HelpCircle
} from 'lucide-react';
import { useApp } from './core';

export type DispatchWakeupItemStatus = 'done' | 'ask' | 'escalated';

export interface ParsedDispatchWakeupItem {
  readonly index: number;
  readonly status: DispatchWakeupItemStatus;
  readonly autoReadonly: boolean;
  readonly dispatchId: string;
  readonly questionId?: string;
  readonly title: string;
  readonly branch?: string;
  readonly summary?: string;
  readonly question?: string;
  readonly escalation?: string;
  readonly worktree?: string;
  readonly report?: string;
}

export interface ParsedDispatchWakeup {
  readonly parentChatId?: string;
  readonly eventCount: number;
  readonly stillRunning: number;
  readonly items: readonly ParsedDispatchWakeupItem[];
  readonly envelope: string;
  readonly note: string;
  readonly plain: string;
}

const OUTER_TAG =
  /^<sidera_dispatch_wakeup\b([^>]*)>([\s\S]*?)<\/sidera_dispatch_wakeup\s*>/i;
const ATTR_RE = /([a-zA-Z_][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const ITEM_HEADER =
  /^\[(\d+)\]\s+(\[DONE\s*·\s*auto_readonly_turn\]|DONE(?:\s*·\s*auto_readonly_turn)?|WAITING_ANSWER|ASK|ESCALATED)\s*·\s*(dsp_\S+)(?:\s*\(questionId:\s*([^)]*)\))?\s*(?:—|--|-)\s*(.+?)(?:\s*\(branch:\s*([^)]*)\))?\s*$/i;
const FIELD_LINE =
  /^ {4}(Summary|Question|Escalation|Worktree|Report|Inspect|Reply|Resume):\s*(.*)$/i;
const UUID_RE = /[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}/gi;

const ESCALATION_LABELS: Readonly<Record<string, string>> = {
  worker_exited_without_callback: '子任务未主动回调即结束，请检查其对话输出',
  worker_turn_failed: '子任务执行失败，请检查错误详情或继续跟进',
  worker_turn_rejected: '子任务启动被拒绝，请检查运行环境或配置状态',
  worker_turn_interrupted: '子任务执行已中断',
  worker_paused_with_pending_input: '子任务队列已暂停且仍有未执行的后续输入，请检查后继续'
};

function unescapeWakeupEnvelopeBody(value: string): string {
  return value.replace(/&lt;\/sidera_dispatch_wakeup&gt;/gi, '</sidera_dispatch_wakeup>');
}

function decodeXmlEntities(value: string): string {
  return value.replace(/&(quot|apos|#39|lt|gt|amp);/g, (full, entity: string) => {
    switch (entity) {
      case 'quot':
        return '"';
      case 'apos':
      case '#39':
        return "'";
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'amp':
        return '&';
      default:
        return full;
    }
  });
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ATTR_RE.exec(raw)) !== null) {
    attrs[match[1]!.toLowerCase()] = decodeXmlEntities(match[2] ?? match[3] ?? '');
  }
  return attrs;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function stripUuidNoise(value: string): string {
  return value.replace(UUID_RE, '').replace(/[ \t]{2,}/g, ' ').trim();
}

function statusLabel(status: DispatchWakeupItemStatus): string {
  if (status === 'done') return '已完成';
  if (status === 'ask') return '待答复';
  return '需关注';
}

function formatEscalation(raw?: string): string {
  const key = raw?.trim() ?? '';
  if (key === '') return ESCALATION_LABELS.worker_exited_without_callback!;
  return ESCALATION_LABELS[key] ?? (stripUuidNoise(key) || '子任务需要关注');
}

export function parseDispatchWakeup(raw = ''): ParsedDispatchWakeup | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('<')) return null;
  const match = OUTER_TAG.exec(trimmed);
  if (match === null) return null;

  const attrs = parseAttributes(match[1] ?? '');
  const body = match[2] ?? '';
  const envelope = match[0];
  const note = trimmed.slice(envelope.length).trim();

  const items: ParsedDispatchWakeupItem[] = [];
  let current: {
    index: number;
    status: DispatchWakeupItemStatus;
    autoReadonly: boolean;
    dispatchId: string;
    questionId?: string;
    title: string;
    branch?: string;
    summary?: string;
    question?: string;
    escalation?: string;
    worktree?: string;
    report?: string;
  } | null = null;
  let activeField: 'summary' | 'question' | null = null;
  let pendingBlankLines = 0;

  const finishActiveField = () => {
    if (current !== null && activeField !== null && current[activeField] !== undefined) {
      current[activeField] = current[activeField]!.replace(/\n+$/, '');
    }
    activeField = null;
    pendingBlankLines = 0;
  };

  const flush = () => {
    finishActiveField();
    if (current !== null) {
      items.push({ ...current });
      current = null;
    }
  };

  for (const rawLine of body.split(/\r?\n/)) {
    const lineTrimmed = rawLine.trim();
    if (lineTrimmed === '') {
      if (activeField !== null) {
        pendingBlankLines += 1;
      }
      continue;
    }
    const headerMatch = ITEM_HEADER.exec(lineTrimmed);
    if (headerMatch !== null) {
      flush();
      const rawTag = headerMatch[2]!.toUpperCase();
      const status: DispatchWakeupItemStatus = rawTag.includes('DONE')
        ? 'done'
        : rawTag === 'WAITING_ANSWER' || rawTag === 'ASK'
          ? 'ask'
          : 'escalated';
      const autoReadonly = rawTag.includes('AUTO_READONLY_TURN');
      const branch = headerMatch[6]?.trim();
      const questionId = headerMatch[4]?.trim();
      current = {
        index: Number(headerMatch[1]) || items.length + 1,
        status,
        autoReadonly,
        dispatchId: unescapeWakeupEnvelopeBody(headerMatch[3]!.trim()),
        ...(questionId ? { questionId: unescapeWakeupEnvelopeBody(questionId) } : {}),
        title: unescapeWakeupEnvelopeBody(headerMatch[5]!.trim()),
        ...(branch ? { branch: unescapeWakeupEnvelopeBody(branch) } : {})
      };
      continue;
    }
    if (current === null) continue;

    const fieldMatch = FIELD_LINE.exec(rawLine);
    if (fieldMatch !== null) {
      finishActiveField();
      const key = fieldMatch[1]!.toLowerCase();
      const value = unescapeWakeupEnvelopeBody(fieldMatch[2]!.trim());
      if (key === 'summary') {
        current.summary = value;
        activeField = 'summary';
      } else if (key === 'question') {
        current.question = value;
        activeField = 'question';
      } else if (key === 'escalation') {
        current.escalation = value;
      } else if (key === 'worktree') {
        current.worktree = value;
      } else if (key === 'report') {
        current.report = value;
      }
      continue;
    }

    if (activeField !== null && /^\s+/.test(rawLine)) {
      const cont = unescapeWakeupEnvelopeBody(rawLine.replace(/^\s{1,4}/, ''));
      const prev = current[activeField] ?? '';
      const gap = prev !== '' ? '\n'.repeat(pendingBlankLines + 1) : '';
      current[activeField] = `${prev}${gap}${cont}`;
      pendingBlankLines = 0;
    }
  }
  flush();

  let jsonParentChatId: string | undefined;
  let jsonEventCount: number | undefined;
  if (items.length === 0 && body.trim().startsWith('{')) {
    try {
      const parsedJson = JSON.parse(body.trim()) as unknown;
      if (parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)) {
        const record = parsedJson as Record<string, unknown>;
        if (Array.isArray(record.receipts)) {
          record.receipts.forEach((rawReceipt, idx) => {
            if (!rawReceipt || typeof rawReceipt !== 'object' || Array.isArray(rawReceipt)) return;
            const receipt = rawReceipt as Record<string, unknown>;
            const rawStatus =
              typeof receipt.status === 'string' ? receipt.status.trim().toLowerCase() : '';
            const status: DispatchWakeupItemStatus =
              rawStatus === 'completed' || rawStatus === 'done'
                ? 'done'
                : rawStatus === 'ask' || rawStatus === 'waiting_answer'
                  ? 'ask'
                  : 'escalated';
            const dispatchId =
              typeof receipt.chatId === 'string' && receipt.chatId.trim().length > 0
                ? receipt.chatId.trim()
                : typeof receipt.receiptId === 'string' && receipt.receiptId.trim().length > 0
                  ? receipt.receiptId.trim()
                  : String(idx + 1);
            const title =
              typeof receipt.title === 'string' && receipt.title.trim().length > 0
                ? receipt.title.trim()
                : typeof receipt.role === 'string' && receipt.role.trim().length > 0
                  ? receipt.role.trim()
                  : typeof receipt.profileId === 'string' && receipt.profileId.trim().length > 0
                    ? receipt.profileId.trim()
                    : '子任务';
            const branch =
              typeof receipt.branch === 'string' && receipt.branch.trim().length > 0
                ? receipt.branch.trim()
                : undefined;
            const summaryBase = typeof receipt.summary === 'string' ? receipt.summary.trim() : '';
            const suffixParts: string[] = [];
            if (typeof receipt.commit === 'string' && receipt.commit.trim().length > 0) {
              suffixParts.push(`commit ${receipt.commit.trim().slice(0, 8)}`);
            }
            const rawDiff = receipt.diff;
            if (rawDiff && typeof rawDiff === 'object' && !Array.isArray(rawDiff)) {
              const diff = rawDiff as Record<string, unknown>;
              const files = typeof diff.files === 'number' ? diff.files : undefined;
              const additions = typeof diff.additions === 'number' ? diff.additions : undefined;
              const deletions = typeof diff.deletions === 'number' ? diff.deletions : undefined;
              if (files !== undefined || additions !== undefined || deletions !== undefined) {
                suffixParts.push(
                  `+${additions ?? 0} -${deletions ?? 0}${files !== undefined ? `, ${files} files` : ''}`
                );
              }
            }
            const summary =
              summaryBase.length > 0 || suffixParts.length > 0
                ? `${summaryBase}${summaryBase.length > 0 && suffixParts.length > 0 ? ' ' : ''}${suffixParts.length > 0 ? `(${suffixParts.join('; ')})` : ''}`.trim()
                : undefined;
            const question = typeof receipt.question === 'string' ? receipt.question : undefined;
            const escalation =
              rawStatus === 'failed'
                ? typeof receipt.summary === 'string' && receipt.summary.trim().length > 0
                  ? receipt.summary.trim()
                  : 'worker_turn_failed'
                : undefined;
            items.push({
              index: idx + 1,
              status,
              autoReadonly: receipt.roleKind === 'reviewer',
              dispatchId,
              title,
              ...(branch ? { branch } : {}),
              ...(summary !== undefined ? { summary } : {}),
              ...(question !== undefined ? { question } : {}),
              ...(escalation !== undefined ? { escalation } : {})
            });
          });
          jsonParentChatId =
            typeof record.managerChatId === 'string' && record.managerChatId.trim().length > 0
              ? record.managerChatId.trim()
              : undefined;
          jsonEventCount =
            typeof record.count === 'number' && Number.isFinite(record.count) && record.count >= 0
              ? Math.floor(record.count)
              : items.length;
        }
      }
    } catch {
      // Malformed JSON keeps the legacy empty-item fallback.
    }
  }

  const eventCount =
    jsonEventCount !== undefined
      ? jsonEventCount
      : parseNonNegativeInt(attrs.event_count, items.length);
  const stillRunning = parseNonNegativeInt(attrs.still_running, 0);
  const parentChatId = attrs.parent_chat_id?.trim() || jsonParentChatId || undefined;

  const plainLines = [
    `子任务回调 · ${eventCount} 项更新${stillRunning > 0 ? `（仍在并行运行 ${stillRunning} 项）` : ''}`,
    ...items.map((item) => {
      const detail =
        item.status === 'done'
          ? item.summary
          : item.status === 'ask'
            ? item.question
            : formatEscalation(item.escalation);
      const cleanTitle = stripUuidNoise(item.title) || item.title;
      const cleanDetail = detail ? stripUuidNoise(detail) : '';
      return `- [${statusLabel(item.status)}] ${cleanTitle}${item.branch ? ` (${item.branch})` : ''}${cleanDetail ? `：${cleanDetail}` : ''}`;
    })
  ];
  if (note !== '') plainLines.push('', note);

  return {
    ...(parentChatId ? { parentChatId } : {}),
    eventCount,
    stillRunning,
    items,
    envelope,
    note,
    plain: plainLines.join('\n')
  };
}

function findMatchingChildChat(
  chats: readonly any[],
  work: Record<string, any> | undefined,
  parentChatId: string | undefined,
  item: ParsedDispatchWakeupItem
): any | undefined {
  if (item.dispatchId) {
    const byId = chats.find((chat) => chat.chatId === item.dispatchId);
    if (byId) return byId;
  }
  const isChild = (chat: any) => !parentChatId || chat.parentChatId === parentChatId;
  if (item.worktree) {
    const exactChild = chats.find((c) => isChild(c) && c.directory === item.worktree);
    if (exactChild) return exactChild;
    const exactAny = chats.find((c) => c.directory === item.worktree);
    if (exactAny) return exactAny;
  }
  if (item.title) {
    const byTitle = chats.find((c) => isChild(c) && c.title === item.title);
    if (byTitle) return byTitle;
  }
  if (item.branch && item.branch !== 'detached' && work) {
    return chats.find((c) => isChild(c) && work[c.chatId]?.git?.branch === item.branch);
  }
  return undefined;
}

function WakeupItemRow({
  item,
  matchedChat,
  onOpen
}: {
  readonly item: ParsedDispatchWakeupItem;
  readonly matchedChat?: any;
  readonly onOpen?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const rawDetail =
    item.status === 'done'
      ? (item.summary ?? '')
      : item.status === 'ask'
        ? (item.question ?? '')
        : formatEscalation(item.escalation);
  const detail = stripUuidNoise(rawDetail);
  const isLong = detail.length > 160 || detail.split('\n').length > 2;
  const shownDetail = expanded || !isLong ? detail : `${detail.split('\n').slice(0, 2).join('\n').slice(0, 160).trimEnd()}…`;

  const badgeClass =
    item.status === 'done'
      ? 'chip verifyPassed'
      : item.status === 'ask'
        ? 'chip depBlocked'
        : 'chip verifyFailed';
  const StatusIcon =
    item.status === 'done'
      ? CheckCircle2
      : item.status === 'ask'
        ? HelpCircle
        : AlertTriangle;

  return (
    <div
      style={{
        display: 'grid',
        gap: 6,
        paddingTop: 9,
        borderTop: '1px solid var(--edge)',
        minWidth: 0
      }}
    >
      <div className="line wrap" style={{ gap: 6, alignItems: 'center' }}>
        <small className={badgeClass}>
          <StatusIcon />
          {statusLabel(item.status)}
        </small>
        {item.autoReadonly && <small className="chip">只读自动收口</small>}
        <b className="grow cut" style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink)' }}>
          {matchedChat?.title || stripUuidNoise(item.title) || item.title}
        </b>
        {item.branch && (
          <small className="chip cut" title={item.branch} style={{ maxWidth: 180 }}>
            <GitBranch />
            <span className="cut">{item.branch}</span>
          </small>
        )}
      </div>
      {detail && (
        <div
          style={{
            fontSize: 12,
            lineHeight: 1.55,
            color: item.status === 'escalated' ? 'var(--bad)' : 'var(--sub)',
            whiteSpace: 'pre-wrap',
            overflowWrap: 'anywhere'
          }}
        >
          {item.status === 'ask' ? `待答复：${shownDetail}` : shownDetail}
        </div>
      )}
      {(isLong || (matchedChat && onOpen)) && (
        <div className="line wrap" style={{ gap: 8 }}>
          {isLong && (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
              style={{ fontSize: 11, padding: '2px 6px', color: 'var(--sub)' }}
            >
              {expanded ? '收起摘要' : '展开摘要'}
              <ChevronDown
                style={{
                  width: 12,
                  height: 12,
                  transform: expanded ? 'rotate(180deg)' : 'none',
                  transition: 'transform .14s'
                }}
              />
            </button>
          )}
          <div className="grow" />
          {matchedChat && onOpen && (
            <button
              type="button"
              onClick={onOpen}
              style={{ fontSize: 12, padding: '3px 8px', color: 'var(--accent)' }}
            >
              查看子对话
              <ArrowUpRight style={{ width: 13, height: 13 }} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function DispatchWakeupCard({ wakeup }: { readonly wakeup: ParsedDispatchWakeup }) {
  const app = useApp();
  const chats: readonly any[] = app?.chats || [];
  const work: Record<string, any> | undefined = app?.work;
  const go: ((path: string) => void) | undefined = app?.go;

  return (
    <section
      className="dispatchWakeupCard"
      aria-label="子任务回调通知"
      style={{
        display: 'grid',
        gridTemplateColumns: 'minmax(0, 1fr)',
        gap: 8,
        width: '100%',
        maxWidth: '100%',
        border: '1px solid var(--edge)',
        borderRadius: 8,
        background: 'var(--panel)',
        padding: '12px 14px',
        textAlign: 'left',
        color: 'var(--ink)'
      }}
    >
      <div className="line wrap" style={{ gap: 8, alignItems: 'center' }}>
        <Bell style={{ width: 15, height: 15, color: 'var(--accent)', flex: 'none' }} />
        <b className="grow" style={{ fontSize: 13, fontWeight: 600 }}>
          子任务回调 · {wakeup.eventCount} 项更新
        </b>
        {wakeup.stillRunning > 0 && (
          <small className="chip subtopicChip">仍在并行运行 {wakeup.stillRunning} 项</small>
        )}
      </div>
      {wakeup.items.map((item) => {
        const matchedChat = findMatchingChildChat(chats, work, wakeup.parentChatId, item);
        return (
          <WakeupItemRow
            key={`${item.index}-${item.dispatchId}`}
            item={item}
            matchedChat={matchedChat}
            onOpen={matchedChat && go ? () => go(`chats/${matchedChat.chatId}`) : undefined}
          />
        );
      })}
    </section>
  );
}

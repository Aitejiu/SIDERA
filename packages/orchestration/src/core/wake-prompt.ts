import type {
  ChannelMessage,
  DecisionGate,
  DispatchLease,
  MailMessage,
  SeatDefinition,
  TaskRecord,
  WakeItem
} from '../contracts/index.js';

export const WAKE_BODY_MAX = 4_000;
export const WAKE_TOTAL_MAX = 12_000;

const LINE_BREAKS = /\r\n?|[\u2028\u2029]/g;

export function sanitizeAgentText(text: unknown): string {
  if (typeof text !== 'string') return '';
  return text
    .replace(LINE_BREAKS, '\n')
    .replace(/\t/g, '  ')
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
}

export interface BuildWakePromptInput {
  readonly runId: string;
  readonly objective: string;
  readonly seat: SeatDefinition;
  readonly wakeBatch: readonly WakeItem[];
  readonly inboxMessages: readonly MailMessage[];
  readonly unreadChannelPosts: readonly ChannelMessage[];
  readonly activeDispatch?: DispatchLease;
  readonly latestDispatch?: DispatchLease;
  readonly activeTask?: TaskRecord;
  readonly resolvedGates?: readonly DecisionGate[];
  readonly cwd?: string;
}

export interface DeferredMessageMetadata {
  readonly messageId: string;
  readonly fromSeatId: string;
  readonly act: string;
  readonly subject: string;
  readonly charLength: number;
}

export interface WakePromptResult {
  readonly prompt: string;
  readonly autoFiledMessageIds: readonly string[];
  readonly deferredMessageIds: readonly string[];
  readonly deferredMessages: readonly DeferredMessageMetadata[];
  readonly wakeCutoffTimestamp: number;
  readonly channelCursorUpdates: Readonly<Record<string, number>>;
}

export interface BuildSeatSystemBriefingInput {
  readonly runId: string;
  readonly objective: string;
  readonly seat: SeatDefinition;
  readonly tools?: readonly string[];
}

const COORDINATION_TOOL_NAMES = [
  'orch_list_seats',
  'orch_send_mail',
  'orch_read_inbox',
  'orch_post_channel',
  'orch_read_channel',
  'orch_task_list',
  'orch_task_create',
  'orch_task_claim',
  'orch_task_report',
  'orch_task_review',
  'orch_blackboard_read',
  'orch_blackboard_write',
  'orch_open_gate'
] as const;

export function buildWakePrompt(input: BuildWakePromptInput): WakePromptResult {
  const autoFiledMessageIds: string[] = [];
  const deferredMessageIds: string[] = [];
  const deferredMessages: DeferredMessageMetadata[] = [];
  const inlineMessages: MailMessage[] = [];
  let inlineChars = 0;
  let wakeCutoffTimestamp = 0;

  for (const message of input.inboxMessages) {
    const sanitizedBody = sanitizeAgentText(message.body);
    const sanitizedSubject = sanitizeAgentText(message.subject);
    const charLength = sanitizedBody.length;
    if (
      charLength <= WAKE_BODY_MAX &&
      inlineChars + charLength <= WAKE_TOTAL_MAX
    ) {
      autoFiledMessageIds.push(message.messageId);
      inlineMessages.push(message);
      inlineChars += charLength;
      const createdAt = Date.parse(message.createdAt);
      if (Number.isFinite(createdAt)) {
        wakeCutoffTimestamp = Math.max(wakeCutoffTimestamp, createdAt);
      }
    } else {
      deferredMessageIds.push(message.messageId);
      deferredMessages.push({
        messageId: message.messageId,
        fromSeatId: sanitizeAgentText(message.fromSeatId),
        act: message.act,
        subject: sanitizedSubject,
        charLength
      });
    }
  }
  if (wakeCutoffTimestamp === 0) wakeCutoffTimestamp = Date.now();

  const lines: string[] = [];
  lines.push(`# Wake for seat ${sanitizeAgentText(input.seat.seatId)} (${sanitizeAgentText(input.seat.name)})`);
  lines.push(`runId: ${sanitizeAgentText(input.runId)}`);
  lines.push(`objective: ${sanitizeAgentText(input.objective)}`);

  if (input.wakeBatch.length > 0) {
    lines.push('', '## Wake reasons');
    for (const item of input.wakeBatch) {
      const reasons = item.reasons ?? [item.reason];
      const sourceIds = item.sourceIds ?? (item.sourceId !== undefined ? [item.sourceId] : []);
      lines.push(
        `- reasons=${reasons.map(sanitizeAgentText).join(',')} sourceIds=${sourceIds
          .map(sanitizeAgentText)
          .join(',')} priority=${item.priority ?? 3} count=${item.count ?? 1}`
      );
    }
  }

  if (input.activeTask || input.activeDispatch || input.latestDispatch) {
    lines.push('', '## Active task');
    if (input.activeTask) {
      lines.push(
        `taskId=${sanitizeAgentText(input.activeTask.taskId)} status=${input.activeTask.status} requiresReview=${input.activeTask.requiresReview}`
      );
      lines.push(`title: ${sanitizeAgentText(input.activeTask.title)}`);
      lines.push(`spec: ${sanitizeAgentText(input.activeTask.spec)}`);
    }
    const displayDispatch = input.activeDispatch ?? input.latestDispatch;
    if (displayDispatch) {
      lines.push(
        `dispatchId=${sanitizeAgentText(displayDispatch.dispatchId)} leaseEpoch=${displayDispatch.leaseEpoch} status=${displayDispatch.status}`
      );
    }
    if (
      input.latestDispatch &&
      input.activeDispatch &&
      input.latestDispatch.dispatchId !== input.activeDispatch.dispatchId
    ) {
      lines.push(
        `latestDispatchId=${sanitizeAgentText(input.latestDispatch.dispatchId)} leaseEpoch=${input.latestDispatch.leaseEpoch} status=${input.latestDispatch.status}`
      );
    }
    const summaryDispatch = input.latestDispatch ?? input.activeDispatch;
    if (summaryDispatch?.summary !== undefined) {
      lines.push(`summary: ${sanitizeAgentText(summaryDispatch.summary)}`);
    }
    if (summaryDispatch?.artifacts !== undefined && summaryDispatch.artifacts.length > 0) {
      lines.push(
        `artifacts: ${summaryDispatch.artifacts.map((artifact) => sanitizeAgentText(artifact)).join(', ')}`
      );
    }
    const activeCwd =
      input.cwd ??
      (input.activeDispatch as { readonly cwd?: string } | undefined)?.cwd ??
      (input.latestDispatch as { readonly cwd?: string } | undefined)?.cwd;
    if (activeCwd !== undefined) {
      lines.push(`cwd: ${sanitizeAgentText(activeCwd)}`);
    }
  }

  if (input.resolvedGates && input.resolvedGates.length > 0) {
    lines.push('', '## Resolved decision gates');
    for (const gate of input.resolvedGates) {
      lines.push(
        `- gateId=${sanitizeAgentText(gate.gateId)} question=${sanitizeAgentText(gate.question)} resolution=${sanitizeAgentText(gate.resolution ?? '')}${gate.chosenOption !== undefined ? ` chosenOption=${sanitizeAgentText(gate.chosenOption)}` : ''}`
      );
    }
  }

  if (inlineMessages.length > 0) {
    lines.push('', '## Inbox messages (inline)');
    for (const message of inlineMessages) {
      lines.push(
        `- messageId=${sanitizeAgentText(message.messageId)} fromSeatId=${sanitizeAgentText(message.fromSeatId)} act=${message.act} requiresReply=${message.requiresReply}`
      );
      lines.push(`  subject: ${sanitizeAgentText(message.subject)}`);
      lines.push(`  body: ${sanitizeAgentText(message.body)}`);
    }
  }

  if (deferredMessages.length > 0) {
    lines.push('', '## Deferred messages (fetch with orch_read_inbox)');
    for (const message of deferredMessages) {
      lines.push(
        `- messageId=${message.messageId} fromSeatId=${message.fromSeatId} act=${message.act} subject="${message.subject}" charLength=${message.charLength}`
      );
    }
    lines.push(
      'These messages were not inlined. Call orch_read_inbox({ messageId, settle: true }) to read and settle each deferred message.'
    );
  }

  const channelCursorUpdates: Record<string, number> = {};
  if (input.unreadChannelPosts.length > 0) {
    lines.push('', '## Unread channel posts');
    const channelBudget = Math.max(0, WAKE_TOTAL_MAX - inlineChars);
    let channelChars = 0;
    const overflowChannels = new Set<string>();
    for (const post of input.unreadChannelPosts) {
      const body = sanitizeAgentText(post.body);
      if (channelChars + body.length <= channelBudget) {
        lines.push(
          `- channelId=${sanitizeAgentText(post.channelId)} sequence=${post.sequence} fromSeatId=${sanitizeAgentText(post.fromSeatId)} body: ${body}`
        );
        channelChars += body.length;
        channelCursorUpdates[post.channelId] = Math.max(
          channelCursorUpdates[post.channelId] ?? 0,
          post.sequence
        );
      } else {
        overflowChannels.add(post.channelId);
      }
    }
    for (const channelId of overflowChannels) {
      lines.push(
        `Overflow for channel ${sanitizeAgentText(channelId)}: call orch_read_channel({ channelId }) to read the remaining posts.`
      );
    }
  }

  return {
    prompt: lines.join('\n'),
    autoFiledMessageIds,
    deferredMessageIds,
    deferredMessages,
    wakeCutoffTimestamp,
    channelCursorUpdates
  };
}

export function buildSeatSystemBriefing(input: BuildSeatSystemBriefingInput): string {
  const tools = input.tools ?? COORDINATION_TOOL_NAMES;
  const roleTitle =
    input.seat.roleTitle !== undefined
      ? ` (${sanitizeAgentText(input.seat.roleTitle)})`
      : '';
  return [
    `You are seat ${sanitizeAgentText(input.seat.seatId)} - ${sanitizeAgentText(input.seat.name)}${roleTitle}.`,
    `Run: ${sanitizeAgentText(input.runId)}. Objective: ${sanitizeAgentText(input.objective)}.`,
    `Use the sidera_orchestration MCP tools (${tools.join(', ')}) for all coordination rather than polling or guessing state.`,
    'Read your inbox via orch_read_inbox, coordinate via orch_send_mail/orch_post_channel, claim/report tasks with orch_task_* tools, and open DecisionGates with orch_open_gate when human input is required.'
  ].join('\n');
}

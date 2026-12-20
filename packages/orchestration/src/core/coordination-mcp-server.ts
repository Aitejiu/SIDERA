import { randomBytes } from 'node:crypto';
import http from 'node:http';
import {
  type ActorMcpServerConfig,
  type AuthorityPolicy,
  type BlackboardEntry,
  type ChannelDefinition,
  type ChannelMessage,
  type ClaimTaskInput,
  type ConvergenceState,
  type CreateTaskInput,
  type DecisionGate,
  type DispatchLease,
  type MailMessage,
  type OpenGateInput,
  type PostChannelInput,
  type PutBlackboardInput,
  type SeatDefinition,
  type SendMailInput,
  type SendMailResult,
  type SettleInboxOptions,
  type SettledInboxResult,
  type TaskRecord,
  type TaskReviewInput,
  type WorkspaceLease
} from '../contracts/index.js';
import { sanitizeAgentText } from './wake-prompt.js';

export interface CoordinationMcpContext {
  readonly runId: string;
  readonly objective: string;
  getSeat(seatId: string): SeatDefinition | null | Promise<SeatDefinition | null>;
  listSeats(): Promise<readonly SeatDefinition[]>;
  sendMail(input: SendMailInput): Promise<SendMailResult>;
  listInbox(
    seatId: string,
    options?: { readonly includeSettled?: boolean }
  ): Promise<readonly MailMessage[]>;
  getMessage(messageId: string): Promise<MailMessage | null>;
  settleInbox(seatId: string, options?: SettleInboxOptions): Promise<SettledInboxResult>;
  getChannel(channelId: string): Promise<ChannelDefinition | null>;
  postChannel(input: PostChannelInput): Promise<ChannelMessage>;
  readChannel(
    channelId: string,
    options?: { readonly afterSequence?: number }
  ): Promise<readonly ChannelMessage[]>;
  listTasks(): Promise<readonly TaskRecord[]>;
  getTask(taskId: string): Promise<TaskRecord | null>;
  getDispatch(dispatchId: string): Promise<DispatchLease | null>;
  getWorkspaceLease?(leaseId: string): Promise<WorkspaceLease | null>;
  getActiveDispatchForSeat(seatId: string): Promise<DispatchLease | null>;
  createTask(input: CreateTaskInput): Promise<TaskRecord>;
  claimTask(
    input: ClaimTaskInput & {
      readonly isolation?: 'shared' | 'worktree';
      readonly branchName?: string;
    }
  ): Promise<DispatchLease>;
  reportDispatch(input: {
    readonly dispatchId: string;
    readonly leaseEpoch: number;
    readonly outcome: 'in_review' | 'completed' | 'failed';
    readonly summary: string;
    readonly artifacts?: readonly string[];
  }): Promise<DispatchLease>;
  acceptTaskReview(taskId: string, input?: TaskReviewInput): Promise<TaskRecord>;
  rejectTaskReview(taskId: string, input?: TaskReviewInput): Promise<TaskRecord>;
  evaluateConvergence(): Promise<ConvergenceState>;
  putBlackboard(input: PutBlackboardInput): Promise<BlackboardEntry>;
  getBlackboard(key: string): Promise<BlackboardEntry | null>;
  listBlackboard(): Promise<readonly BlackboardEntry[]>;
  openGate(input: OpenGateInput): Promise<DecisionGate>;
  emitEvent(kind: string, payload?: Readonly<Record<string, unknown>>): Promise<void>;
}

export interface CoordinationMcpServerOptions {
  readonly runId: string;
  readonly objective?: string;
  readonly context: CoordinationMcpContext;
  readonly serverName?: string;
  readonly version?: string;
}

export interface CoordinationMcpServer {
  readonly url: string;
  readonly serverName: string;
  readonly version: string;
  getSeatMcpConfig(seatId: string): ActorMcpServerConfig;
  revokeSeatToken(seatId: string): void;
  close(): Promise<void>;
}

interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations: {
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly openWorldHint: boolean;
  };
}

const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: 'orch_list_seats',
    description: 'List registered orchestration seats and their runtime/hold state.',
    inputSchema: { type: 'object', properties: {} },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'orch_send_mail',
    description: 'Send a typed point-to-point mail message from the authenticated seat.',
    inputSchema: {
      type: 'object',
      properties: {
        toSeatId: { type: 'string' },
        act: {
          type: 'string',
          enum: ['request', 'query', 'propose', 'inform', 'agree', 'refuse', 'done', 'note']
        },
        subject: { type: 'string' },
        body: { type: 'string' },
        inReplyTo: { type: 'string' },
        sendKey: { type: 'string' }
      },
      required: ['toSeatId', 'act', 'subject', 'body']
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'orch_read_inbox',
    description: 'Read active/settled inbox mail for the authenticated seat.',
    inputSchema: {
      type: 'object',
      properties: {
        includeSettled: { type: 'boolean' },
        messageId: { type: 'string' },
        settle: { type: 'boolean' }
      }
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'orch_post_channel',
    description: 'Post a message to a shared discussion channel.',
    inputSchema: {
      type: 'object',
      properties: {
        channelId: { type: 'string' },
        body: { type: 'string' },
        mentions: { type: 'array', items: { type: 'string' } }
      },
      required: ['channelId', 'body']
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'orch_read_channel',
    description: 'Read channel messages after a sequence number.',
    inputSchema: {
      type: 'object',
      properties: {
        channelId: { type: 'string' },
        afterSequence: { type: 'number' },
        limit: { type: 'number' }
      },
      required: ['channelId']
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'orch_task_list',
    description: 'List tasks and the current convergence state.',
    inputSchema: {
      type: 'object',
      properties: { status: { type: 'string' } }
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'orch_task_create',
    description: 'Create a task on the shared task board.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        title: { type: 'string' },
        spec: { type: 'string' },
        deps: { type: 'array', items: { type: 'string' } },
        assigneeSeatId: { type: 'string' },
        requiresReview: { type: 'boolean' }
      },
      required: ['title', 'spec']
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'orch_task_claim',
    description: 'Claim a ready task for the authenticated seat.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        retryOf: { type: 'string' },
        isolation: { type: 'string', enum: ['shared', 'worktree'] },
        branchName: { type: 'string' }
      },
      required: ['taskId']
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'orch_task_report',
    description: 'Report the outcome of a claimed dispatch.',
    inputSchema: {
      type: 'object',
      properties: {
        dispatchId: { type: 'string' },
        leaseEpoch: { type: 'number' },
        outcome: { type: 'string', enum: ['in_review', 'completed', 'failed'] },
        summary: { type: 'string' },
        artifacts: { type: 'array', items: { type: 'string' } }
      },
      required: ['outcome', 'summary']
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'orch_task_review',
    description: 'Accept or reject a task review.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        decision: { type: 'string', enum: ['accept', 'reject'] },
        summary: { type: 'string' }
      },
      required: ['taskId', 'decision']
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'orch_blackboard_read',
    description: 'Read one shared blackboard entry or all entries.',
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string' } }
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'orch_blackboard_write',
    description: 'Write a shared blackboard entry with optional revision CAS.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string' },
        value: {},
        expectedRevision: { type: 'number' }
      },
      required: ['key', 'value']
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'orch_open_gate',
    description: 'Open a human/coordinator DecisionGate.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['approval', 'clarification', 'review', 'escalation'] },
        question: { type: 'string' },
        options: { type: 'array', items: { type: 'string' } },
        taskId: { type: 'string' }
      },
      required: ['kind', 'question']
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    }
  }
];

const TOOL_NAMES = new Set(TOOL_DEFINITIONS.map((tool) => tool.name));

const TOOL_AUTHORITY_FLAGS: Readonly<Record<string, keyof AuthorityPolicy>> = {
  orch_send_mail: 'canSendMail',
  orch_post_channel: 'canPostChannels',
  orch_task_create: 'canCreateTasks',
  orch_task_claim: 'canClaimTasks',
  orch_task_review: 'canReviewTasks',
  orch_blackboard_write: 'canWriteBlackboard',
  orch_open_gate: 'canOpenGates'
};

interface ToolCallOutcome {
  readonly text: string;
  readonly isError?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
  return typeof args[key] === 'string' ? (args[key] as string) : undefined;
}

function numberArg(args: Record<string, unknown>, key: string): number | undefined {
  return typeof args[key] === 'number' && Number.isFinite(args[key] as number)
    ? (args[key] as number)
    : undefined;
}

function booleanArg(args: Record<string, unknown>, key: string): boolean | undefined {
  return typeof args[key] === 'boolean' ? (args[key] as boolean) : undefined;
}

function stringArrayArg(args: Record<string, unknown>, key: string): string[] | undefined {
  const value = args[key];
  if (!Array.isArray(value)) return undefined;
  return value.filter((entry): entry is string => typeof entry === 'string');
}

function jsonResponse(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Readonly<Record<string, string>> = {}
): void {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body, 'utf8')),
    ...extraHeaders
  });
  res.end(body);
}

function cleanMailMessage(message: MailMessage): MailMessage {
  return {
    ...message,
    subject: sanitizeAgentText(message.subject),
    body: sanitizeAgentText(message.body)
  };
}

function cleanChannelMessage(message: ChannelMessage): ChannelMessage {
  return { ...message, body: sanitizeAgentText(message.body) };
}

function cleanTask(task: TaskRecord): TaskRecord {
  return {
    ...task,
    title: sanitizeAgentText(task.title),
    spec: sanitizeAgentText(task.spec)
  };
}

function cleanGate(gate: DecisionGate): DecisionGate {
  return {
    ...gate,
    question: sanitizeAgentText(gate.question),
    ...(gate.resolution !== undefined
      ? { resolution: sanitizeAgentText(gate.resolution) }
      : {}),
    ...(gate.chosenOption !== undefined
      ? { chosenOption: sanitizeAgentText(gate.chosenOption) }
      : {})
  };
}

export async function startCoordinationMcpServer(
  options: CoordinationMcpServerOptions
): Promise<CoordinationMcpServer> {
  const serverName = options.serverName ?? 'sidera_orchestration';
  const version = options.version ?? '0.2.0';
  const context = options.context;
  const seatTokens = new Map<string, string>();
  const tokenToSeat = new Map<string, string>();
  const sessionId = `mcp-${randomBytes(8).toString('hex')}`;
  let closed = false;
  let url = '';

  const getOrCreateToken = (seatId: string): string => {
    const existing = seatTokens.get(seatId);
    if (existing) return existing;
    const token = randomBytes(24).toString('hex');
    seatTokens.set(seatId, token);
    tokenToSeat.set(token, seatId);
    return token;
  };

  const deny = async (
    seatId: string,
    toolName: string,
    reason: string
  ): Promise<ToolCallOutcome> => {
    await context.emitEvent('authority_denied', { seatId, toolName, reason });
    return { text: `Authority denied: ${reason}`, isError: true };
  };

  const executeTool = async (
    authSeatId: string,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<ToolCallOutcome> => {
    if (!TOOL_NAMES.has(toolName)) {
      return { text: `Unknown tool: ${toolName}`, isError: true };
    }
    const seat = await context.getSeat(authSeatId);
    if (!seat) {
      return { text: `Seat not registered: ${authSeatId}`, isError: true };
    }
    const authority = seat.authority;
    if (
      authority?.allowedTools !== undefined &&
      !authority.allowedTools.includes(toolName)
    ) {
      return deny(authSeatId, toolName, `tool ${toolName} is not in allowedTools`);
    }
    const flag = TOOL_AUTHORITY_FLAGS[toolName];
    if (flag && authority?.[flag] === false) {
      return deny(authSeatId, toolName, `${String(flag)} is false for seat ${authSeatId}`);
    }

    try {
      switch (toolName) {
        case 'orch_list_seats': {
          const seats = await context.listSeats();
          return {
            text: JSON.stringify(
              seats.map((entry) => ({
                seatId: entry.seatId,
                name: entry.name,
                roleTitle: entry.roleTitle,
                runtimeId: entry.runtimeId,
                onHold: entry.onHold,
                maxConcurrent: entry.maxConcurrent
              })),
              null,
              2
            )
          };
        }
        case 'orch_send_mail': {
          const toSeatId = stringArg(args, 'toSeatId');
          const act = stringArg(args, 'act');
          const subject = stringArg(args, 'subject');
          const body = stringArg(args, 'body');
          if (!toSeatId || !act || subject === undefined || body === undefined) {
            return { text: 'orch_send_mail requires toSeatId, act, subject, body', isError: true };
          }
          const result = await context.sendMail({
            fromSeatId: authSeatId,
            toSeatId,
            act: act as SendMailInput['act'],
            subject,
            body,
            ...(stringArg(args, 'inReplyTo') !== undefined
              ? { inReplyTo: stringArg(args, 'inReplyTo') }
              : {}),
            ...(stringArg(args, 'sendKey') !== undefined
              ? { sendKey: stringArg(args, 'sendKey') }
              : {})
          });
          return {
            text: JSON.stringify(
              { ...result, message: cleanMailMessage(result.message) },
              null,
              2
            )
          };
        }
        case 'orch_read_inbox': {
          const messageId = stringArg(args, 'messageId');
          const includeSettled = booleanArg(args, 'includeSettled') === true;
          const settle = booleanArg(args, 'settle') === true;
          if (messageId !== undefined) {
            const message = await context.getMessage(messageId);
            if (!message || message.toSeatId !== authSeatId) {
              return {
                text: `Message not found for seat ${authSeatId}: ${messageId}`,
                isError: true
              };
            }
            let resultMessage = message;
            if (settle && message.status === 'active') {
              await context.settleInbox(authSeatId, { onlyMessageIds: [messageId] });
              resultMessage = (await context.getMessage(messageId)) ?? message;
            }
            return {
              text: JSON.stringify(
                { message: cleanMailMessage(resultMessage) },
                null,
                2
              )
            };
          }
          const messages = await context.listInbox(authSeatId, { includeSettled });
          if (settle) {
            const activeIds = messages
              .filter((message) => message.status === 'active')
              .map((message) => message.messageId);
            if (activeIds.length > 0) {
              await context.settleInbox(authSeatId, { onlyMessageIds: activeIds });
            }
            const updated: MailMessage[] = [];
            for (const message of messages) {
              updated.push((await context.getMessage(message.messageId)) ?? message);
            }
            return {
              text: JSON.stringify({ messages: updated.map(cleanMailMessage) }, null, 2)
            };
          }
          return {
            text: JSON.stringify({ messages: messages.map(cleanMailMessage) }, null, 2)
          };
        }
        case 'orch_post_channel': {
          const channelId = stringArg(args, 'channelId');
          const body = stringArg(args, 'body');
          if (!channelId || body === undefined) {
            return { text: 'orch_post_channel requires channelId and body', isError: true };
          }
          const channel = await context.getChannel(channelId);
          if (!channel) {
            return { text: `Channel not found: ${channelId}`, isError: true };
          }
          const isModerator =
            channel.speakerPolicy.kind === 'moderator' &&
            channel.speakerPolicy.moderatorSeatId === authSeatId;
          if (!channel.participantSeatIds.includes(authSeatId) && !isModerator) {
            return deny(
              authSeatId,
              toolName,
              `seat ${authSeatId} is not a participant or moderator of channel ${channelId}`
            );
          }
          const message = await context.postChannel({
            channelId,
            fromSeatId: authSeatId,
            body,
            ...(stringArrayArg(args, 'mentions') !== undefined
              ? { mentions: stringArrayArg(args, 'mentions') }
              : {})
          });
          return { text: JSON.stringify(cleanChannelMessage(message), null, 2) };
        }
        case 'orch_read_channel': {
          const channelId = stringArg(args, 'channelId');
          if (!channelId) return { text: 'orch_read_channel requires channelId', isError: true };
          const afterSequence = numberArg(args, 'afterSequence');
          let messages = await context.readChannel(channelId, {
            ...(afterSequence !== undefined ? { afterSequence } : {})
          });
          const limit = numberArg(args, 'limit');
          if (limit !== undefined && limit > 0) {
            const count = Math.floor(limit);
            messages =
              afterSequence !== undefined ? messages.slice(0, count) : messages.slice(-count);
          }
          return {
            text: JSON.stringify({ messages: messages.map(cleanChannelMessage) }, null, 2)
          };
        }
        case 'orch_task_list': {
          const status = stringArg(args, 'status');
          const allTasks = await context.listTasks();
          const tasks = status
            ? allTasks.filter((task) => task.status === status)
            : allTasks;
          const convergence = await context.evaluateConvergence();
          return {
            text: JSON.stringify({ tasks: tasks.map(cleanTask), convergence }, null, 2)
          };
        }
        case 'orch_task_create': {
          const assigneeSeatId = stringArg(args, 'assigneeSeatId');
          if (
            authority?.canDelegate === false &&
            assigneeSeatId !== undefined &&
            assigneeSeatId !== authSeatId
          ) {
            return deny(
              authSeatId,
              toolName,
              `seat ${authSeatId} cannot delegate tasks to another seat`
            );
          }
          const title = stringArg(args, 'title');
          const spec = stringArg(args, 'spec');
          if (title === undefined || spec === undefined) {
            return { text: 'orch_task_create requires title and spec', isError: true };
          }
          const task = await context.createTask({
            ...(stringArg(args, 'taskId') !== undefined
              ? { taskId: stringArg(args, 'taskId') }
              : {}),
            title,
            spec,
            ...(stringArrayArg(args, 'deps') !== undefined
              ? { deps: stringArrayArg(args, 'deps') }
              : {}),
            ...(assigneeSeatId !== undefined ? { assigneeSeatId } : {}),
            ...(booleanArg(args, 'requiresReview') !== undefined
              ? { requiresReview: booleanArg(args, 'requiresReview') }
              : {})
          });
          return { text: JSON.stringify(cleanTask(task), null, 2) };
        }
        case 'orch_task_claim': {
          const taskId = stringArg(args, 'taskId');
          if (!taskId) return { text: 'orch_task_claim requires taskId', isError: true };
          const task = await context.getTask(taskId);
          if (
            task &&
            task.assigneeSeatId !== undefined &&
            task.assigneeSeatId !== authSeatId
          ) {
            return deny(
              authSeatId,
              toolName,
              `task ${taskId} is assigned to seat ${task.assigneeSeatId}`
            );
          }
          const isolation = stringArg(args, 'isolation');
          if (isolation !== undefined && isolation !== 'shared' && isolation !== 'worktree') {
            return { text: `Invalid isolation: ${isolation}`, isError: true };
          }
          const dispatch = await context.claimTask({
            taskId,
            seatId: authSeatId,
            ...(stringArg(args, 'retryOf') !== undefined
              ? { retryOf: stringArg(args, 'retryOf') }
              : {}),
            ...(isolation !== undefined
              ? { isolation: isolation as 'shared' | 'worktree' }
              : {}),
            ...(stringArg(args, 'branchName') !== undefined
              ? { branchName: stringArg(args, 'branchName') }
              : {})
          });
          let workspaceCwd: string | undefined;
          if (dispatch.worktreeLeaseId && context.getWorkspaceLease) {
            const lease = await context.getWorkspaceLease(dispatch.worktreeLeaseId);
            workspaceCwd = lease?.cwd;
          }
          return {
            text: JSON.stringify(
              {
                ...dispatch,
                ...(workspaceCwd !== undefined ? { workspaceCwd } : {})
              },
              null,
              2
            )
          };
        }
        case 'orch_task_report': {
          const outcome = stringArg(args, 'outcome');
          const summary = stringArg(args, 'summary');
          if (
            outcome !== 'in_review' &&
            outcome !== 'completed' &&
            outcome !== 'failed'
          ) {
            return {
              text: 'orch_task_report requires outcome in_review|completed|failed',
              isError: true
            };
          }
          if (summary === undefined) {
            return { text: 'orch_task_report requires summary', isError: true };
          }
          const activeDispatch = await context.getActiveDispatchForSeat(authSeatId);
          const dispatchId = stringArg(args, 'dispatchId') ?? activeDispatch?.dispatchId;
          if (!dispatchId) {
            return { text: `No active dispatch for seat ${authSeatId}`, isError: true };
          }
          const dispatch = await context.getDispatch(dispatchId);
          if (!dispatch) {
            return { text: `Dispatch not found: ${dispatchId}`, isError: true };
          }
          if (dispatch.seatId !== authSeatId) {
            return deny(
              authSeatId,
              toolName,
              `seat ${authSeatId} cannot report dispatch ${dispatchId} owned by ${dispatch.seatId}`
            );
          }
          const leaseEpoch = numberArg(args, 'leaseEpoch') ?? dispatch.leaseEpoch;
          const artifacts = stringArrayArg(args, 'artifacts');
          const reported = await context.reportDispatch({
            dispatchId,
            leaseEpoch,
            outcome,
            summary,
            ...(artifacts !== undefined ? { artifacts } : {})
          });
          return { text: JSON.stringify(reported, null, 2) };
        }
        case 'orch_task_review': {
          const taskId = stringArg(args, 'taskId');
          const decision = stringArg(args, 'decision');
          if (!taskId || (decision !== 'accept' && decision !== 'reject')) {
            return {
              text: 'orch_task_review requires taskId and decision accept|reject',
              isError: true
            };
          }
          const task = await context.getTask(taskId);
          if (!task) return { text: `Task not found: ${taskId}`, isError: true };
          const latestDispatch = task.latestDispatchId
            ? await context.getDispatch(task.latestDispatchId)
            : null;
          const activeDispatch = task.activeDispatchId
            ? await context.getDispatch(task.activeDispatchId)
            : null;
          if (
            latestDispatch?.seatId === authSeatId ||
            activeDispatch?.seatId === authSeatId
          ) {
            return deny(
              authSeatId,
              toolName,
              `seat ${authSeatId} cannot review its own dispatch for task ${taskId}`
            );
          }
          const summary = stringArg(args, 'summary');
          const reviewInput: TaskReviewInput = {
            reviewerSeatId: authSeatId,
            ...(summary !== undefined ? { summary } : {})
          };
          const reviewed =
            decision === 'accept'
              ? await context.acceptTaskReview(taskId, reviewInput)
              : await context.rejectTaskReview(taskId, reviewInput);
          return { text: JSON.stringify(cleanTask(reviewed), null, 2) };
        }
        case 'orch_blackboard_read': {
          const key = stringArg(args, 'key');
          if (key !== undefined) {
            const entry = await context.getBlackboard(key);
            return { text: JSON.stringify(entry, null, 2) };
          }
          const entries = await context.listBlackboard();
          return { text: JSON.stringify(entries, null, 2) };
        }
        case 'orch_blackboard_write': {
          const key = stringArg(args, 'key');
          if (!key) return { text: 'orch_blackboard_write requires key', isError: true };
          const expectedRevision = numberArg(args, 'expectedRevision');
          const entry = await context.putBlackboard({
            key,
            value: args.value ?? null,
            authorSeatId: authSeatId,
            ...(expectedRevision !== undefined ? { expectedRevision } : {})
          });
          return { text: JSON.stringify(entry, null, 2) };
        }
        case 'orch_open_gate': {
          const kind = stringArg(args, 'kind');
          const question = stringArg(args, 'question');
          if (!kind || !question) {
            return { text: 'orch_open_gate requires kind and question', isError: true };
          }
          const gate = await context.openGate({
            kind: kind as OpenGateInput['kind'],
            question,
            ...(stringArrayArg(args, 'options') !== undefined
              ? { options: stringArrayArg(args, 'options') }
              : {}),
            requestedBySeatId: authSeatId,
            ...(stringArg(args, 'taskId') !== undefined
              ? { taskId: stringArg(args, 'taskId') }
              : {})
          });
          return { text: JSON.stringify(cleanGate(gate), null, 2) };
        }
        default:
          return { text: `Unknown tool: ${toolName}`, isError: true };
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { text: message, isError: true };
    }
  };

  const server = http.createServer((req, res) => {
    const authHeader = req.headers.authorization;
    const match = typeof authHeader === 'string' ? /^Bearer\s+(.+)$/.exec(authHeader) : null;
    const token = match?.[1]?.trim();
    const authSeatId = token !== undefined ? tokenToSeat.get(token) : undefined;
    if (!authSeatId) {
      jsonResponse(res, 401, { error: 'Unauthorized' });
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'GET' || req.method !== 'POST') {
      jsonResponse(res, 405, { error: 'Method Not Allowed' });
      return;
    }
    const contentLength = Number(req.headers['content-length'] ?? '0');
    if (Number.isFinite(contentLength) && contentLength > 4 * 1024 * 1024) {
      jsonResponse(res, 413, { error: 'Payload Too Large' });
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > 4 * 1024 * 1024) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => {
      if (!res.headersSent) jsonResponse(res, 400, { error: 'Bad Request' });
    });
    req.on('end', () => {
      if (tooLarge) {
        jsonResponse(res, 413, { error: 'Payload Too Large' });
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        jsonResponse(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' }
        });
        return;
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        jsonResponse(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' }
        });
        return;
      }
      const message = parsed as Record<string, unknown>;
      const id = message.id;
      if (id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      const method = typeof message.method === 'string' ? message.method : '';
      if (method === 'initialize') {
        jsonResponse(
          res,
          200,
          {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: serverName, version },
              instructions: 'Closed-world SIDERA L3 orchestration bus tools authenticated for this seat.'
            }
          },
          { 'mcp-session-id': sessionId }
        );
        return;
      }
      if (method === 'ping') {
        jsonResponse(res, 200, { jsonrpc: '2.0', id, result: {} });
        return;
      }
      if (method === 'tools/list') {
        jsonResponse(res, 200, {
          jsonrpc: '2.0',
          id,
          result: { tools: TOOL_DEFINITIONS }
        });
        return;
      }
      if (method === 'tools/call') {
        const params = asRecord(message.params);
        const name = typeof params.name === 'string' ? params.name : '';
        const args = asRecord(params.arguments);
        void executeTool(authSeatId, name, args)
          .then((outcome) => {
            if (closed || res.writableEnded || res.destroyed) return;
            jsonResponse(res, 200, {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: outcome.text }],
                ...(outcome.isError ? { isError: true } : {})
              }
            });
          })
          .catch((err) => {
            if (closed || res.writableEnded || res.destroyed) return;
            const messageText = err instanceof Error ? err.message : String(err);
            jsonResponse(res, 200, {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: messageText }],
                isError: true
              }
            });
          });
        return;
      }
      jsonResponse(res, 200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: 'Method not found' }
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Coordination MCP server did not expose a TCP port');
  }
  url = `http://127.0.0.1:${address.port}/mcp`;

  return {
    url,
    serverName,
    version,
    getSeatMcpConfig(seatId: string): ActorMcpServerConfig {
      const token = getOrCreateToken(seatId);
      return {
        name: serverName,
        transport: 'http',
        url,
        headers: { Authorization: `Bearer ${token}` }
      };
    },
    revokeSeatToken(seatId: string): void {
      const token = seatTokens.get(seatId);
      if (token !== undefined) {
        seatTokens.delete(seatId);
        tokenToSeat.delete(token);
      }
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
  };
}

export const createCoordinationMcpServer = startCoordinationMcpServer;

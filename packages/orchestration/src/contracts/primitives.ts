import type {
  AcquireWorkspaceInput,
  BlackboardEntry,
  ChannelDefinition,
  ChannelMessage,
  ClaimTaskInput,
  ConvergenceState,
  CreateChannelInput,
  CreateTaskInput,
  DecisionGate,
  DispatchLease,
  EnqueueWakeInput,
  InspectWorkspacePatchOptions,
  MailMessage,
  MergeWorkspaceBranchOptions,
  OpenGateInput,
  PostChannelInput,
  PutBlackboardInput,
  RegisterSeatInput,
  ReleaseWorkspaceOptions,
  ReportDispatchInput,
  ResolveGateInput,
  SeatDefinition,
  SendMailInput,
  SendMailResult,
  SettleInboxOptions,
  SettledInboxResult,
  TaskRecord,
  TaskReviewInput,
  UpdateSeatPatch,
  UpdateTaskOptions,
  UpdateTaskPatch,
  WakeItem,
  WorkspaceDiffSummary,
  WorkspaceLease,
  WorkspaceMergeResult,
  WorkspacePatchSummary
} from './types.js';

export interface SetSeatHoldOptions {
  readonly reason?: string | null;
  /** Optional auto-release TTL in milliseconds. When elapsed, hold automatically clears and pending wakes run. */
  readonly ttlMs?: number;
}

export interface SeatManager {
  registerSeat(input: RegisterSeatInput): Promise<SeatDefinition>;
  updateSeat(seatId: string, patch: UpdateSeatPatch): Promise<SeatDefinition>;
  getSeat(seatId: string): Promise<SeatDefinition | null>;
  listSeats(): Promise<readonly SeatDefinition[]>;
  setHold(
    seatId: string,
    onHold: boolean,
    options?: SetSeatHoldOptions
  ): Promise<SeatDefinition>;
}

export interface MessagingBus {
  sendMail(input: SendMailInput): Promise<SendMailResult>;
  listInbox(
    seatId: string,
    options?: { readonly includeSettled?: boolean }
  ): Promise<readonly MailMessage[]>;
  readInbox(
    seatId: string,
    options?: { readonly includeSettled?: boolean }
  ): Promise<readonly MailMessage[]>;
  getMessage(messageId: string): Promise<MailMessage | null>;
  listMessages(): Promise<readonly MailMessage[]>;
  settleInbox(seatId: string, options?: SettleInboxOptions): Promise<SettledInboxResult>;

  createChannel(input: CreateChannelInput): Promise<ChannelDefinition>;
  getChannel(channelId: string): Promise<ChannelDefinition | null>;
  listChannels(): Promise<readonly ChannelDefinition[]>;
  postChannel(input: PostChannelInput): Promise<ChannelMessage>;
  readChannel(
    channelId: string,
    options?: { readonly afterSequence?: number }
  ): Promise<readonly ChannelMessage[]>;
  listChannelMessages(
    channelId: string,
    options?: { readonly afterSequence?: number }
  ): Promise<readonly ChannelMessage[]>;
}

export interface TaskBoard {
  createTask(input: CreateTaskInput): Promise<TaskRecord>;
  updateTask(
    taskId: string,
    patch: UpdateTaskPatch,
    options?: UpdateTaskOptions
  ): Promise<TaskRecord>;
  getTask(taskId: string): Promise<TaskRecord | null>;
  listTasks(): Promise<readonly TaskRecord[]>;
  claimTask(input: ClaimTaskInput): Promise<DispatchLease>;
  reportDispatch(input: ReportDispatchInput): Promise<DispatchLease>;
  fenceDispatch(dispatchId: string, reason?: string): Promise<DispatchLease>;
  getDispatch(dispatchId: string): Promise<DispatchLease | null>;
  listDispatches(taskId?: string): Promise<readonly DispatchLease[]>;
  acceptTaskReview(taskId: string, input?: TaskReviewInput): Promise<TaskRecord>;
  rejectTaskReview(taskId: string, input?: TaskReviewInput): Promise<TaskRecord>;
  reopenTask(taskId: string): Promise<TaskRecord>;
  evaluateConvergence(): Promise<ConvergenceState>;
  putBlackboard(input: PutBlackboardInput): Promise<BlackboardEntry>;
  getBlackboard(key: string): Promise<BlackboardEntry | null>;
  listBlackboard(): Promise<readonly BlackboardEntry[]>;
}

export interface WorkspaceManager {
  acquireWorkspace(input: AcquireWorkspaceInput): Promise<WorkspaceLease>;
  releaseWorkspace(
    leaseId: string,
    options?: ReleaseWorkspaceOptions
  ): Promise<WorkspaceLease>;
  inspectWorkspaceDiff(leaseId: string): Promise<WorkspaceDiffSummary>;
  reattachWorkspace(leaseId: string): Promise<{
    readonly lease: WorkspaceLease;
    readonly recreated: boolean;
  }>;
  inspectWorkspacePatch(
    leaseId: string,
    options?: InspectWorkspacePatchOptions
  ): Promise<WorkspacePatchSummary>;
  mergeWorkspaceBranch(
    leaseId: string,
    options?: MergeWorkspaceBranchOptions
  ): Promise<WorkspaceMergeResult>;
  getWorkspaceLease(leaseId: string): Promise<WorkspaceLease | null>;
  listWorkspaceLeases(): Promise<readonly WorkspaceLease[]>;
}

export interface GateAndWakeManager {
  openGate(input: OpenGateInput): Promise<DecisionGate>;
  resolveGate(input: ResolveGateInput): Promise<DecisionGate>;
  cancelGate(gateId: string, reason?: string): Promise<DecisionGate>;
  getGate(gateId: string): Promise<DecisionGate | null>;
  listGates(): Promise<readonly DecisionGate[]>;

  enqueueWake(input: EnqueueWakeInput): Promise<WakeItem>;
  drainWakeBatch(seatId: string): Promise<readonly WakeItem[]>;
  listWakeItems(seatId?: string): Promise<readonly WakeItem[]>;
}

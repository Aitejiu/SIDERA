import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createFakeActorHost } from '../adapters/fake-actor.js';
import { createFsOrchestrationStore } from '../adapters/fs-orchestration-store.js';
import {
  OrchestrationConflictError,
  OrchestrationError,
  OrchestrationNotFoundError,
  OrchestrationValidationError,
  type ActorMcpServerConfig,
  type ActorPort,
  type ActorTurnRequest,
  type ActorTurnResult,
  type AssignAndWakeTaskInput,
  type ChannelDefinition,
  type ChannelMessage,
  type ClaimTaskInput,
  type ConvergenceState,
  type CreateTaskInput,
  type DecisionGate,
  type DispatchLease,
  type EnqueueWakeInput,
  type GateAndWakeManager,
  type MailMessage,
  type MessagingBus,
  type OpenGateInput,
  type OrchestrationEvent,
  type OrchestrationHub,
  type OrchestrationHubOptions,
  type OrchestrationRun,
  type OrchestrationRunState,
  type OrchestrationStorePort,
  type PermissionPolicy,
  type PutBlackboardInput,
  type RecoverAfterRestartResult,
  type SeatDefinition,
  type SeatManager,
  type SeatWakePromptContext,
  type SeatWakePromptFormatter,
  type SendMailInput,
  type SendMailResult,
  type SetSeatHoldOptions,
  type SettleInboxOptions,
  type SettledInboxResult,
  type TaskBoard,
  type TaskRecord,
  type TaskReviewInput,
  type TaskStatus,
  type WakeItem,
  type WakePromptResult,
  type WaitForIdleOptions,
  type WorkspaceLease,
  type WorkspaceManager
} from '../contracts/index.js';
import {
  createGateAndWakeManager,
  createMessagingBus,
  createSeatManager,
  createTaskBoard,
  createWorkspaceManager,
  narrowPermissions
} from '../primitives/index.js';
import {
  buildSeatSystemBriefing,
  buildWakePrompt
} from './wake-prompt.js';
import {
  startCoordinationMcpServer,
  type CoordinationMcpContext,
  type CoordinationMcpServer
} from './coordination-mcp-server.js';

function normalizeWakeQuietWindowMs(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new OrchestrationValidationError('defaultWakeQuietWindowMs must be a finite number >= 0');
  }
  return value;
}

function normalizeState(raw: OrchestrationRunState): OrchestrationRunState {
  return {
    runId: raw.runId,
    objective: raw.objective,
    ...(typeof raw.defaultCwd === 'string' ? { defaultCwd: raw.defaultCwd } : {}),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    seats: raw.seats ?? {},
    tasks: raw.tasks ?? {},
    dispatches: raw.dispatches ?? {},
    blackboard: raw.blackboard ?? {},
    workspaceLeases: raw.workspaceLeases ?? {},
    gates: raw.gates ?? {},
    channels: raw.channels ?? {},
    wakeItems: raw.wakeItems ?? [],
    ...(raw.channelCursors !== undefined ? { channelCursors: raw.channelCursors } : {})
  };
}

interface InFlightTurn {
  readonly turnId: string;
  readonly seatId: string;
  readonly sessionKey: string;
  readonly abortController: AbortController;
  promise: Promise<ActorTurnResult | null>;
}

interface IdleWaiter {
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  timer: NodeJS.Timeout | null;
}

class OrchestrationRunImpl implements OrchestrationRun {
  readonly id: string;
  readonly runId: string;
  readonly seats: SeatManager;
  readonly bus: MessagingBus;
  readonly tasks: TaskBoard;
  readonly worktrees: WorkspaceManager;
  readonly gates: GateAndWakeManager;

  private readonly actorHost: ActorPort;
  private readonly seatsPrimitive: SeatManager;
  private readonly busPrimitive: MessagingBus;
  private readonly tasksPrimitive: TaskBoard;
  private readonly worktreesPrimitive: WorkspaceManager;
  private readonly gatesPrimitive: GateAndWakeManager;
  private readonly store: OrchestrationStorePort;
  private readonly eventLog: OrchestrationEvent[];
  private readonly subscribers = new Set<(event: OrchestrationEvent) => void>();
  private readonly inFlightTurns = new Map<string, InFlightTurn>();
  private readonly idleWaiters = new Set<IdleWaiter>();
  private readonly quietTimers = new Map<string, NodeJS.Timeout>();
  private readonly holdTimers = new Map<string, NodeJS.Timeout>();
  private explicitWakeDepth = 0;
  private runWakeQuietWindowMs: number;
  private formatSeatWakePrompt: SeatWakePromptFormatter | undefined;
  private stateValue: OrchestrationRunState;
  private eventSeq: number;
  private persistChain: Promise<void> = Promise.resolve();
  private disposed = false;
  private running = false;
  private mcpServer: CoordinationMcpServer | null = null;
  private mcpStarting: Promise<CoordinationMcpServer> | null = null;
  private schedulerActive = false;
  private schedulerDirty = false;
  private schedulerPromise: Promise<void> | null = null;

  constructor(params: {
    readonly runId: string;
    readonly initialState: OrchestrationRunState;
    readonly initialEvents: readonly OrchestrationEvent[];
    readonly store: OrchestrationStorePort;
    readonly worktreesRoot: string;
    readonly actorHost: ActorPort;
    readonly runWakeQuietWindowMs?: number;
    readonly formatSeatWakePrompt?: SeatWakePromptFormatter;
  }) {
    this.id = params.runId;
    this.runId = params.runId;
    this.store = params.store;
    this.actorHost = params.actorHost;
    this.runWakeQuietWindowMs = params.runWakeQuietWindowMs ?? 0;
    this.formatSeatWakePrompt = params.formatSeatWakePrompt;
    this.stateValue = normalizeState(params.initialState);
    this.eventLog = [...params.initialEvents];
    this.eventSeq = this.eventLog.reduce((max, event) => Math.max(max, event.seq), 0);

    const emitEvent = (kind: string, payload?: Readonly<Record<string, unknown>>) =>
      this.emitEvent(kind, payload);

    this.seatsPrimitive = createSeatManager({
      getSeats: () => this.stateValue.seats,
      setSeats: async (seats) => {
        await this.replaceState({ seats });
      },
      emitEvent
    });

    this.tasksPrimitive = createTaskBoard({
      persistence: {
        load: () => ({
          tasks: this.stateValue.tasks,
          dispatches: this.stateValue.dispatches,
          blackboard: this.stateValue.blackboard
        }),
        save: async (snapshot) => {
          await this.replaceState({
            tasks: snapshot.tasks,
            dispatches: snapshot.dispatches,
            blackboard: snapshot.blackboard
          });
        }
      },
      emitEvent
    });

    this.worktreesPrimitive = createWorkspaceManager({
      worktreesRoot: params.worktreesRoot,
      persistence: {
        load: () => this.stateValue.workspaceLeases,
        save: async (leases) => {
          await this.replaceState({ workspaceLeases: leases });
        }
      },
      emitEvent
    });

    this.busPrimitive = createMessagingBus({
      persistence: {
        load: async () => {
          const seatIds = new Set<string>(Object.keys(this.stateValue.seats));
          if (this.store.listMailboxSeatIds) {
            for (const seatId of await this.store.listMailboxSeatIds(this.runId)) {
              seatIds.add(seatId);
            }
          }
          const messageById = new Map<string, MailMessage>();
          for (const seatId of seatIds) {
            for (const message of await this.store.loadMailbox(this.runId, seatId)) {
              messageById.set(message.messageId, message);
            }
          }
          const channels: Record<string, ChannelDefinition> = { ...this.stateValue.channels };
          const channelMessages: Record<string, ChannelMessage[]> = {};
          for (const channelId of Object.keys(channels)) {
            channelMessages[channelId] = [...(await this.store.loadChannel(this.runId, channelId))];
          }
          return {
            messages: [...messageById.values()],
            channels,
            channelMessages
          };
        },
        save: async (snapshot) => {
          await this.replaceState({ channels: snapshot.channels });
          const mailboxes = new Map<string, MailMessage[]>();
          for (const message of snapshot.messages) {
            const list = mailboxes.get(message.toSeatId) ?? [];
            list.push(message);
            mailboxes.set(message.toSeatId, list);
          }
          for (const [seatId, messages] of mailboxes) {
            await this.store.saveMailbox(this.runId, seatId, messages);
          }
          for (const channelId of Object.keys(snapshot.channels)) {
            await this.store.saveChannel(
              this.runId,
              channelId,
              snapshot.channels[channelId] ?? null,
              snapshot.channelMessages[channelId] ?? []
            );
          }
        }
      },
      isSeatOnHold: (seatId) => this.stateValue.seats[seatId]?.onHold === true,
      emitEvent
    });

    this.gatesPrimitive = createGateAndWakeManager({
      persistence: {
        load: () => ({
          gates: this.stateValue.gates,
          wakeItems: this.stateValue.wakeItems
        }),
        save: async (snapshot) => {
          await this.replaceState({
            gates: snapshot.gates,
            wakeItems: snapshot.wakeItems
          });
        }
      },
      getSeat: (seatId) => this.stateValue.seats[seatId] ?? null,
      getActiveCount: (seatId) => this.inFlightCountForSeat(seatId),
      onGateOpened: async (gate) => {
        await this.blockTaskForGate(gate);
      },
      onGateResolved: async (gate) => {
        await this.unblockTaskForGate(gate, true);
      },
      onGateCancelled: async (gate) => {
        await this.unblockTaskForGate(gate, false);
      },
      emitEvent
    });

    this.seats = this.buildSeatsFacade();
    this.bus = this.buildBusFacade();
    this.tasks = this.buildTasksFacade();
    this.worktrees = this.buildWorktreesFacade();
    this.gates = this.buildGatesFacade();
    this.syncAllHoldTimers();
  }

  get state(): OrchestrationRunState {
    return this.stateValue;
  }

  async getState(): Promise<OrchestrationRunState> {
    return this.stateValue;
  }

  async setDefaultCwd(defaultCwd: string): Promise<void> {
    await this.replaceState({ defaultCwd: path.resolve(defaultCwd) });
  }

  applyWakeOptions(options: {
    readonly defaultWakeQuietWindowMs?: number;
    readonly formatSeatWakePrompt?: SeatWakePromptFormatter;
  }): void {
    if (options.defaultWakeQuietWindowMs !== undefined) {
      this.runWakeQuietWindowMs =
        normalizeWakeQuietWindowMs(options.defaultWakeQuietWindowMs) ?? 0;
    }
    if (options.formatSeatWakePrompt !== undefined) {
      this.formatSeatWakePrompt = options.formatSeatWakePrompt;
    }
  }

  private effectiveWakeQuietWindowMs(seat: SeatDefinition | undefined): number {
    if (!seat) return 0;
    const configured = seat.wakeQuietWindowMs ?? this.runWakeQuietWindowMs;
    return typeof configured === 'number' && Number.isFinite(configured) && configured > 0
      ? configured
      : 0;
  }

  private clearQuietTimer(seatId: string): void {
    const timer = this.quietTimers.get(seatId);
    if (!timer) return;
    clearTimeout(timer);
    this.quietTimers.delete(seatId);
  }

  private clearAllQuietTimers(): void {
    for (const timer of this.quietTimers.values()) clearTimeout(timer);
    this.quietTimers.clear();
  }

  private armQuietTimer(seatId: string): void {
    if (!this.running || this.disposed || this.explicitWakeDepth > 0) return;
    const seat = this.stateValue.seats[seatId];
    if (!seat || seat.onHold) return;
    const quietMs = this.effectiveWakeQuietWindowMs(seat);
    if (quietMs <= 0) return;
    this.clearQuietTimer(seatId);
    const timer = setTimeout(() => {
      this.quietTimers.delete(seatId);
      if (!this.running || this.disposed) {
        this.checkIdle();
        return;
      }
      const current = this.stateValue.seats[seatId];
      if (current?.onHold) {
        this.checkIdle();
        return;
      }
      this.scheduleReactive();
    }, quietMs);
    timer.unref?.();
    this.quietTimers.set(seatId, timer);
  }

  private clearHoldTimer(seatId: string): void {
    const timer = this.holdTimers.get(seatId);
    if (!timer) return;
    clearTimeout(timer);
    this.holdTimers.delete(seatId);
  }

  private clearAllHoldTimers(): void {
    for (const timer of this.holdTimers.values()) clearTimeout(timer);
    this.holdTimers.clear();
  }

  private syncHoldTimerForSeat(seat: SeatDefinition): void {
    this.clearHoldTimer(seat.seatId);
    if (!seat.onHold || !seat.holdExpiresAt) return;
    const expiresAt = Date.parse(seat.holdExpiresAt);
    if (!Number.isFinite(expiresAt)) return;
    const delay = Math.max(0, expiresAt - Date.now());
    const timer = setTimeout(() => {
      this.holdTimers.delete(seat.seatId);
      if (this.disposed) return;
      void this.expireSeatHold(seat.seatId).catch(() => {});
    }, delay);
    timer.unref?.();
    this.holdTimers.set(seat.seatId, timer);
  }

  private syncAllHoldTimers(): void {
    for (const seat of Object.values(this.stateValue.seats)) {
      this.syncHoldTimerForSeat(seat);
    }
  }

  private async expireSeatHold(seatId: string): Promise<void> {
    this.clearHoldTimer(seatId);
    if (this.disposed) return;
    const seat = this.stateValue.seats[seatId];
    if (!seat || !seat.onHold) return;
    if (seat.holdExpiresAt) {
      const expiresAt = Date.parse(seat.holdExpiresAt);
      if (Number.isFinite(expiresAt) && expiresAt > Date.now()) {
        this.syncHoldTimerForSeat(seat);
        return;
      }
    }
    this.clearQuietTimer(seatId);
    await this.seatsPrimitive.setHold(seatId, false);
    await this.emitEvent('seat_hold_expired', {
      seatId,
      ...(seat.holdReason !== undefined ? { reason: seat.holdReason } : {}),
      ...(seat.holdExpiresAt !== undefined ? { expiredAt: seat.holdExpiresAt } : {})
    });
    if (this.running) {
      await this.handleSeatMayBeRunnable(seatId);
      this.scheduleReactive();
    }
  }

  private async applySeatHold(
    seatId: string,
    onHold: boolean,
    holdOptions: SetSeatHoldOptions | undefined,
    triggerScheduler: boolean
  ): Promise<SeatDefinition> {
    const seat = await this.seatsPrimitive.setHold(seatId, onHold, holdOptions);
    this.clearQuietTimer(seatId);
    this.syncHoldTimerForSeat(seat);
    if (triggerScheduler && this.running) {
      await this.handleSeatMayBeRunnable(seatId);
    }
    return seat;
  }

  private async enqueueWakeWithQuiet(input: EnqueueWakeInput): Promise<WakeItem> {
    const item = await this.gatesPrimitive.enqueueWake(input);
    if (this.running && this.explicitWakeDepth === 0) {
      const seat = this.stateValue.seats[item.seatId];
      if (seat && !seat.onHold && this.effectiveWakeQuietWindowMs(seat) > 0) {
        this.armQuietTimer(item.seatId);
      } else {
        this.scheduleReactive();
      }
    }
    return item;
  }

  private buildSeatsFacade(): SeatManager {
    return {
      registerSeat: async (input) => {
        const seat = await this.seatsPrimitive.registerSeat(input);
        this.syncHoldTimerForSeat(seat);
        if (seat.onHold || this.effectiveWakeQuietWindowMs(seat) <= 0) {
          this.clearQuietTimer(seat.seatId);
        }
        if (this.running) await this.handleSeatMayBeRunnable(seat.seatId);
        return seat;
      },
      updateSeat: async (seatId, patch) => {
        const seat = await this.seatsPrimitive.updateSeat(seatId, patch);
        this.syncHoldTimerForSeat(seat);
        if (seat.onHold || this.effectiveWakeQuietWindowMs(seat) <= 0) {
          this.clearQuietTimer(seat.seatId);
        }
        if (this.running) await this.handleSeatMayBeRunnable(seatId);
        return seat;
      },
      getSeat: (seatId) => this.seatsPrimitive.getSeat(seatId),
      listSeats: () => this.seatsPrimitive.listSeats(),
      setHold: async (seatId, onHold, holdOptions) => {
        return this.applySeatHold(seatId, onHold, holdOptions, true);
      }
    };
  }

  private buildBusFacade(): MessagingBus {
    return {
      sendMail: async (input) => {
        const result = await this.busPrimitive.sendMail(input);
        if (this.running) await this.handleMailReactive(result, true);
        return result;
      },
      listInbox: (seatId, options) => this.busPrimitive.listInbox(seatId, options),
      readInbox: (seatId, options) => this.busPrimitive.readInbox(seatId, options),
      getMessage: (messageId) => this.busPrimitive.getMessage(messageId),
      listMessages: () => this.busPrimitive.listMessages(),
      settleInbox: (seatId, options) => this.busPrimitive.settleInbox(seatId, options),
      createChannel: (input) => this.busPrimitive.createChannel(input),
      getChannel: (channelId) => this.busPrimitive.getChannel(channelId),
      listChannels: () => this.busPrimitive.listChannels(),
      postChannel: async (input) => {
        const message = await this.busPrimitive.postChannel(input);
        await this.advanceChannelCursor(
          message.fromSeatId,
          message.channelId,
          message.sequence
        );
        if (this.running) await this.handleChannelReactive(message, true);
        return message;
      },
      readChannel: (channelId, options) => this.busPrimitive.readChannel(channelId, options),
      listChannelMessages: (channelId, options) =>
        this.busPrimitive.listChannelMessages(channelId, options)
    };
  }

  private buildTasksFacade(): TaskBoard {
    return {
      createTask: async (input) => {
        const task = await this.tasksPrimitive.createTask(input);
        if (this.running) await this.handleTaskReactive(task, true);
        return task;
      },
      updateTask: async (taskId, patch, options) => {
        const task = await this.tasksPrimitive.updateTask(taskId, patch, options);
        if (this.running) await this.handleTaskReactive(task, true);
        return task;
      },
      getTask: (taskId) => this.tasksPrimitive.getTask(taskId),
      listTasks: () => this.tasksPrimitive.listTasks(),
      claimTask: (input) => this.tasksPrimitive.claimTask(input),
      reportDispatch: async (input) => {
        const dispatch = await this.tasksPrimitive.reportDispatch(input);
        await this.releaseWorkspaceLeaseForDispatch(dispatch);
        if (this.running) await this.handleAfterDispatchReactive(dispatch, true);
        return dispatch;
      },
      fenceDispatch: async (dispatchId, reason) => {
        const dispatch = await this.tasksPrimitive.fenceDispatch(dispatchId, reason);
        await this.releaseWorkspaceLeaseForDispatch(dispatch);
        if (this.running) {
          const task = this.stateValue.tasks[dispatch.taskId];
          if (task) await this.handleTaskReactive(task, true);
        }
        return dispatch;
      },
      getDispatch: (dispatchId) => this.tasksPrimitive.getDispatch(dispatchId),
      listDispatches: (taskId) => this.tasksPrimitive.listDispatches(taskId),
      acceptTaskReview: async (taskId, input) => {
        const task = await this.tasksPrimitive.acceptTaskReview(taskId, input);
        if (this.running) await this.handleAfterReviewReactive(task, 'accept', true);
        return task;
      },
      rejectTaskReview: async (taskId, input) => {
        const task = await this.tasksPrimitive.rejectTaskReview(taskId, input);
        if (this.running) await this.handleAfterReviewReactive(task, 'reject', true);
        return task;
      },
      reopenTask: async (taskId) => {
        const task = await this.tasksPrimitive.reopenTask(taskId);
        if (this.running) await this.handleTaskReactive(task, true);
        return task;
      },
      evaluateConvergence: () => this.tasksPrimitive.evaluateConvergence(),
      putBlackboard: (input) => this.tasksPrimitive.putBlackboard(input),
      getBlackboard: (key) => this.tasksPrimitive.getBlackboard(key),
      listBlackboard: () => this.tasksPrimitive.listBlackboard()
    };
  }

  private buildWorktreesFacade(): WorkspaceManager {
    return {
      acquireWorkspace: (input) => this.worktreesPrimitive.acquireWorkspace(input),
      releaseWorkspace: (leaseId, options) =>
        this.worktreesPrimitive.releaseWorkspace(leaseId, options),
      inspectWorkspaceDiff: (leaseId) => this.worktreesPrimitive.inspectWorkspaceDiff(leaseId),
      reattachWorkspace: (leaseId) => this.worktreesPrimitive.reattachWorkspace(leaseId),
      inspectWorkspacePatch: (leaseId, options) =>
        this.worktreesPrimitive.inspectWorkspacePatch(leaseId, options),
      mergeWorkspaceBranch: (leaseId, options) =>
        this.worktreesPrimitive.mergeWorkspaceBranch(leaseId, options),
      getWorkspaceLease: (leaseId) => this.worktreesPrimitive.getWorkspaceLease(leaseId),
      listWorkspaceLeases: () => this.worktreesPrimitive.listWorkspaceLeases()
    };
  }

  private buildGatesFacade(): GateAndWakeManager {
    return {
      openGate: (input) => this.gatesPrimitive.openGate(input),
      resolveGate: async (input) => {
        const gate = await this.gatesPrimitive.resolveGate(input);
        if (this.running) this.scheduleReactive();
        return gate;
      },
      cancelGate: async (gateId, reason) => {
        const gate = await this.gatesPrimitive.cancelGate(gateId, reason);
        if (this.running) this.scheduleReactive();
        return gate;
      },
      getGate: (gateId) => this.gatesPrimitive.getGate(gateId),
      listGates: () => this.gatesPrimitive.listGates(),
      enqueueWake: async (input) => {
        return this.enqueueWakeWithQuiet(input);
      },
      drainWakeBatch: (seatId) => this.gatesPrimitive.drainWakeBatch(seatId),
      listWakeItems: (seatId) => this.gatesPrimitive.listWakeItems(seatId)
    };
  }

  private replaceState(patch: Partial<OrchestrationRunState>): Promise<void> {
    this.stateValue = {
      ...this.stateValue,
      ...patch,
      updatedAt: new Date().toISOString()
    };
    const snapshot = this.stateValue;
    const next = this.persistChain
      .catch(() => {})
      .then(() => this.store.saveRunState(this.runId, snapshot));
    this.persistChain = next;
    return next;
  }

  private async emitEvent(
    kind: string,
    payload?: Readonly<Record<string, unknown>>
  ): Promise<void> {
    this.eventSeq += 1;
    const event: OrchestrationEvent = {
      seq: this.eventSeq,
      runId: this.runId,
      kind,
      type: kind,
      ...(payload !== undefined ? { payload } : {}),
      timestamp: new Date().toISOString()
    };
    this.eventLog.push(event);
    await this.store.appendEvent(this.runId, event);
    for (const subscriber of [...this.subscribers]) {
      try {
        subscriber(event);
      } catch {
        // Event observers must not break run operations.
      }
    }
  }

  private async blockTaskForGate(gate: DecisionGate): Promise<void> {
    if (!gate.taskId) return;
    const task = this.stateValue.tasks[gate.taskId];
    if (!task) return;
    if (task.status === 'completed' || task.status === 'cancelled') return;
    try {
      await this.tasksPrimitive.updateTask(gate.taskId, {
        status: 'blocked',
        blockedByGateId: gate.gateId
      });
    } catch {
      // Gate opening should not fail if the task is already transitioning.
    }
  }

  private async unblockTaskForGate(gate: DecisionGate, resolved: boolean): Promise<void> {
    let task = gate.taskId ? this.stateValue.tasks[gate.taskId] : undefined;
    let activeDispatch = task?.activeDispatchId
      ? this.stateValue.dispatches[task.activeDispatchId]
      : undefined;
    if (gate.taskId && task) {
      if (task.status === 'completed' || task.status === 'cancelled') {
        task = undefined;
        activeDispatch = undefined;
      } else {
        const hasActiveDispatch = activeDispatch?.status === 'active';
        const depsDone = task.deps.every(
          (dep) => this.stateValue.tasks[dep]?.status === 'completed'
        );
        const nextStatus: TaskStatus = hasActiveDispatch
          ? 'in_progress'
          : depsDone
            ? 'ready'
            : 'pending';
        try {
          await this.tasksPrimitive.updateTask(gate.taskId, {
            status: nextStatus,
            blockedByGateId: null
          });
          task = this.stateValue.tasks[gate.taskId] ?? task;
        } catch {
          // Keep gate resolution authoritative even if the task already moved.
        }
      }
    }
    if (resolved) {
      const targetSeatId =
        gate.requestedBySeatId ?? activeDispatch?.seatId ?? task?.assigneeSeatId;
      if (targetSeatId) {
        await this.enqueueWakeWithQuiet({
          seatId: targetSeatId,
          reason: 'gate_resolved',
          sourceId: gate.gateId,
          priority: 1
        });
        if (this.running) this.scheduleReactive();
      }
    }
  }

  private inFlightCountForSeat(seatId: string): number {
    let count = 0;
    for (const turn of this.inFlightTurns.values()) {
      if (turn.seatId === seatId) count += 1;
    }
    return count;
  }

  private async enqueueWakeIfMissing(
    seatId: string,
    reason: string,
    sourceId: string,
    priority: number
  ): Promise<WakeItem | null> {
    const pending = await this.gatesPrimitive.listWakeItems(seatId);
    const existing = pending.find(
      (item) =>
        (item.reason === reason || item.reasons?.includes(reason) === true) &&
        (item.sourceId === sourceId || item.sourceIds?.includes(sourceId) === true)
    );
    if (existing) return null;
    return this.enqueueWakeWithQuiet({
      seatId,
      reason,
      sourceId,
      priority
    });
  }

  private async handleMailReactive(
    result: SendMailResult,
    wakeAlways: boolean
  ): Promise<void> {
    if (result.duplicate) return;
    const message = result.message;
    if (result.hopLimitExceeded) {
      await this.gatesPrimitive.openGate({
        kind: 'escalation',
        question: `Autonomous mail hop limit exceeded between ${message.fromSeatId} and ${message.toSeatId}`,
        requestedBySeatId: message.fromSeatId
      });
      if (this.running) this.scheduleReactive();
      return;
    }
    if (message.act === 'note') return;
    if (wakeAlways || this.running) {
      const priority =
        message.act === 'request' ||
        message.act === 'query' ||
        message.act === 'propose'
          ? 2
          : 3;
      await this.enqueueWakeIfMissing(
        message.toSeatId,
        'direct_mail',
        message.messageId,
        priority
      );
      if (this.running) this.scheduleReactive();
    }
  }

  private async handleChannelReactive(
    message: ChannelMessage,
    wakeAlways: boolean
  ): Promise<void> {
    if (!(wakeAlways || this.running)) return;
    for (const seatId of message.wakeSeatIds) {
      await this.enqueueWakeIfMissing(seatId, 'channel_wake', message.messageId, 3);
    }
    if (this.running) this.scheduleReactive();
  }

  private async wakeReviewersForTask(
    task: TaskRecord,
    wakeAlways: boolean
  ): Promise<void> {
    if (!(wakeAlways || this.running)) return;
    const latestDispatch = task.latestDispatchId
      ? this.stateValue.dispatches[task.latestDispatchId]
      : undefined;
    const seats = Object.values(this.stateValue.seats).filter(
      (seat) => latestDispatch?.seatId !== seat.seatId
    );
    const explicitReviewers = seats.filter(
      (seat) => seat.authority?.canReviewTasks === true
    );
    const reviewerSeats =
      explicitReviewers.length > 0
        ? explicitReviewers
        : seats.filter(
            (seat) =>
              seat.authority?.canReviewTasks !== false &&
              /review|qa|audit/i.test(
                `${seat.roleTitle ?? ''} ${seat.name} ${seat.seatId}`
              )
          );
    for (const seat of reviewerSeats) {
      await this.enqueueWakeIfMissing(seat.seatId, 'task_review', task.taskId, 2);
    }
    if (this.running) this.scheduleReactive();
  }

  private async wakeReadyAssignedTasks(wakeAlways: boolean): Promise<void> {
    if (!(wakeAlways || this.running)) return;
    for (const task of Object.values(this.stateValue.tasks)) {
      if (task.status !== 'ready' || !task.assigneeSeatId) continue;
      await this.enqueueWakeIfMissing(
        task.assigneeSeatId,
        'task_assigned',
        task.taskId,
        2
      );
    }
    if (this.running) this.scheduleReactive();
  }

  private async handleTaskReactive(task: TaskRecord, wakeAlways: boolean): Promise<void> {
    if (task.status === 'ready' && task.assigneeSeatId) {
      if (wakeAlways || this.running) {
        await this.enqueueWakeIfMissing(
          task.assigneeSeatId,
          'task_assigned',
          task.taskId,
          2
        );
        if (this.running) this.scheduleReactive();
      }
    }
    if (task.status === 'in_review') {
      await this.wakeReviewersForTask(task, wakeAlways);
    }
    if (task.status === 'completed') {
      await this.wakeReadyAssignedTasks(wakeAlways);
    }
  }

  private async handleAfterDispatchReactive(
    dispatch: DispatchLease,
    wakeAlways: boolean
  ): Promise<void> {
    const task = this.stateValue.tasks[dispatch.taskId];
    await this.wakeReadyAssignedTasks(wakeAlways);
    if (task?.status === 'in_review') {
      await this.wakeReviewersForTask(task, wakeAlways);
    }
  }

  private async handleAfterReviewReactive(
    task: TaskRecord,
    decision: 'accept' | 'reject',
    wakeAlways: boolean
  ): Promise<void> {
    if (decision === 'reject' && task.assigneeSeatId) {
      if (wakeAlways || this.running) {
        await this.enqueueWakeIfMissing(
          task.assigneeSeatId,
          'task_assigned',
          task.taskId,
          2
        );
      }
    }
    await this.wakeReadyAssignedTasks(wakeAlways);
    if (this.running) this.scheduleReactive();
  }

  private async handleSeatMayBeRunnable(seatId: string): Promise<void> {
    const seat = this.stateValue.seats[seatId];
    if (!seat || seat.onHold) return;
    await this.ensureUnreadInboxWake(seatId, { includeHeld: false });
    this.scheduleReactive();
  }

  private async ensureUnreadInboxWake(
    seatId: string,
    options: { readonly includeHeld: boolean }
  ): Promise<boolean> {
    const seat = this.stateValue.seats[seatId];
    if (!seat) return false;
    if (seat.onHold && !options.includeHeld) return false;
    const pending = await this.gatesPrimitive.listWakeItems(seatId);
    if (pending.length > 0) return false;
    const inbox = await this.busPrimitive.listInbox(seatId);
    const unread = inbox.filter(
      (message) => message.status === 'active' && message.act !== 'note'
    );
    if (unread.length === 0) return false;
    const priority = unread.some(
      (message) =>
        message.act === 'request' ||
        message.act === 'query' ||
        message.act === 'propose'
    )
      ? 2
      : 3;
    await this.enqueueWakeWithQuiet({
      seatId,
      reason: 'direct_mail',
      sourceId: unread[0]!.messageId,
      priority
    });
    return true;
  }

  private async scanUnreadInboxWakes(includeHeld: boolean): Promise<string[]> {
    const reenqueued: string[] = [];
    for (const seat of Object.values(this.stateValue.seats)) {
      const enqueued = await this.ensureUnreadInboxWake(seat.seatId, { includeHeld });
      if (enqueued) reenqueued.push(seat.seatId);
    }
    return reenqueued;
  }

  private findActiveDispatchForSeat(seatId: string): DispatchLease | null {
    const active = Object.values(this.stateValue.dispatches)
      .filter((dispatch) => dispatch.seatId === seatId && dispatch.status === 'active')
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return active[0] ?? null;
  }

  private async sendMailViaMcp(input: SendMailInput): Promise<SendMailResult> {
    const result = await this.busPrimitive.sendMail(input);
    await this.handleMailReactive(result, true);
    return result;
  }

  private async postChannelViaMcp(input: {
    readonly channelId: string;
    readonly fromSeatId: string;
    readonly body: string;
    readonly mentions?: readonly string[];
  }): Promise<ChannelMessage> {
    const message = await this.busPrimitive.postChannel(input);
    await this.advanceChannelCursor(
      message.fromSeatId,
      message.channelId,
      message.sequence
    );
    await this.handleChannelReactive(message, true);
    return message;
  }

  private async advanceChannelCursor(
    seatId: string,
    channelId: string,
    sequence: number
  ): Promise<void> {
    const seatCursors = this.stateValue.channelCursors?.[seatId] ?? {};
    if ((seatCursors[channelId] ?? 0) >= sequence) return;
    const nextCursors: Record<string, Record<string, number>> = {};
    for (const [id, cursors] of Object.entries(this.stateValue.channelCursors ?? {})) {
      nextCursors[id] = { ...cursors };
    }
    nextCursors[seatId] = {
      ...(nextCursors[seatId] ?? {}),
      [channelId]: sequence
    };
    await this.replaceState({ channelCursors: nextCursors });
  }

  private async createTaskViaMcp(input: CreateTaskInput): Promise<TaskRecord> {
    const task = await this.tasksPrimitive.createTask(input);
    await this.handleTaskReactive(task, true);
    return task;
  }

  private async claimTaskViaMcp(
    input: ClaimTaskInput & {
      readonly isolation?: 'shared' | 'worktree';
      readonly branchName?: string;
    }
  ): Promise<DispatchLease> {
    let worktreeLeaseId: string | undefined;
    let acquiredLeaseId: string | undefined;
    if (input.isolation !== undefined) {
      const seat = this.stateValue.seats[input.seatId];
      const effective = narrowPermissions(undefined, seat?.permissions);
      const access = effective.mode === 'read-only' ? 'read-only' : 'full-access';
      const baseDir = this.stateValue.defaultCwd ?? process.cwd();
      const lease = await this.worktreesPrimitive.acquireWorkspace({
        baseDir,
        ownerId: input.seatId,
        isolation: input.isolation,
        access,
        ...(input.branchName !== undefined ? { branchName: input.branchName } : {})
      });
      worktreeLeaseId = lease.leaseId;
      acquiredLeaseId = lease.leaseId;
    }
    try {
      return await this.tasksPrimitive.claimTask({
        taskId: input.taskId,
        seatId: input.seatId,
        ...(input.retryOf !== undefined ? { retryOf: input.retryOf } : {}),
        ...(worktreeLeaseId !== undefined ? { worktreeLeaseId } : {})
      });
    } catch (err) {
      if (acquiredLeaseId !== undefined) {
        try {
          await this.worktreesPrimitive.releaseWorkspace(acquiredLeaseId, {
            removeWorktree: true
          });
        } catch {
          // Best-effort cleanup after failed claim.
        }
      }
      throw err;
    }
  }

  private async releaseWorkspaceLeaseForDispatch(dispatch: DispatchLease): Promise<void> {
    const leaseId = dispatch.worktreeLeaseId;
    if (!leaseId) return;
    const lease = this.stateValue.workspaceLeases[leaseId];
    if (!lease || lease.status !== 'active') return;
    try {
      await this.worktreesPrimitive.releaseWorkspace(leaseId, {
        removeWorktree: false
      });
    } catch {
      // Best-effort lease release after dispatch settlement.
    }
  }

  private async reportDispatchViaMcp(input: {
    readonly dispatchId: string;
    readonly leaseEpoch: number;
    readonly outcome: 'in_review' | 'completed' | 'failed';
    readonly summary: string;
    readonly artifacts?: readonly string[];
  }): Promise<DispatchLease> {
    const dispatch = await this.tasksPrimitive.reportDispatch(input);
    await this.releaseWorkspaceLeaseForDispatch(dispatch);
    await this.handleAfterDispatchReactive(dispatch, true);
    return dispatch;
  }

  private async acceptTaskReviewViaMcp(
    taskId: string,
    input?: TaskReviewInput
  ): Promise<TaskRecord> {
    const task = await this.tasksPrimitive.acceptTaskReview(taskId, input);
    await this.handleAfterReviewReactive(task, 'accept', true);
    return task;
  }

  private async rejectTaskReviewViaMcp(
    taskId: string,
    input?: TaskReviewInput
  ): Promise<TaskRecord> {
    const task = await this.tasksPrimitive.rejectTaskReview(taskId, input);
    await this.handleAfterReviewReactive(task, 'reject', true);
    return task;
  }

  private async openGateViaMcp(input: OpenGateInput): Promise<DecisionGate> {
    return this.gatesPrimitive.openGate(input);
  }

  private buildMcpContext(): CoordinationMcpContext {
    return {
      runId: this.runId,
      objective: this.stateValue.objective,
      getSeat: (seatId) => this.stateValue.seats[seatId] ?? null,
      listSeats: () => this.seatsPrimitive.listSeats(),
      sendMail: (input) => this.sendMailViaMcp(input),
      listInbox: (seatId, options) => this.busPrimitive.listInbox(seatId, options),
      getMessage: (messageId) => this.busPrimitive.getMessage(messageId),
      settleInbox: (seatId, options) => this.busPrimitive.settleInbox(seatId, options),
      getChannel: (channelId) => this.busPrimitive.getChannel(channelId),
      postChannel: (input) => this.postChannelViaMcp(input),
      readChannel: (channelId, options) => this.busPrimitive.readChannel(channelId, options),
      listTasks: () => this.tasksPrimitive.listTasks(),
      getTask: (taskId) => this.tasksPrimitive.getTask(taskId),
      getDispatch: (dispatchId) => this.tasksPrimitive.getDispatch(dispatchId),
      getWorkspaceLease: (leaseId) => this.worktreesPrimitive.getWorkspaceLease(leaseId),
      getActiveDispatchForSeat: async (seatId) => this.findActiveDispatchForSeat(seatId),
      createTask: (input) => this.createTaskViaMcp(input),
      claimTask: (input) => this.claimTaskViaMcp(input),
      reportDispatch: (input) => this.reportDispatchViaMcp(input),
      acceptTaskReview: (taskId, input) => this.acceptTaskReviewViaMcp(taskId, input),
      rejectTaskReview: (taskId, input) => this.rejectTaskReviewViaMcp(taskId, input),
      evaluateConvergence: () => this.tasksPrimitive.evaluateConvergence(),
      putBlackboard: (input) => this.tasksPrimitive.putBlackboard(input),
      getBlackboard: (key) => this.tasksPrimitive.getBlackboard(key),
      listBlackboard: () => this.tasksPrimitive.listBlackboard(),
      openGate: (input) => this.openGateViaMcp(input),
      emitEvent: (kind, payload) => this.emitEvent(kind, payload)
    };
  }

  private async ensureMcpServer(): Promise<CoordinationMcpServer> {
    if (this.mcpServer) return this.mcpServer;
    if (this.mcpStarting) return this.mcpStarting;
    const starting = startCoordinationMcpServer({
      runId: this.runId,
      objective: this.stateValue.objective,
      context: this.buildMcpContext()
    })
      .then((server) => {
        this.mcpServer = server;
        if (this.mcpStarting === starting) this.mcpStarting = null;
        return server;
      })
      .catch((err) => {
        if (this.mcpStarting === starting) this.mcpStarting = null;
        throw err;
      });
    this.mcpStarting = starting;
    return starting;
  }

  private scheduleReactive(): void {
    if (!this.running || this.disposed) return;
    if (this.schedulerActive) {
      this.schedulerDirty = true;
      return;
    }
    this.schedulerActive = true;
    this.schedulerPromise = (async () => {
      try {
        do {
          this.schedulerDirty = false;
          await this.runSchedulerPass();
        } while (this.running && this.schedulerDirty);
      } catch {
        // Scheduler errors must not crash background execution.
      } finally {
        this.schedulerActive = false;
        this.schedulerPromise = null;
        if (this.running && this.schedulerDirty) this.scheduleReactive();
        this.checkIdle();
      }
    })();
  }

  private async runSchedulerPass(): Promise<void> {
    if (!this.running) return;
    const seats = Object.values(this.stateValue.seats);
    for (const rawSeat of seats) {
      if (!this.running) return;
      let seat = this.stateValue.seats[rawSeat.seatId] ?? rawSeat;
      if (seat.onHold && seat.holdExpiresAt) {
        const expiresAt = Date.parse(seat.holdExpiresAt);
        if (Number.isFinite(expiresAt) && expiresAt <= Date.now()) {
          await this.expireSeatHold(seat.seatId);
          seat = this.stateValue.seats[rawSeat.seatId] ?? seat;
        }
      }
      if (seat.onHold) continue;
      if (this.quietTimers.has(seat.seatId)) continue;
      if (this.inFlightCountForSeat(seat.seatId) >= seat.maxConcurrent) continue;
      const hasPending = this.stateValue.wakeItems.some(
        (item) => item.seatId === seat.seatId
      );
      if (!hasPending) continue;
      const batch = await this.gatesPrimitive.drainWakeBatch(seat.seatId);
      if (batch.length === 0) continue;
      if (!this.running) {
        for (const item of batch) {
          await this.gatesPrimitive.enqueueWake({
            seatId: item.seatId,
            reason: item.reason,
            ...(item.sourceId !== undefined ? { sourceId: item.sourceId } : {}),
            priority: item.priority ?? 3
          });
        }
        return;
      }
      this.startSeatTurn(seat, batch);
    }
  }

  private startSeatTurn(
    seat: SeatDefinition,
    wakeBatch: readonly WakeItem[],
    options?: {
      readonly prompt?: string;
      readonly cwd?: string;
      readonly parentPermissions?: PermissionPolicy;
    }
  ): Promise<ActorTurnResult | null> {
    const turnId = `turn-${randomUUID()}`;
    const sessionKey = `seat:${this.runId}:${seat.seatId}`;
    const abortController = new AbortController();
    const entry: InFlightTurn = {
      turnId,
      seatId: seat.seatId,
      sessionKey,
      abortController,
      promise: Promise.resolve(null)
    };
    const promise = Promise.resolve()
      .then(() => this.executeWakeTurn(entry, seat, wakeBatch, options))
      .catch(() => null)
      .finally(() => {
        this.inFlightTurns.delete(turnId);
        if (this.running) this.scheduleReactive();
        this.checkIdle();
      });
    entry.promise = promise;
    this.inFlightTurns.set(turnId, entry);
    return promise;
  }

  private async executeWakeTurn(
    entry: InFlightTurn,
    seatSnapshot: SeatDefinition,
    wakeBatch: readonly WakeItem[],
    options?: {
      readonly prompt?: string;
      readonly cwd?: string;
      readonly parentPermissions?: PermissionPolicy;
    }
  ): Promise<ActorTurnResult | null> {
    const seat = this.stateValue.seats[seatSnapshot.seatId] ?? seatSnapshot;
    const activeDispatch = this.findActiveDispatchForSeat(seat.seatId);
    const workspaceLease: WorkspaceLease | undefined = activeDispatch?.worktreeLeaseId
      ? this.stateValue.workspaceLeases[activeDispatch.worktreeLeaseId]
      : undefined;
    const activeWorkspaceLease =
      workspaceLease?.status === 'active' ? workspaceLease : undefined;

    const resolvedGates: DecisionGate[] = [];
    const seenGateIds = new Set<string>();
    for (const item of wakeBatch) {
      const reasons = item.reasons ?? [item.reason];
      if (!reasons.includes('gate_resolved')) continue;
      const sourceIds =
        item.sourceIds ?? (item.sourceId !== undefined ? [item.sourceId] : []);
      for (const sourceId of sourceIds) {
        if (seenGateIds.has(sourceId)) continue;
        const gate = this.stateValue.gates[sourceId];
        if (gate && gate.status === 'resolved') {
          seenGateIds.add(sourceId);
          resolvedGates.push(gate);
        }
      }
    }

    let activeTask: TaskRecord | undefined;
    if (activeDispatch) {
      activeTask = this.stateValue.tasks[activeDispatch.taskId];
    }
    if (!activeTask) {
      for (const item of wakeBatch) {
        const sourceIds =
          item.sourceIds ?? (item.sourceId !== undefined ? [item.sourceId] : []);
        for (const sourceId of sourceIds) {
          const candidate = this.stateValue.tasks[sourceId];
          if (candidate) {
            activeTask = candidate;
            break;
          }
        }
        if (activeTask) break;
      }
    }
    if (!activeTask) {
      for (const gate of resolvedGates) {
        if (gate.taskId && this.stateValue.tasks[gate.taskId]) {
          activeTask = this.stateValue.tasks[gate.taskId];
          break;
        }
      }
    }
    if (!activeTask) {
      const candidates = Object.values(this.stateValue.tasks)
        .filter(
          (task) =>
            task.assigneeSeatId === seat.seatId &&
            (task.status === 'ready' ||
              task.status === 'in_progress' ||
              task.status === 'in_review' ||
              task.status === 'blocked')
        )
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      activeTask = candidates[0];
    }

    const latestDispatch = activeTask?.latestDispatchId
      ? this.stateValue.dispatches[activeTask.latestDispatchId]
      : undefined;
    const taskLease = latestDispatch?.worktreeLeaseId
      ? this.stateValue.workspaceLeases[latestDispatch.worktreeLeaseId]
      : undefined;
    const reviewerInspection =
      activeTask?.status === 'in_review' &&
      latestDispatch !== undefined &&
      seat.seatId !== latestDispatch.seatId;
    let cwdSource =
      activeWorkspaceLease?.cwd ?? options?.cwd ?? this.stateValue.defaultCwd ?? process.cwd();
    if (!activeWorkspaceLease && taskLease && fs.existsSync(taskLease.cwd)) {
      cwdSource = taskLease.cwd;
    }
    const cwd = path.resolve(cwdSource);

    const unreadChannelPosts: ChannelMessage[] = [];
    const ownPostCursorUpdates: Record<string, number> = {};
    const seatCursors = this.stateValue.channelCursors?.[seat.seatId] ?? {};
    for (const channel of Object.values(this.stateValue.channels)) {
      const isParticipant = channel.participantSeatIds.includes(seat.seatId);
      const isModerator =
        channel.speakerPolicy.kind === 'moderator' &&
        channel.speakerPolicy.moderatorSeatId === seat.seatId;
      if (!isParticipant && !isModerator) continue;
      const afterSequence = seatCursors[channel.channelId] ?? 0;
      const posts = await this.busPrimitive.readChannel(channel.channelId, {
        afterSequence
      });
      for (const post of posts) {
        if (post.fromSeatId === seat.seatId) {
          ownPostCursorUpdates[channel.channelId] = Math.max(
            ownPostCursorUpdates[channel.channelId] ?? 0,
            post.sequence
          );
          continue;
        }
        unreadChannelPosts.push(post);
      }
    }

    const inboxMessages = await this.busPrimitive.listInbox(seat.seatId);
    const allDirectMailWake =
      wakeBatch.length > 0 &&
      wakeBatch.every((item) => {
        const reasons = item.reasons ?? [item.reason];
        return reasons.length > 0 && reasons.every((reason) => reason === 'direct_mail');
      });
    if (
      options?.prompt === undefined &&
      allDirectMailWake &&
      inboxMessages.length === 0 &&
      unreadChannelPosts.length === 0 &&
      resolvedGates.length === 0
    ) {
      return null;
    }
    const defaultPrompt = buildWakePrompt({
      runId: this.runId,
      objective: this.stateValue.objective,
      seat,
      wakeBatch,
      inboxMessages,
      unreadChannelPosts,
      ...(activeDispatch ? { activeDispatch } : {}),
      ...(latestDispatch ? { latestDispatch } : {}),
      ...(activeTask ? { activeTask } : {}),
      ...(resolvedGates.length > 0 ? { resolvedGates } : {}),
      cwd
    });
    let promptResult: WakePromptResult = defaultPrompt;
    if (this.formatSeatWakePrompt) {
      const context: SeatWakePromptContext = {
        runId: this.runId,
        objective: this.stateValue.objective,
        seat,
        wakeBatch,
        inboxMessages,
        unreadChannelPosts,
        ...(activeDispatch ? { activeDispatch } : {}),
        ...(latestDispatch ? { latestDispatch } : {}),
        ...(activeTask ? { activeTask } : {}),
        resolvedGates,
        cwd,
        defaultPrompt
      };
      const formatted = this.formatSeatWakePrompt(context);
      if (typeof formatted === 'string') {
        promptResult = { ...defaultPrompt, prompt: formatted };
      } else if (formatted !== null && formatted !== undefined) {
        promptResult = formatted;
      }
    }

    const server = await this.ensureMcpServer();
    const mcpConfig = server.getSeatMcpConfig(seat.seatId);

    let requestedPermissions: PermissionPolicy | undefined = seat.permissions;
    if (
      seat.permissions?.mode === 'full-access' &&
      activeWorkspaceLease &&
      seat.permissions.writablePaths === undefined
    ) {
      requestedPermissions = {
        ...seat.permissions,
        writablePaths: [activeWorkspaceLease.cwd]
      };
    }
    let effectivePermissions = narrowPermissions(
      options?.parentPermissions,
      requestedPermissions
    );
    if (activeWorkspaceLease?.access === 'read-only') {
      effectivePermissions = narrowPermissions(effectivePermissions, {
        mode: 'read-only'
      });
    }
    if (reviewerInspection) {
      effectivePermissions = narrowPermissions(effectivePermissions, {
        mode: 'read-only'
      });
    }

    const briefing = buildSeatSystemBriefing({
      runId: this.runId,
      objective: this.stateValue.objective,
      seat
    });
    const cutoffTimestamp = promptResult.wakeCutoffTimestamp;

    await this.emitEvent('seat_turn_started', {
      seatId: seat.seatId,
      sessionKey: entry.sessionKey,
      wakeReasons: wakeBatch.map((item) => item.reason),
      ...(activeDispatch ? { dispatchId: activeDispatch.dispatchId } : {}),
      ...(activeTask ? { taskId: activeTask.taskId } : {})
    });

    const request: ActorTurnRequest = {
      runId: this.runId,
      seatId: seat.seatId,
      sessionKey: entry.sessionKey,
      ...(seat.boundSessionId !== undefined ? { sessionId: seat.boundSessionId } : {}),
      cwd,
      runtimeId: seat.runtimeId,
      ...(seat.profileId !== undefined ? { profileId: seat.profileId } : {}),
      ...(seat.providerId !== undefined ? { providerId: seat.providerId } : {}),
      ...(seat.model !== undefined ? { model: seat.model } : {}),
      ...(seat.effort !== undefined ? { effort: seat.effort } : {}),
      ...(seat.env !== undefined ? { env: seat.env } : {}),
      ...(seat.wakeDeliveryMode !== undefined ? { deliveryMode: seat.wakeDeliveryMode } : {}),
      prompt: options?.prompt ?? promptResult.prompt,
      appendSystemPrompt: briefing,
      mcpServers: [mcpConfig],
      effectivePermissions,
      signal: entry.abortController.signal,
      onEvent: (event) => {
        if (event.kind === 'tool_call') {
          void this.emitEvent('seat_tool_call', {
            seatId: seat.seatId,
            callId: event.callId,
            toolName: event.toolName,
            status: event.status
          }).catch(() => {});
        } else if (event.kind === 'status') {
          void this.emitEvent('seat_status', {
            seatId: seat.seatId,
            status: event.status
          }).catch(() => {});
        } else if (event.kind === 'text_delta' && event.text) {
          void this.emitEvent('seat_text_delta', {
            seatId: seat.seatId,
            text: event.text
          }).catch(() => {});
        }
      }
    };

    let result: ActorTurnResult;
    try {
      result = await this.actorHost.runTurn(request);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      result = {
        assistantText: '',
        outcome: entry.abortController.signal.aborted ? 'aborted' : 'failed',
        errorMessage: message,
        sessionKey: entry.sessionKey
      };
    }
    const outcome = result.outcome ?? 'completed';

    if (outcome === 'completed' || outcome === 'queued') {
      if (promptResult.autoFiledMessageIds.length > 0) {
        await this.busPrimitive.settleInbox(seat.seatId, {
          beforeTimestamp: cutoffTimestamp,
          onlyMessageIds: promptResult.autoFiledMessageIds
        });
      }
      const cursorUpdates: Record<string, number> = {
        ...promptResult.channelCursorUpdates
      };
      for (const [channelId, sequence] of Object.entries(ownPostCursorUpdates)) {
        cursorUpdates[channelId] = Math.max(cursorUpdates[channelId] ?? 0, sequence);
      }
      if (Object.keys(cursorUpdates).length > 0) {
        const nextCursors: Record<string, Record<string, number>> = {};
        for (const [seatId, cursors] of Object.entries(this.stateValue.channelCursors ?? {})) {
          nextCursors[seatId] = { ...cursors };
        }
        const current = { ...(nextCursors[seat.seatId] ?? {}) };
        for (const [channelId, sequence] of Object.entries(cursorUpdates)) {
          current[channelId] = Math.max(current[channelId] ?? 0, sequence);
        }
        nextCursors[seat.seatId] = current;
        await this.replaceState({ channelCursors: nextCursors });
      }
      if (outcome === 'queued') {
        await this.emitEvent('seat_turn_queued', {
          seatId: seat.seatId,
          sessionKey: entry.sessionKey,
          ...(result.sessionId !== undefined ? { sessionId: result.sessionId } : {}),
          ...(result.queuedInputId !== undefined
            ? { queuedInputId: result.queuedInputId }
            : {}),
          ...(activeDispatch ? { dispatchId: activeDispatch.dispatchId } : {}),
          ...(activeTask ? { taskId: activeTask.taskId } : {})
        });
      } else {
        await this.emitEvent('seat_turn_completed', {
          seatId: seat.seatId,
          sessionKey: entry.sessionKey,
          outcome,
          assistantText: result.assistantText,
          ...(activeDispatch ? { dispatchId: activeDispatch.dispatchId } : {}),
          ...(activeTask ? { taskId: activeTask.taskId } : {})
        });
      }
    } else {
      await this.emitEvent('seat_turn_failed', {
        seatId: seat.seatId,
        sessionKey: entry.sessionKey,
        outcome,
        ...(result.errorMessage !== undefined
          ? { errorMessage: result.errorMessage }
          : {}),
        ...(activeDispatch ? { dispatchId: activeDispatch.dispatchId } : {}),
        ...(activeTask ? { taskId: activeTask.taskId } : {})
      });
    }
    return result;
  }

  private hasActiveQuietTimer(): boolean {
    for (const seatId of this.quietTimers.keys()) {
      const seat = this.stateValue.seats[seatId];
      if (!seat || !seat.onHold) return true;
    }
    return false;
  }

  private hasEligiblePendingWake(): boolean {
    if (!this.running) return false;
    for (const seat of Object.values(this.stateValue.seats)) {
      if (seat.onHold) continue;
      if (this.quietTimers.has(seat.seatId)) continue;
      if (this.inFlightCountForSeat(seat.seatId) >= seat.maxConcurrent) continue;
      if (this.stateValue.wakeItems.some((item) => item.seatId === seat.seatId)) {
        return true;
      }
    }
    return false;
  }

  private isIdleNow(): boolean {
    if (this.inFlightTurns.size > 0) return false;
    if (!this.running) return true;
    if (this.schedulerActive) return false;
    if (this.hasActiveQuietTimer()) return false;
    return !this.hasEligiblePendingWake();
  }

  private checkIdle(): void {
    if (!this.isIdleNow()) {
      if (this.hasEligiblePendingWake()) this.scheduleReactive();
      return;
    }
    for (const waiter of [...this.idleWaiters]) {
      this.idleWaiters.delete(waiter);
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve();
    }
  }

  private armQuietTimersForPendingWakes(): void {
    if (!this.running) return;
    const pendingSeatIds = new Set(this.stateValue.wakeItems.map((item) => item.seatId));
    for (const seatId of pendingSeatIds) {
      const seat = this.stateValue.seats[seatId];
      if (!seat || seat.onHold) continue;
      if (this.effectiveWakeQuietWindowMs(seat) > 0) {
        this.armQuietTimer(seatId);
      }
    }
  }

  async start(options?: { readonly defaultCwd?: string }): Promise<void> {
    if (this.disposed) throw new OrchestrationValidationError('Run is disposed');
    if (options?.defaultCwd !== undefined) {
      await this.replaceState({ defaultCwd: path.resolve(options.defaultCwd) });
    }
    if (this.running) return;
    this.running = true;
    this.syncAllHoldTimers();
    await this.ensureMcpServer();
    await this.scanUnreadInboxWakes(false);
    this.armQuietTimersForPendingWakes();
    this.scheduleReactive();
    this.checkIdle();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.clearAllHoldTimers();
    this.clearAllQuietTimers();
    if (this.schedulerPromise) {
      try {
        await this.schedulerPromise;
      } catch {
        // Ignore scheduler completion errors on stop.
      }
    }
    const turns = [...this.inFlightTurns.values()];
    for (const turn of turns) {
      turn.abortController.abort();
      try {
        await this.actorHost.interrupt(turn.sessionKey);
      } catch {
        // Best-effort interrupt; AbortSignal still cancels actor turns.
      }
    }
    if (turns.length > 0) {
      await Promise.allSettled(turns.map((turn) => turn.promise));
    }
    const server = this.mcpServer;
    this.mcpServer = null;
    this.mcpStarting = null;
    if (server) {
      try {
        await server.close();
      } catch {
        // Best-effort server shutdown.
      }
    }
    this.checkIdle();
  }

  isRunning(): boolean {
    return this.running;
  }

  getMcpServerUrl(): string | null {
    return this.mcpServer?.url ?? null;
  }

  getSeatMcpConfig(seatId: string): ActorMcpServerConfig | null {
    return this.mcpServer ? this.mcpServer.getSeatMcpConfig(seatId) : null;
  }

  async wakeSeat(
    seatId: string,
    options?: {
      readonly prompt?: string;
      readonly cwd?: string;
      readonly parentPermissions?: PermissionPolicy;
    }
  ): Promise<ActorTurnResult | null> {
    if (this.disposed) throw new OrchestrationValidationError('Run is disposed');
    this.clearQuietTimer(seatId);
    const seat = this.stateValue.seats[seatId];
    if (!seat) {
      this.checkIdle();
      return null;
    }
    if (seat.onHold) {
      this.checkIdle();
      return null;
    }
    if (this.inFlightCountForSeat(seatId) >= seat.maxConcurrent) {
      this.checkIdle();
      return null;
    }
    let batch: readonly WakeItem[] = [];
    this.explicitWakeDepth += 1;
    try {
      await this.ensureMcpServer();
      batch = await this.gatesPrimitive.drainWakeBatch(seatId);
      if (batch.length === 0) {
        await this.ensureUnreadInboxWake(seatId, { includeHeld: false });
        if (await this.ensureChannelWake(seatId)) {
          // wake item queued for unread channel posts
        }
        const readyTask = (await this.tasksPrimitive.listTasks()).find(
          (task) => task.status === 'ready' && task.assigneeSeatId === seatId
        );
        if (readyTask) {
          await this.enqueueWakeIfMissing(
            seatId,
            'task_assigned',
            readyTask.taskId,
            2
          );
        }
        batch = await this.gatesPrimitive.drainWakeBatch(seatId);
      }
    } finally {
      this.explicitWakeDepth -= 1;
    }
    if (batch.length === 0 && options?.prompt === undefined) {
      this.checkIdle();
      return null;
    }
    return this.startSeatTurn(seat, batch, options);
  }

  async flushSeatWake(
    seatId: string,
    options?: {
      readonly prompt?: string;
      readonly cwd?: string;
      readonly parentPermissions?: PermissionPolicy;
      readonly releaseHold?: boolean;
    }
  ): Promise<ActorTurnResult | null> {
    if (this.disposed) throw new OrchestrationValidationError('Run is disposed');
    this.clearQuietTimer(seatId);
    const seat = this.stateValue.seats[seatId];
    if (!seat) return null;
    if (options?.releaseHold === true && seat.onHold) {
      await this.applySeatHold(seatId, false, undefined, false);
    }
    const { releaseHold: _releaseHold, ...wakeOptions } = options ?? {};
    return this.wakeSeat(seatId, wakeOptions);
  }

  private async ensureChannelWake(seatId: string): Promise<boolean> {
    const seat = this.stateValue.seats[seatId];
    if (!seat) return false;
    const seatCursors = this.stateValue.channelCursors?.[seatId] ?? {};
    for (const channel of Object.values(this.stateValue.channels)) {
      const isParticipant = channel.participantSeatIds.includes(seatId);
      const isModerator =
        channel.speakerPolicy.kind === 'moderator' &&
        channel.speakerPolicy.moderatorSeatId === seatId;
      if (!isParticipant && !isModerator) continue;
      const posts = await this.busPrimitive.readChannel(channel.channelId, {
        afterSequence: seatCursors[channel.channelId] ?? 0
      });
      if (posts.length === 0) continue;
      const last = posts.at(-1)!;
      await this.enqueueWakeIfMissing(
        seatId,
        'channel_wake',
        last.messageId,
        3
      );
      return true;
    }
    return false;
  }

  async assignAndWakeTask(input: AssignAndWakeTaskInput): Promise<DispatchLease> {
    if (this.disposed) throw new OrchestrationValidationError('Run is disposed');
    const task = this.stateValue.tasks[input.taskId];
    if (!task) throw new OrchestrationNotFoundError(`Task not found: ${input.taskId}`);
    const seat = this.stateValue.seats[input.seatId];
    if (!seat) throw new OrchestrationNotFoundError(`Seat not found: ${input.seatId}`);
    if (task.assigneeSeatId !== input.seatId) {
      await this.tasksPrimitive.updateTask(input.taskId, { assigneeSeatId: input.seatId });
    }
    let worktreeLeaseId: string | undefined;
    let acquiredLeaseId: string | undefined;
    if (input.isolation !== undefined) {
      const baseDir = input.baseDir ?? this.stateValue.defaultCwd ?? process.cwd();
      const effective = narrowPermissions(input.parentPermissions, seat.permissions);
      const access = effective.mode === 'read-only' ? 'read-only' : 'full-access';
      const lease = await this.worktreesPrimitive.acquireWorkspace({
        baseDir,
        ownerId: input.seatId,
        isolation: input.isolation,
        access,
        ...(input.branchName !== undefined ? { branchName: input.branchName } : {}),
        ...(input.baseBranch !== undefined ? { baseBranch: input.baseBranch } : {}),
        ...(input.reuseExistingBranch !== undefined
          ? { reuseExistingBranch: input.reuseExistingBranch }
          : {}),
        ...(input.worktreeSlug !== undefined ? { worktreeSlug: input.worktreeSlug } : {})
      });
      worktreeLeaseId = lease.leaseId;
      acquiredLeaseId = lease.leaseId;
    }
    let dispatch: DispatchLease;
    try {
      dispatch = await this.tasksPrimitive.claimTask({
        taskId: input.taskId,
        seatId: input.seatId,
        ...(input.retryOf !== undefined ? { retryOf: input.retryOf } : {}),
        ...(worktreeLeaseId !== undefined ? { worktreeLeaseId } : {})
      });
    } catch (err) {
      if (acquiredLeaseId !== undefined) {
        try {
          await this.worktreesPrimitive.releaseWorkspace(acquiredLeaseId, {
            removeWorktree: true
          });
        } catch {
          // Best-effort cleanup after failed claim.
        }
      }
      throw err;
    }
    await this.enqueueWakeWithQuiet({
      seatId: input.seatId,
      reason: 'task_assigned',
      sourceId: dispatch.dispatchId,
      priority: 2
    });
    if (this.running) this.scheduleReactive();
    return dispatch;
  }

  waitForIdle(options?: WaitForIdleOptions): Promise<void> {
    if (this.isIdleNow()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const waiter: IdleWaiter = {
        resolve,
        reject,
        timer: null
      };
      if (options?.timeoutMs !== undefined) {
        waiter.timer = setTimeout(() => {
          this.idleWaiters.delete(waiter);
          reject(
            new OrchestrationError(
              `Timed out waiting for orchestration run ${this.runId} to become idle`,
              { code: 'idle_timeout' }
            )
          );
        }, options.timeoutMs);
      }
      this.idleWaiters.add(waiter);
      this.checkIdle();
    });
  }

  async recoverAfterRestart(): Promise<RecoverAfterRestartResult> {
    const fencedDispatchIds: string[] = [];
    for (const dispatch of Object.values(this.stateValue.dispatches)) {
      if (dispatch.status !== 'active') continue;
      try {
        await this.tasksPrimitive.fenceDispatch(dispatch.dispatchId, 'restart_recovery');
        fencedDispatchIds.push(dispatch.dispatchId);
      } catch {
        // Continue recovering remaining active dispatches.
      }
    }
    const releasedWorkspaceLeaseIds: string[] = [];
    for (const lease of Object.values(this.stateValue.workspaceLeases)) {
      if (lease.status !== 'active') continue;
      try {
        await this.worktreesPrimitive.releaseWorkspace(lease.leaseId);
        releasedWorkspaceLeaseIds.push(lease.leaseId);
      } catch {
        // Continue recovering remaining active workspace leases.
      }
    }
    const reenqueuedSeatIds = await this.scanUnreadInboxWakes(true);
    if (this.running) this.scheduleReactive();
    return {
      fencedDispatchIds,
      releasedWorkspaceLeaseIds,
      reenqueuedSeatIds
    };
  }

  events(
    observer: (event: OrchestrationEvent) => void,
    options?: { readonly afterSeq?: number }
  ): () => void {
    if (options?.afterSeq !== undefined) {
      for (const event of this.eventLog) {
        if (event.seq > options.afterSeq) observer(event);
      }
    }
    this.subscribers.add(observer);
    return () => {
      this.subscribers.delete(observer);
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.stop();
    this.subscribers.clear();
    await this.persistChain.catch(() => {});
  }
}

export function createOrchestrationHub(
  options: OrchestrationHubOptions
): OrchestrationHub {
  if (!options.dataDir || options.dataDir.includes('\0')) {
    throw new OrchestrationValidationError('Hub dataDir must be a non-empty path');
  }
  const dataDir = path.resolve(options.dataDir);
  const store = options.store ?? createFsOrchestrationStore({ dataDir });
  const actorHost: ActorPort = options.actorHost ?? createFakeActorHost();
  const worktreesRoot = options.worktreesRoot ?? path.join(dataDir, 'worktrees');
  const hubDefaultWakeQuietWindowMs = normalizeWakeQuietWindowMs(options.defaultWakeQuietWindowMs);
  const activeRuns = new Map<string, OrchestrationRunImpl>();
  let disposed = false;

  const assertAlive = (): void => {
    if (disposed) throw new OrchestrationValidationError('OrchestrationHub is disposed');
  };

  return {
    dataDir,
    actorHost,
    store,

    async createRun(input): Promise<OrchestrationRun> {
      assertAlive();
      const objective =
        typeof input.objective === 'string' ? input.objective.trim() : '';
      if (objective.length === 0) {
        throw new OrchestrationValidationError('Run objective must be a non-empty string');
      }
      const runId = input.runId ?? `run-${randomUUID()}`;
      if (runId.trim().length === 0) {
        throw new OrchestrationValidationError('runId must be a non-empty string');
      }
      const existing = await store.loadRunState(runId);
      if (existing) {
        throw new OrchestrationConflictError(`Run already exists: ${runId}`);
      }
      const now = new Date().toISOString();
      const initialState: OrchestrationRunState = {
        runId,
        objective,
        ...(input.defaultCwd !== undefined
          ? { defaultCwd: path.resolve(input.defaultCwd) }
          : {}),
        createdAt: now,
        updatedAt: now,
        seats: {},
        tasks: {},
        dispatches: {},
        blackboard: {},
        workspaceLeases: {},
        gates: {},
        channels: {},
        wakeItems: []
      };
      await store.saveRunState(runId, initialState);
      const run = new OrchestrationRunImpl({
        runId,
        initialState,
        initialEvents: [],
        store,
        worktreesRoot,
        actorHost,
        runWakeQuietWindowMs:
          normalizeWakeQuietWindowMs(input.defaultWakeQuietWindowMs) ??
          hubDefaultWakeQuietWindowMs ??
          0,
        ...(input.formatSeatWakePrompt !== undefined
          ? { formatSeatWakePrompt: input.formatSeatWakePrompt }
          : options.formatSeatWakePrompt !== undefined
            ? { formatSeatWakePrompt: options.formatSeatWakePrompt }
            : {})
      });
      activeRuns.set(runId, run);
      if (input.autoStart === true) {
        await run.start();
      }
      return run;
    },

    async openRun(runId: string, openOptions): Promise<OrchestrationRun> {
      assertAlive();
      const active = activeRuns.get(runId);
      if (active) {
        if (openOptions?.defaultCwd !== undefined) {
          await active.setDefaultCwd(openOptions.defaultCwd);
        }
        if (
          openOptions?.defaultWakeQuietWindowMs !== undefined ||
          openOptions?.formatSeatWakePrompt !== undefined
        ) {
          active.applyWakeOptions({
            ...(openOptions?.defaultWakeQuietWindowMs !== undefined
              ? { defaultWakeQuietWindowMs: openOptions.defaultWakeQuietWindowMs }
              : {}),
            ...(openOptions?.formatSeatWakePrompt !== undefined
              ? { formatSeatWakePrompt: openOptions.formatSeatWakePrompt }
              : {})
          });
        }
        if (openOptions?.recover === true) {
          await active.recoverAfterRestart();
        }
        if (openOptions?.autoStart === true) {
          await active.start();
        }
        return active;
      }
      const loaded = await store.loadRunState(runId);
      if (!loaded) throw new OrchestrationNotFoundError(`Run not found: ${runId}`);
      const events = await store.readEvents(runId);
      const normalized = normalizeState(loaded);
      const initialState: OrchestrationRunState =
        openOptions?.defaultCwd !== undefined
          ? { ...normalized, defaultCwd: path.resolve(openOptions.defaultCwd) }
          : normalized;
      if (openOptions?.defaultCwd !== undefined) {
        await store.saveRunState(runId, initialState);
      }
      const run = new OrchestrationRunImpl({
        runId,
        initialState,
        initialEvents: events,
        store,
        worktreesRoot,
        actorHost,
        runWakeQuietWindowMs:
          normalizeWakeQuietWindowMs(openOptions?.defaultWakeQuietWindowMs) ??
          hubDefaultWakeQuietWindowMs ??
          0,
        ...(openOptions?.formatSeatWakePrompt !== undefined
          ? { formatSeatWakePrompt: openOptions.formatSeatWakePrompt }
          : options.formatSeatWakePrompt !== undefined
            ? { formatSeatWakePrompt: options.formatSeatWakePrompt }
            : {})
      });
      activeRuns.set(runId, run);
      if (openOptions?.recover === true) {
        await run.recoverAfterRestart();
      }
      if (openOptions?.autoStart === true) {
        await run.start();
      }
      return run;
    },

    async listRuns(): Promise<readonly OrchestrationRunState[]> {
      assertAlive();
      return store.listRuns();
    },

    async deleteRun(runId: string): Promise<void> {
      assertAlive();
      const active = activeRuns.get(runId);
      if (active) {
        await active.dispose();
        activeRuns.delete(runId);
      }
      await store.deleteRun(runId);
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      const runs = [...activeRuns.values()];
      activeRuns.clear();
      for (const run of runs) {
        try {
          await run.dispose();
        } catch {
          // Continue disposing remaining runs.
        }
      }
      await actorHost.dispose();
    }
  };
}

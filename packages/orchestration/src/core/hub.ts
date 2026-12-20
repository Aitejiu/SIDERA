import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { createFakeActorHost } from '../adapters/fake-actor.js';
import { createFsOrchestrationStore } from '../adapters/fs-orchestration-store.js';
import {
  OrchestrationConflictError,
  OrchestrationNotFoundError,
  OrchestrationValidationError,
  type ActorPort,
  type ChannelDefinition,
  type ChannelMessage,
  type DecisionGate,
  type MailMessage,
  type OrchestrationEvent,
  type OrchestrationHub,
  type OrchestrationHubOptions,
  type OrchestrationRun,
  type OrchestrationRunState,
  type OrchestrationStorePort,
  type TaskStatus
} from '../contracts/index.js';
import {
  createGateAndWakeManager,
  createMessagingBus,
  createSeatManager,
  createTaskBoard,
  createWorkspaceManager
} from '../primitives/index.js';

function normalizeState(raw: OrchestrationRunState): OrchestrationRunState {
  return {
    runId: raw.runId,
    objective: raw.objective,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    seats: raw.seats ?? {},
    tasks: raw.tasks ?? {},
    dispatches: raw.dispatches ?? {},
    blackboard: raw.blackboard ?? {},
    workspaceLeases: raw.workspaceLeases ?? {},
    gates: raw.gates ?? {},
    channels: raw.channels ?? {},
    wakeItems: raw.wakeItems ?? []
  };
}

class OrchestrationRunImpl implements OrchestrationRun {
  readonly id: string;
  readonly runId: string;
  readonly seats: OrchestrationRun['seats'];
  readonly bus: OrchestrationRun['bus'];
  readonly tasks: OrchestrationRun['tasks'];
  readonly worktrees: OrchestrationRun['worktrees'];
  readonly gates: OrchestrationRun['gates'];

  private stateValue: OrchestrationRunState;
  private readonly store: OrchestrationStorePort;
  private readonly eventLog: OrchestrationEvent[];
  private eventSeq: number;
  private readonly subscribers = new Set<(event: OrchestrationEvent) => void>();
  private persistChain: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(params: {
    readonly runId: string;
    readonly initialState: OrchestrationRunState;
    readonly initialEvents: readonly OrchestrationEvent[];
    readonly store: OrchestrationStorePort;
    readonly worktreesRoot: string;
  }) {
    this.id = params.runId;
    this.runId = params.runId;
    this.store = params.store;
    this.stateValue = normalizeState(params.initialState);
    this.eventLog = [...params.initialEvents];
    this.eventSeq = this.eventLog.reduce((max, event) => Math.max(max, event.seq), 0);

    const emitEvent = (kind: string, payload?: Readonly<Record<string, unknown>>) =>
      this.emitEvent(kind, payload);

    this.seats = createSeatManager({
      getSeats: () => this.stateValue.seats,
      setSeats: async (seats) => {
        await this.replaceState({ seats });
      },
      emitEvent
    });

    this.tasks = createTaskBoard({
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

    this.worktrees = createWorkspaceManager({
      worktreesRoot: params.worktreesRoot,
      persistence: {
        load: () => this.stateValue.workspaceLeases,
        save: async (leases) => {
          await this.replaceState({ workspaceLeases: leases });
        }
      },
      emitEvent
    });

    this.bus = createMessagingBus({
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

    this.gates = createGateAndWakeManager({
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
      getActiveCount: (seatId) =>
        Object.values(this.stateValue.dispatches).filter(
          (dispatch) => dispatch.seatId === seatId && dispatch.status === 'active'
        ).length,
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
  }

  get state(): OrchestrationRunState {
    return this.stateValue;
  }

  async getState(): Promise<OrchestrationRunState> {
    return this.stateValue;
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
      await this.tasks.updateTask(gate.taskId, {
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
          await this.tasks.updateTask(gate.taskId, {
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
        await this.gates.enqueueWake({
          seatId: targetSeatId,
          reason: 'gate_resolved',
          sourceId: gate.gateId,
          priority: 1
        });
      }
    }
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
        worktreesRoot
      });
      activeRuns.set(runId, run);
      return run;
    },

    async openRun(runId: string): Promise<OrchestrationRun> {
      assertAlive();
      const active = activeRuns.get(runId);
      if (active) return active;
      const loaded = await store.loadRunState(runId);
      if (!loaded) throw new OrchestrationNotFoundError(`Run not found: ${runId}`);
      const events = await store.readEvents(runId);
      const run = new OrchestrationRunImpl({
        runId,
        initialState: loaded,
        initialEvents: events,
        store,
        worktreesRoot
      });
      activeRuns.set(runId, run);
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

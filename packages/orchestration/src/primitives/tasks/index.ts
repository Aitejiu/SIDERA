import { randomUUID } from 'node:crypto';
import {
  MAX_BLACKBOARD_VALUE_BYTES,
  MAX_DEPENDS_ON_COUNT,
  MAX_TITLE_CHARS,
  OrchestrationConflictError,
  OrchestrationLeaseFencedError,
  OrchestrationNotFoundError,
  OrchestrationValidationError,
  type BlackboardEntry,
  type ClaimTaskInput,
  type ConvergenceState,
  type CreateTaskInput,
  type DispatchLease,
  type OrchestrationStorePort,
  type PutBlackboardInput,
  type ReportDispatchInput,
  type TaskBoard,
  type TaskRecord,
  type TaskReviewInput,
  type TaskStatus,
  type UpdateTaskOptions,
  type UpdateTaskPatch
} from '../../contracts/index.js';

export interface TaskBoardSnapshot {
  readonly tasks: Readonly<Record<string, TaskRecord>>;
  readonly dispatches: Readonly<Record<string, DispatchLease>>;
  readonly blackboard: Readonly<Record<string, BlackboardEntry>>;
}

export interface TaskBoardPersistence {
  load(): TaskBoardSnapshot | Promise<TaskBoardSnapshot>;
  save(snapshot: TaskBoardSnapshot): void | Promise<void>;
}

export interface TaskBoardOptions {
  readonly initialState?: Partial<TaskBoardSnapshot>;
  readonly persistence?: TaskBoardPersistence;
  readonly store?: OrchestrationStorePort;
  readonly runId?: string;
  readonly emitEvent?: (
    kind: string,
    payload: Readonly<Record<string, unknown>>
  ) => void | Promise<void>;
}

interface MutableTaskSnapshot {
  tasks: Record<string, TaskRecord>;
  dispatches: Record<string, DispatchLease>;
  blackboard: Record<string, BlackboardEntry>;
}

const TASK_STATUSES = new Set<TaskStatus>([
  'pending',
  'ready',
  'in_progress',
  'in_review',
  'completed',
  'failed',
  'blocked',
  'cancelled'
]);

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OrchestrationValidationError(`${field} must be a non-empty string`);
  }
  return value;
}

function validateTitle(value: unknown): string {
  const title = requireNonEmpty(value, 'title');
  if (Array.from(title).length > MAX_TITLE_CHARS) {
    throw new OrchestrationValidationError(
      `title exceeds maximum length of ${MAX_TITLE_CHARS} characters`
    );
  }
  return title;
}

function measureBlackboardValueBytes(value: unknown): number {
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    serialized = String(value);
  }
  return Buffer.byteLength(serialized ?? '', 'utf8');
}

function cloneTask(task: TaskRecord): TaskRecord {
  return {
    ...task,
    deps: [...task.deps],
    ...(task.artifacts ? { artifacts: [...task.artifacts] } : {}),
    ...(task.metadata !== undefined ? { metadata: { ...task.metadata } } : {})
  };
}

function validateMetadataInput(
  metadata: unknown
): Readonly<Record<string, unknown>> | undefined {
  if (metadata === undefined || metadata === null) return undefined;
  if (typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new OrchestrationValidationError('metadata must be a plain object');
  }
  return { ...(metadata as Record<string, unknown>) };
}

function omitMetadata(task: TaskRecord): TaskRecord {
  const { metadata: _metadata, ...rest } = task;
  return rest;
}

function cloneDispatch(dispatch: DispatchLease): DispatchLease {
  return {
    ...dispatch,
    ...(dispatch.artifacts ? { artifacts: [...dispatch.artifacts] } : {})
  };
}

function cloneBlackboard(entry: BlackboardEntry): BlackboardEntry {
  return { ...entry };
}

function omitActiveDispatch(task: TaskRecord): TaskRecord {
  const { activeDispatchId: _activeDispatchId, ...rest } = task;
  return rest;
}

function omitBlockedByGate(task: TaskRecord): TaskRecord {
  const { blockedByGateId: _blockedByGateId, ...rest } = task;
  return rest;
}

function allDepsCompleted(task: TaskRecord, tasks: Record<string, TaskRecord>): boolean {
  return task.deps.every((dep) => tasks[dep]?.status === 'completed');
}

function assertAcyclic(
  tasks: Record<string, TaskRecord>,
  extra?: { readonly taskId: string; readonly deps: readonly string[] }
): void {
  const state = new Map<string, 0 | 1 | 2>();
  const depsFor = (taskId: string): readonly string[] => {
    if (extra && taskId === extra.taskId) return extra.deps;
    return tasks[taskId]?.deps ?? [];
  };
  const visit = (taskId: string): void => {
    const current = state.get(taskId) ?? 0;
    if (current === 1) {
      throw new OrchestrationValidationError(`Dependency cycle detected involving task: ${taskId}`);
    }
    if (current === 2) return;
    state.set(taskId, 1);
    for (const dep of depsFor(taskId)) {
      if (tasks[dep] || (extra && dep === extra.taskId)) {
        visit(dep);
      }
    }
    state.set(taskId, 2);
  };
  const ids = new Set<string>(Object.keys(tasks));
  if (extra) ids.add(extra.taskId);
  for (const taskId of ids) visit(taskId);
}

function validateDeps(
  taskId: string,
  deps: readonly string[],
  tasks: Record<string, TaskRecord>
): string[] {
  if (deps.length > MAX_DEPENDS_ON_COUNT) {
    throw new OrchestrationValidationError(
      `Task ${taskId} exceeds maximum dependency count of ${MAX_DEPENDS_ON_COUNT}`
    );
  }
  const unique = [...new Set(deps)];
  for (const dep of unique) {
    requireNonEmpty(dep, 'deps[]');
    if (dep === taskId) {
      throw new OrchestrationValidationError(`Task ${taskId} cannot depend on itself`);
    }
    if (!tasks[dep]) {
      throw new OrchestrationValidationError(`Task ${taskId} depends on missing task ${dep}`);
    }
  }
  assertAcyclic(tasks, { taskId, deps: unique });
  return unique;
}

function unlockDependents(
  tasks: Record<string, TaskRecord>,
  now: string
): TaskRecord[] {
  const unlocked: TaskRecord[] = [];
  for (const [taskId, task] of Object.entries(tasks)) {
    if (task.status !== 'pending') continue;
    if (!allDepsCompleted(task, tasks)) continue;
    const readyTask: TaskRecord = {
      ...task,
      status: 'ready',
      revision: task.revision + 1,
      updatedAt: now
    };
    tasks[taskId] = readyTask;
    unlocked.push(readyTask);
  }
  return unlocked;
}

function defaultStorePersistence(
  store: OrchestrationStorePort,
  runId: string
): TaskBoardPersistence {
  return {
    async load(): Promise<TaskBoardSnapshot> {
      const state = await store.loadRunState(runId);
      if (!state) throw new OrchestrationNotFoundError(`Run not found: ${runId}`);
      return {
        tasks: state.tasks,
        dispatches: state.dispatches,
        blackboard: state.blackboard
      };
    },
    async save(snapshot: TaskBoardSnapshot): Promise<void> {
      const state = await store.loadRunState(runId);
      if (!state) throw new OrchestrationNotFoundError(`Run not found: ${runId}`);
      await store.saveRunState(runId, {
        ...state,
        tasks: snapshot.tasks,
        dispatches: snapshot.dispatches,
        blackboard: snapshot.blackboard,
        updatedAt: new Date().toISOString()
      });
    }
  };
}

export function createTaskBoard(options: TaskBoardOptions = {}): TaskBoard {
  const persistence =
    options.persistence ??
    (options.store && options.runId
      ? defaultStorePersistence(options.store, options.runId)
      : null);

  let localSnapshot: MutableTaskSnapshot = {
    tasks: { ...(options.initialState?.tasks ?? {}) },
    dispatches: { ...(options.initialState?.dispatches ?? {}) },
    blackboard: { ...(options.initialState?.blackboard ?? {}) }
  };

  let lock: Promise<void> = Promise.resolve();
  const withLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const previous = lock;
    let release: () => void = () => {};
    lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const loadSnapshot = async (): Promise<MutableTaskSnapshot> => {
    if (persistence) {
      const loaded = await persistence.load();
      return {
        tasks: Object.fromEntries(
          Object.entries(loaded.tasks).map(([id, task]) => [id, cloneTask(task)])
        ),
        dispatches: Object.fromEntries(
          Object.entries(loaded.dispatches).map(([id, dispatch]) => [id, cloneDispatch(dispatch)])
        ),
        blackboard: Object.fromEntries(
          Object.entries(loaded.blackboard).map(([key, entry]) => [key, cloneBlackboard(entry)])
        )
      };
    }
    return {
      tasks: Object.fromEntries(
        Object.entries(localSnapshot.tasks).map(([id, task]) => [id, cloneTask(task)])
      ),
      dispatches: Object.fromEntries(
        Object.entries(localSnapshot.dispatches).map(([id, dispatch]) => [
          id,
          cloneDispatch(dispatch)
        ])
      ),
      blackboard: Object.fromEntries(
        Object.entries(localSnapshot.blackboard).map(([key, entry]) => [key, cloneBlackboard(entry)])
      )
    };
  };

  const saveSnapshot = async (snapshot: MutableTaskSnapshot): Promise<void> => {
    if (persistence) {
      await persistence.save(snapshot);
    } else {
      localSnapshot = snapshot;
    }
  };

  const emit = async (
    kind: string,
    payload: Readonly<Record<string, unknown>>
  ): Promise<void> => {
    if (options.emitEvent) {
      await options.emitEvent(kind, payload);
    }
  };

  return {
    async createTask(input: CreateTaskInput): Promise<TaskRecord> {
      return withLock(async () => {
        const title = validateTitle(input.title);
        const spec = requireNonEmpty(input.spec, 'spec');
        const taskId = input.taskId ?? `task-${randomUUID()}`;
        requireNonEmpty(taskId, 'taskId');
        const snapshot = await loadSnapshot();
        if (snapshot.tasks[taskId]) {
          throw new OrchestrationConflictError(`Task already exists: ${taskId}`);
        }
        const deps = validateDeps(taskId, input.deps ?? [], snapshot.tasks);
        const metadata = validateMetadataInput(input.metadata);
        const now = new Date().toISOString();
        const status: TaskStatus =
          deps.every((dep) => snapshot.tasks[dep]?.status === 'completed') ? 'ready' : 'pending';
        const task: TaskRecord = {
          taskId,
          title,
          spec,
          deps,
          ...(input.assigneeSeatId !== undefined
            ? { assigneeSeatId: input.assigneeSeatId }
            : {}),
          requiresReview: input.requiresReview ?? false,
          status,
          revision: 1,
          createdAt: now,
          updatedAt: now,
          ...(metadata !== undefined ? { metadata } : {})
        };
        snapshot.tasks[taskId] = task;
        await saveSnapshot(snapshot);
        await emit('task_created', { task });
        return cloneTask(task);
      });
    },

    async updateTask(
      taskId: string,
      patch: UpdateTaskPatch,
      updateOptions?: UpdateTaskOptions
    ): Promise<TaskRecord> {
      return withLock(async () => {
        const snapshot = await loadSnapshot();
        const existing = snapshot.tasks[taskId];
        if (!existing) throw new OrchestrationNotFoundError(`Task not found: ${taskId}`);
        if (
          updateOptions?.expectedRevision !== undefined &&
          existing.revision !== updateOptions.expectedRevision
        ) {
          throw new OrchestrationConflictError(
            `Task ${taskId} revision conflict: expected ${updateOptions.expectedRevision}, actual ${existing.revision}`
          );
        }
        if (patch.title !== undefined) validateTitle(patch.title);
        if (patch.spec !== undefined) requireNonEmpty(patch.spec, 'spec');
        if (patch.status !== undefined && !TASK_STATUSES.has(patch.status)) {
          throw new OrchestrationValidationError(`Unsupported task status: ${String(patch.status)}`);
        }
        const deps =
          patch.deps !== undefined
            ? validateDeps(taskId, patch.deps, snapshot.tasks)
            : existing.deps;
        let nextStatus: TaskStatus;
        if (patch.status !== undefined) {
          nextStatus = patch.status;
        } else if (
          patch.deps !== undefined &&
          (existing.status === 'pending' || existing.status === 'ready')
        ) {
          const nextTaskForDeps: TaskRecord = { ...existing, deps };
          nextStatus = allDepsCompleted(nextTaskForDeps, snapshot.tasks) ? 'ready' : 'pending';
        } else {
          nextStatus = existing.status;
        }
        const patchMetadata = validateMetadataInput(patch.metadata);
        const now = new Date().toISOString();
        let updated: TaskRecord = {
          ...existing,
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(patch.spec !== undefined ? { spec: patch.spec } : {}),
          deps,
          ...(patch.assigneeSeatId !== undefined
            ? patch.assigneeSeatId === null
              ? {}
              : { assigneeSeatId: patch.assigneeSeatId }
            : {}),
          ...(patch.requiresReview !== undefined ? { requiresReview: patch.requiresReview } : {}),
          status: nextStatus,
          revision: existing.revision + 1,
          updatedAt: now,
          ...(patch.blockedByGateId !== undefined
            ? patch.blockedByGateId === null
              ? {}
              : { blockedByGateId: patch.blockedByGateId }
            : {}),
          ...(patchMetadata !== undefined ? { metadata: patchMetadata } : {}),
          ...(nextStatus === 'completed' && existing.status !== 'completed'
            ? { completedAt: now }
            : {})
        };
        if (patch.assigneeSeatId === null) updated = omitAssignee(updated);
        if (patch.blockedByGateId === null) updated = omitBlockedByGate(updated);
        if (patch.metadata === null) updated = omitMetadata(updated);
        snapshot.tasks[taskId] = updated;
        const unlocked =
          nextStatus === 'completed' && existing.status !== 'completed'
            ? unlockDependents(snapshot.tasks, now)
            : [];
        await saveSnapshot(snapshot);
        await emit('task_updated', { task: updated });
        for (const task of unlocked) {
          await emit('task_ready', { task });
        }
        return cloneTask(updated);
      });
    },

    async getTask(taskId: string): Promise<TaskRecord | null> {
      return withLock(async () => {
        const snapshot = await loadSnapshot();
        const task = snapshot.tasks[taskId];
        return task ? cloneTask(task) : null;
      });
    },

    async listTasks(): Promise<readonly TaskRecord[]> {
      return withLock(async () => {
        const snapshot = await loadSnapshot();
        return Object.values(snapshot.tasks).map(cloneTask);
      });
    },

    async claimTask(input: ClaimTaskInput): Promise<DispatchLease> {
      return withLock(async () => {
        const taskId = requireNonEmpty(input.taskId, 'taskId');
        const seatId = requireNonEmpty(input.seatId, 'seatId');
        const snapshot = await loadSnapshot();
        const task = snapshot.tasks[taskId];
        if (!task) throw new OrchestrationNotFoundError(`Task not found: ${taskId}`);
        if (task.activeDispatchId !== undefined) {
          const activeDispatch = snapshot.dispatches[task.activeDispatchId];
          if (activeDispatch?.status === 'active') {
            throw new OrchestrationConflictError(
              `Task ${taskId} already has an active dispatch: ${activeDispatch.dispatchId}`
            );
          }
        }
        const priorDispatches = Object.values(snapshot.dispatches).filter(
          (dispatch) => dispatch.taskId === taskId
        );
        let attemptNumber = 1;
        let reopened = false;
        if (input.retryOf !== undefined) {
          const prior = snapshot.dispatches[input.retryOf];
          if (!prior) {
            throw new OrchestrationNotFoundError(`Retry dispatch not found: ${input.retryOf}`);
          }
          if (prior.taskId !== taskId) {
            throw new OrchestrationValidationError(
              `Dispatch ${input.retryOf} does not belong to task ${taskId}`
            );
          }
          if (task.latestDispatchId !== undefined && task.latestDispatchId !== prior.dispatchId) {
            throw new OrchestrationConflictError(
              `retryOf must reference the latest dispatch on task ${taskId}`
            );
          }
          if (prior.status !== 'failed' && prior.status !== 'circuit_broken') {
            throw new OrchestrationConflictError(
              `retryOf must reference a failed dispatch (actual: ${prior.status})`
            );
          }
          reopened =
            task.reopenedAt !== undefined &&
            Date.parse(task.reopenedAt) >= Date.parse(prior.updatedAt);
          if ((prior.status === 'circuit_broken' || prior.attemptNumber >= 3) && !reopened) {
            throw new OrchestrationConflictError(
              `circuit_broken: task ${taskId} requires reopenTask before retrying`,
              { code: 'circuit_broken' }
            );
          }
          if (task.status !== 'failed' && !(task.status === 'ready' && reopened)) {
            throw new OrchestrationConflictError(
              `Task ${taskId} cannot be retried from status ${task.status}`
            );
          }
          attemptNumber = prior.attemptNumber + 1;
          if (attemptNumber > 3 && !reopened) {
            throw new OrchestrationConflictError(
              `circuit_broken: task ${taskId} exceeded 3 attempts`,
              { code: 'circuit_broken' }
            );
          }
        } else if (task.status !== 'ready') {
          throw new OrchestrationConflictError(
            task.status === 'failed'
              ? `Task ${taskId} is failed; retryOf is required`
              : `Task ${taskId} is not ready (status=${task.status})`
          );
        }

        const leaseEpoch =
          priorDispatches.reduce((max, dispatch) => Math.max(max, dispatch.leaseEpoch), 0) + 1;
        const now = new Date().toISOString();
        const dispatch: DispatchLease = {
          dispatchId: `dispatch-${randomUUID()}`,
          taskId,
          seatId,
          leaseEpoch,
          attemptNumber,
          status: 'active',
          liveness: 'active',
          ...(input.retryOf !== undefined ? { retryOf: input.retryOf } : {}),
          ...(input.worktreeLeaseId !== undefined
            ? { worktreeLeaseId: input.worktreeLeaseId }
            : {}),
          createdAt: now,
          updatedAt: now
        };
        snapshot.dispatches[dispatch.dispatchId] = dispatch;
        snapshot.tasks[taskId] = {
          ...task,
          status: 'in_progress',
          latestDispatchId: dispatch.dispatchId,
          activeDispatchId: dispatch.dispatchId,
          revision: task.revision + 1,
          updatedAt: now
        };
        await saveSnapshot(snapshot);
        await emit('task_claimed', { task: snapshot.tasks[taskId], dispatch });
        return cloneDispatch(dispatch);
      });
    },

    async reportDispatch(input: ReportDispatchInput): Promise<DispatchLease> {
      return withLock(async () => {
        if (
          input.outcome !== 'in_review' &&
          input.outcome !== 'completed' &&
          input.outcome !== 'failed'
        ) {
          throw new OrchestrationValidationError(
            `Unsupported dispatch outcome: ${String(input.outcome)}`
          );
        }
        const snapshot = await loadSnapshot();
        const dispatch = snapshot.dispatches[input.dispatchId];
        if (!dispatch) {
          throw new OrchestrationNotFoundError(`Dispatch not found: ${input.dispatchId}`);
        }
        if (dispatch.status === 'fenced' || dispatch.leaseEpoch !== input.leaseEpoch) {
          throw new OrchestrationLeaseFencedError(
            `Dispatch ${input.dispatchId} leaseEpoch ${input.leaseEpoch} is fenced or stale (current ${dispatch.leaseEpoch})`
          );
        }
        if (dispatch.status !== 'active') {
          throw new OrchestrationConflictError(
            `Dispatch ${input.dispatchId} is already settled (${dispatch.status})`
          );
        }
        const task = snapshot.tasks[dispatch.taskId];
        if (!task) throw new OrchestrationNotFoundError(`Task not found: ${dispatch.taskId}`);
        if (task.activeDispatchId !== dispatch.dispatchId) {
          throw new OrchestrationLeaseFencedError(
            `Dispatch ${input.dispatchId} is not the active dispatch for task ${task.taskId}`
          );
        }
        const now = new Date().toISOString();
        const finalDispatchStatus =
          input.outcome === 'failed' && dispatch.attemptNumber >= 3
            ? 'circuit_broken'
            : input.outcome;
        const updatedDispatch: DispatchLease = {
          ...dispatch,
          status: finalDispatchStatus,
          liveness: 'settled',
          summary: input.summary,
          ...(input.artifacts !== undefined ? { artifacts: [...input.artifacts] } : {}),
          reportedAt: now,
          updatedAt: now
        };
        snapshot.dispatches[dispatch.dispatchId] = updatedDispatch;

        const clearedTask = omitActiveDispatch(task);
        let nextStatus: TaskStatus;
        if (input.outcome === 'completed') {
          nextStatus = task.requiresReview ? 'in_review' : 'completed';
        } else if (input.outcome === 'in_review') {
          nextStatus = 'in_review';
        } else {
          nextStatus = 'failed';
        }
        const updatedTask: TaskRecord = {
          ...clearedTask,
          status: nextStatus,
          summary: input.summary,
          ...(input.artifacts !== undefined ? { artifacts: [...input.artifacts] } : {}),
          ...(nextStatus === 'completed' ? { completedAt: now } : {}),
          revision: task.revision + 1,
          updatedAt: now
        };
        snapshot.tasks[task.taskId] = updatedTask;
        const unlocked =
          nextStatus === 'completed' ? unlockDependents(snapshot.tasks, now) : [];
        await saveSnapshot(snapshot);
        await emit('dispatch_reported', { dispatch: updatedDispatch, task: updatedTask });
        for (const readyTask of unlocked) {
          await emit('task_ready', { task: readyTask });
        }
        return cloneDispatch(updatedDispatch);
      });
    },

    async fenceDispatch(dispatchId: string, reason?: string): Promise<DispatchLease> {
      return withLock(async () => {
        const snapshot = await loadSnapshot();
        const dispatch = snapshot.dispatches[dispatchId];
        if (!dispatch) {
          throw new OrchestrationNotFoundError(`Dispatch not found: ${dispatchId}`);
        }
        if (dispatch.status === 'fenced') return cloneDispatch(dispatch);
        if (dispatch.status !== 'active') {
          throw new OrchestrationConflictError(
            `Cannot fence dispatch ${dispatchId} in status ${dispatch.status}`
          );
        }
        const now = new Date().toISOString();
        const fenced: DispatchLease = {
          ...dispatch,
          status: 'fenced',
          liveness: 'fenced_unverified',
          ...(reason !== undefined ? { fenceReason: reason } : {}),
          updatedAt: now
        };
        snapshot.dispatches[dispatchId] = fenced;
        const task = snapshot.tasks[dispatch.taskId];
        if (task) {
          const wasActive = task.activeDispatchId === dispatchId;
          const cleared = wasActive ? omitActiveDispatch(task) : task;
          const nextStatus = wasActive
            ? allDepsCompleted(task, snapshot.tasks)
              ? 'ready'
              : 'pending'
            : task.status;
          snapshot.tasks[task.taskId] = {
            ...cleared,
            status: nextStatus,
            revision: task.revision + 1,
            updatedAt: now
          };
        }
        await saveSnapshot(snapshot);
        await emit('dispatch_fenced', { dispatch: fenced, task: snapshot.tasks[dispatch.taskId] });
        return cloneDispatch(fenced);
      });
    },

    async getDispatch(dispatchId: string): Promise<DispatchLease | null> {
      return withLock(async () => {
        const snapshot = await loadSnapshot();
        const dispatch = snapshot.dispatches[dispatchId];
        return dispatch ? cloneDispatch(dispatch) : null;
      });
    },

    async listDispatches(taskId?: string): Promise<readonly DispatchLease[]> {
      return withLock(async () => {
        const snapshot = await loadSnapshot();
        return Object.values(snapshot.dispatches)
          .filter((dispatch) => taskId === undefined || dispatch.taskId === taskId)
          .map(cloneDispatch);
      });
    },

    async acceptTaskReview(
      taskId: string,
      input?: TaskReviewInput
    ): Promise<TaskRecord> {
      return withLock(async () => {
        const snapshot = await loadSnapshot();
        const task = snapshot.tasks[taskId];
        if (!task) throw new OrchestrationNotFoundError(`Task not found: ${taskId}`);
        if (task.status !== 'in_review') {
          throw new OrchestrationConflictError(
            `Task ${taskId} is not awaiting review (status=${task.status})`
          );
        }
        const now = new Date().toISOString();
        const updated: TaskRecord = {
          ...omitActiveDispatch(task),
          status: 'completed',
          ...(input?.reviewerSeatId !== undefined
            ? { reviewerSeatId: input.reviewerSeatId }
            : {}),
          ...(input?.summary !== undefined ? { reviewSummary: input.summary } : {}),
          completedAt: now,
          revision: task.revision + 1,
          updatedAt: now
        };
        snapshot.tasks[taskId] = updated;
        const unlocked = unlockDependents(snapshot.tasks, now);
        await saveSnapshot(snapshot);
        await emit('task_review_accepted', { task: updated });
        for (const readyTask of unlocked) {
          await emit('task_ready', { task: readyTask });
        }
        return cloneTask(updated);
      });
    },

    async rejectTaskReview(
      taskId: string,
      input?: TaskReviewInput
    ): Promise<TaskRecord> {
      return withLock(async () => {
        const snapshot = await loadSnapshot();
        const task = snapshot.tasks[taskId];
        if (!task) throw new OrchestrationNotFoundError(`Task not found: ${taskId}`);
        if (task.status !== 'in_review') {
          throw new OrchestrationConflictError(
            `Task ${taskId} is not awaiting review (status=${task.status})`
          );
        }
        const now = new Date().toISOString();
        const updated: TaskRecord = {
          ...omitActiveDispatch(task),
          status: 'ready',
          ...(input?.reviewerSeatId !== undefined
            ? { reviewerSeatId: input.reviewerSeatId }
            : {}),
          ...(input?.summary !== undefined ? { reviewSummary: input.summary } : {}),
          revision: task.revision + 1,
          updatedAt: now
        };
        snapshot.tasks[taskId] = updated;
        await saveSnapshot(snapshot);
        await emit('task_review_rejected', { task: updated });
        return cloneTask(updated);
      });
    },

    async reopenTask(taskId: string): Promise<TaskRecord> {
      return withLock(async () => {
        const snapshot = await loadSnapshot();
        const task = snapshot.tasks[taskId];
        if (!task) throw new OrchestrationNotFoundError(`Task not found: ${taskId}`);
        const now = new Date().toISOString();
        let fencedDispatch: DispatchLease | undefined;
        if (task.activeDispatchId !== undefined) {
          const activeDispatch = snapshot.dispatches[task.activeDispatchId];
          if (activeDispatch?.status === 'active') {
            fencedDispatch = {
              ...activeDispatch,
              status: 'fenced',
              liveness: 'fenced_unverified',
              fenceReason: 'task_reopened',
              updatedAt: now
            };
            snapshot.dispatches[activeDispatch.dispatchId] = fencedDispatch;
          }
        }
        const updated: TaskRecord = {
          ...omitBlockedByGate(omitActiveDispatch(task)),
          status: allDepsCompleted(task, snapshot.tasks) ? 'ready' : 'pending',
          reopenedAt: now,
          revision: task.revision + 1,
          updatedAt: now
        };
        snapshot.tasks[taskId] = updated;
        await saveSnapshot(snapshot);
        await emit('task_reopened', {
          task: updated,
          ...(fencedDispatch ? { fencedDispatch } : {})
        });
        return cloneTask(updated);
      });
    },

    async evaluateConvergence(): Promise<ConvergenceState> {
      return withLock(async () => {
        const snapshot = await loadSnapshot();
        const tasks = Object.values(snapshot.tasks);
        if (tasks.length === 0) return 'empty';
        if (tasks.every((task) => task.status === 'completed' || task.status === 'cancelled')) {
          return 'all_done';
        }
        if (
          tasks.some(
            (task) =>
              task.status === 'ready' ||
              task.status === 'in_progress' ||
              task.status === 'in_review'
          )
        ) {
          return 'active';
        }
        return 'blocked';
      });
    },

    async putBlackboard(input: PutBlackboardInput): Promise<BlackboardEntry> {
      return withLock(async () => {
        const key = requireNonEmpty(input.key, 'key');
        const authorSeatId = requireNonEmpty(input.authorSeatId, 'authorSeatId');
        if (measureBlackboardValueBytes(input.value) > MAX_BLACKBOARD_VALUE_BYTES) {
          throw new OrchestrationValidationError(
            `Blackboard value for "${key}" exceeds maximum size of ${MAX_BLACKBOARD_VALUE_BYTES} bytes`
          );
        }
        const snapshot = await loadSnapshot();
        const existing = snapshot.blackboard[key];
        const currentRevision = existing?.revision ?? 0;
        if (
          input.expectedRevision !== undefined &&
          input.expectedRevision !== currentRevision
        ) {
          throw new OrchestrationConflictError(
            `Blackboard revision conflict for "${key}": expected ${input.expectedRevision}, actual ${currentRevision}`
          );
        }
        const now = new Date().toISOString();
        const entry: BlackboardEntry = {
          key,
          value: input.value,
          authorSeatId,
          revision: currentRevision + 1,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now
        };
        snapshot.blackboard[key] = entry;
        await saveSnapshot(snapshot);
        await emit('blackboard_updated', { entry });
        return cloneBlackboard(entry);
      });
    },

    async getBlackboard(key: string): Promise<BlackboardEntry | null> {
      return withLock(async () => {
        const snapshot = await loadSnapshot();
        const entry = snapshot.blackboard[key];
        return entry ? cloneBlackboard(entry) : null;
      });
    },

    async listBlackboard(): Promise<readonly BlackboardEntry[]> {
      return withLock(async () => {
        const snapshot = await loadSnapshot();
        return Object.values(snapshot.blackboard).map(cloneBlackboard);
      });
    }
  };
}

function omitAssignee(task: TaskRecord): TaskRecord {
  const { assigneeSeatId: _assigneeSeatId, ...rest } = task;
  return rest;
}

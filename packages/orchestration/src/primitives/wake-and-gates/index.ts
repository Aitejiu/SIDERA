import { randomUUID } from 'node:crypto';
import {
  OrchestrationConflictError,
  OrchestrationNotFoundError,
  OrchestrationValidationError,
  type DecisionGate,
  type EnqueueWakeInput,
  type GateAndWakeManager,
  type GateKind,
  type OpenGateInput,
  type OrchestrationStorePort,
  type ResolveGateInput,
  type SeatDefinition,
  type WakeItem
} from '../../contracts/index.js';

export interface GateAndWakeSnapshot {
  readonly gates: Readonly<Record<string, DecisionGate>>;
  readonly wakeItems: readonly WakeItem[];
}

export interface GateAndWakePersistence {
  load(): GateAndWakeSnapshot | Promise<GateAndWakeSnapshot>;
  save(snapshot: GateAndWakeSnapshot): void | Promise<void>;
}

export interface GateAndWakeManagerOptions {
  readonly initialState?: Partial<GateAndWakeSnapshot>;
  readonly persistence?: GateAndWakePersistence;
  readonly store?: OrchestrationStorePort;
  readonly runId?: string;
  readonly getSeat?: (
    seatId: string
  ) => SeatDefinition | null | Promise<SeatDefinition | null>;
  readonly getActiveCount?: (seatId: string) => number | Promise<number>;
  readonly onGateOpened?: (gate: DecisionGate) => void | Promise<void>;
  readonly onGateResolved?: (gate: DecisionGate) => void | Promise<void>;
  readonly onGateCancelled?: (gate: DecisionGate) => void | Promise<void>;
  readonly emitEvent?: (
    kind: string,
    payload: Readonly<Record<string, unknown>>
  ) => void | Promise<void>;
}

interface MutableGateWakeSnapshot {
  gates: Record<string, DecisionGate>;
  wakeItems: WakeItem[];
}

const GATE_KINDS = new Set<GateKind>(['approval', 'clarification', 'review', 'escalation']);

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OrchestrationValidationError(`${field} must be a non-empty string`);
  }
  return value;
}

function cloneGate(gate: DecisionGate): DecisionGate {
  return {
    ...gate,
    ...(gate.options ? { options: [...gate.options] } : {}),
    ...(gate.metadata !== undefined ? { metadata: { ...gate.metadata } } : {})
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

function cloneWake(item: WakeItem): WakeItem {
  return {
    ...item,
    ...(item.reasons ? { reasons: [...item.reasons] } : {}),
    ...(item.sourceIds ? { sourceIds: [...item.sourceIds] } : {})
  };
}

function defaultStorePersistence(
  store: OrchestrationStorePort,
  runId: string
): GateAndWakePersistence {
  return {
    async load(): Promise<GateAndWakeSnapshot> {
      const state = await store.loadRunState(runId);
      if (!state) throw new OrchestrationNotFoundError(`Run not found: ${runId}`);
      return { gates: state.gates, wakeItems: state.wakeItems };
    },
    async save(snapshot: GateAndWakeSnapshot): Promise<void> {
      const state = await store.loadRunState(runId);
      if (!state) throw new OrchestrationNotFoundError(`Run not found: ${runId}`);
      await store.saveRunState(runId, {
        ...state,
        gates: snapshot.gates,
        wakeItems: snapshot.wakeItems,
        updatedAt: new Date().toISOString()
      });
    }
  };
}

export function createGateAndWakeManager(
  options: GateAndWakeManagerOptions = {}
): GateAndWakeManager {
  const persistence =
    options.persistence ??
    (options.store && options.runId
      ? defaultStorePersistence(options.store, options.runId)
      : null);

  let localSnapshot: MutableGateWakeSnapshot = {
    gates: { ...(options.initialState?.gates ?? {}) },
    wakeItems: [...(options.initialState?.wakeItems ?? [])]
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

  const loadSnapshot = async (): Promise<MutableGateWakeSnapshot> => {
    if (persistence) {
      const loaded = await persistence.load();
      return {
        gates: Object.fromEntries(
          Object.entries(loaded.gates).map(([id, gate]) => [id, cloneGate(gate)])
        ),
        wakeItems: loaded.wakeItems.map(cloneWake)
      };
    }
    return {
      gates: Object.fromEntries(
        Object.entries(localSnapshot.gates).map(([id, gate]) => [id, cloneGate(gate)])
      ),
      wakeItems: localSnapshot.wakeItems.map(cloneWake)
    };
  };

  const saveSnapshot = async (snapshot: MutableGateWakeSnapshot): Promise<void> => {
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
    async openGate(input: OpenGateInput): Promise<DecisionGate> {
      const gate = await withLock(async () => {
        if (!GATE_KINDS.has(input.kind)) {
          throw new OrchestrationValidationError(`Unsupported gate kind: ${String(input.kind)}`);
        }
        const question = requireNonEmpty(input.question, 'question');
        if (input.options !== undefined) {
          for (const option of input.options) requireNonEmpty(option, 'options[]');
        }
        const metadata = validateMetadataInput(input.metadata);
        const snapshot = await loadSnapshot();
        const now = new Date().toISOString();
        const gate: DecisionGate = {
          gateId: `gate-${randomUUID()}`,
          kind: input.kind,
          question,
          ...(input.options !== undefined ? { options: [...input.options] } : {}),
          ...(input.requestedBySeatId !== undefined
            ? { requestedBySeatId: input.requestedBySeatId }
            : {}),
          ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
          ...(metadata !== undefined ? { metadata } : {}),
          status: 'pending',
          createdAt: now
        };
        snapshot.gates[gate.gateId] = gate;
        await saveSnapshot(snapshot);
        await emit('gate_opened', { gate });
        return cloneGate(gate);
      });
      if (options.onGateOpened) await options.onGateOpened(gate);
      return gate;
    },

    async resolveGate(input: ResolveGateInput): Promise<DecisionGate> {
      const resolved = await withLock(async () => {
        const resolution = requireNonEmpty(input.resolution, 'resolution');
        const resolvedBy = requireNonEmpty(input.resolvedBy, 'resolvedBy');
        const snapshot = await loadSnapshot();
        const gate = snapshot.gates[input.gateId];
        if (!gate) throw new OrchestrationNotFoundError(`Gate not found: ${input.gateId}`);
        if (gate.status !== 'pending') {
          throw new OrchestrationConflictError(
            `Gate ${input.gateId} is already ${gate.status}`
          );
        }
        const resolved: DecisionGate = {
          ...gate,
          status: 'resolved',
          resolution,
          ...(input.chosenOption !== undefined ? { chosenOption: input.chosenOption } : {}),
          resolvedBy,
          resolvedAt: new Date().toISOString()
        };
        snapshot.gates[gate.gateId] = resolved;
        await saveSnapshot(snapshot);
        await emit('gate_resolved', { gate: resolved });
        return cloneGate(resolved);
      });
      if (options.onGateResolved) await options.onGateResolved(resolved);
      return resolved;
    },

    async cancelGate(gateId: string, reason?: string): Promise<DecisionGate> {
      const cancelled = await withLock(async () => {
        const snapshot = await loadSnapshot();
        const gate = snapshot.gates[gateId];
        if (!gate) throw new OrchestrationNotFoundError(`Gate not found: ${gateId}`);
        if (gate.status !== 'pending') {
          throw new OrchestrationConflictError(`Gate ${gateId} is already ${gate.status}`);
        }
        const cancelled: DecisionGate = {
          ...gate,
          status: 'cancelled',
          ...(reason !== undefined ? { reason } : {}),
          cancelledAt: new Date().toISOString()
        };
        snapshot.gates[gateId] = cancelled;
        await saveSnapshot(snapshot);
        await emit('gate_cancelled', { gate: cancelled });
        return cloneGate(cancelled);
      });
      if (options.onGateCancelled) await options.onGateCancelled(cancelled);
      return cancelled;
    },

    async getGate(gateId: string): Promise<DecisionGate | null> {
      return withLock(async () => {
        const snapshot = await loadSnapshot();
        const gate = snapshot.gates[gateId];
        return gate ? cloneGate(gate) : null;
      });
    },

    async listGates(): Promise<readonly DecisionGate[]> {
      return withLock(async () => {
        const snapshot = await loadSnapshot();
        return Object.values(snapshot.gates).map(cloneGate);
      });
    },

    async enqueueWake(input: EnqueueWakeInput): Promise<WakeItem> {
      return withLock(async () => {
        const seatId = requireNonEmpty(input.seatId, 'seatId');
        const reason = requireNonEmpty(input.reason, 'reason');
        const snapshot = await loadSnapshot();
        const item: WakeItem = {
          wakeId: `wake-${randomUUID()}`,
          seatId,
          reason,
          ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
          priority: input.priority ?? 3,
          createdAt: new Date().toISOString()
        };
        snapshot.wakeItems.push(item);
        await saveSnapshot(snapshot);
        await emit('wake_enqueued', { item });
        return cloneWake(item);
      });
    },

    async drainWakeBatch(seatId: string): Promise<readonly WakeItem[]> {
      return withLock(async () => {
        const seat = options.getSeat ? await options.getSeat(seatId) : null;
        if (seat?.onHold === true) return [];
        const activeCount = options.getActiveCount ? await options.getActiveCount(seatId) : 0;
        const maxConcurrent = seat?.maxConcurrent ?? 1;
        if (activeCount >= maxConcurrent) return [];
        const snapshot = await loadSnapshot();
        const matching = snapshot.wakeItems
          .filter((item) => item.seatId === seatId)
          .sort((a, b) => (a.priority ?? 3) - (b.priority ?? 3));
        if (matching.length === 0) return [];
        snapshot.wakeItems = snapshot.wakeItems.filter((item) => item.seatId !== seatId);
        const reasons = [...new Set(matching.map((item) => item.reason))];
        const sourceIds = [
          ...new Set(
            matching
              .map((item) => item.sourceId)
              .filter((sourceId): sourceId is string => sourceId !== undefined)
          )
        ];
        const priority = Math.min(...matching.map((item) => item.priority ?? 3));
        const coalesced: WakeItem =
          matching.length === 1
            ? {
                ...matching[0]!,
                priority,
                reasons: [matching[0]!.reason],
                sourceIds: matching[0]!.sourceId !== undefined ? [matching[0]!.sourceId] : [],
                count: 1
              }
            : {
                wakeId: `wake-${randomUUID()}`,
                seatId,
                reason: reasons.length === 1 ? reasons[0]! : reasons.join(','),
                ...(sourceIds.length > 0 ? { sourceId: sourceIds[0] } : {}),
                priority,
                reasons,
                sourceIds,
                count: matching.length,
                createdAt: matching[0]!.createdAt
              };
        await saveSnapshot(snapshot);
        await emit('wake_drained', { seatId, batch: [coalesced] });
        return [cloneWake(coalesced)];
      });
    },

    async listWakeItems(seatId?: string): Promise<readonly WakeItem[]> {
      return withLock(async () => {
        const snapshot = await loadSnapshot();
        return snapshot.wakeItems
          .filter((item) => seatId === undefined || item.seatId === seatId)
          .map(cloneWake);
      });
    }
  };
}

import path from 'node:path';
import {
  OrchestrationNotFoundError,
  OrchestrationValidationError,
  type PermissionMode,
  type PermissionPolicy,
  type RegisterSeatInput,
  type SeatDefinition,
  type SeatManager,
  type UpdateSeatPatch
} from '../../contracts/index.js';

export interface SeatManagerOptions {
  readonly initialState?: Readonly<Record<string, SeatDefinition>>;
  readonly getSeats?: () =>
    | Readonly<Record<string, SeatDefinition>>
    | Promise<Readonly<Record<string, SeatDefinition>>>;
  readonly setSeats?: (
    seats: Readonly<Record<string, SeatDefinition>>
  ) => void | Promise<void>;
  readonly emitEvent?: (
    kind: string,
    payload: Readonly<Record<string, unknown>>
  ) => void | Promise<void>;
}

const MODE_STRICTNESS: Readonly<Record<PermissionMode, number>> = {
  'full-access': 1,
  inherit: 2,
  'read-only': 3
};

function isPathWithin(parentPath: string, childPath: string): boolean {
  const parentResolved = path.resolve(parentPath);
  const childResolved = path.resolve(childPath);
  const relative = path.relative(parentResolved, childResolved);
  if (relative === '') return true;
  if (path.isAbsolute(relative)) return false;
  return relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

function pickMode(
  parent: PermissionPolicy | undefined,
  child: PermissionPolicy | undefined
): PermissionMode {
  const candidates: PermissionMode[] = [];
  if (parent?.mode !== undefined) candidates.push(parent.mode);
  if (child?.mode !== undefined) candidates.push(child.mode);
  if (candidates.length === 0) return 'inherit';
  let result: PermissionMode = candidates[0]!;
  for (const candidate of candidates.slice(1)) {
    if (MODE_STRICTNESS[candidate] > MODE_STRICTNESS[result]) {
      result = candidate;
    }
  }
  return result;
}

export function narrowPermissions(
  parentCeiling?: PermissionPolicy,
  childRequested?: PermissionPolicy
): PermissionPolicy {
  const mode = pickMode(parentCeiling, childRequested);
  const disallowedTools = [
    ...new Set([
      ...(parentCeiling?.disallowedTools ?? []),
      ...(childRequested?.disallowedTools ?? [])
    ])
  ];

  let writablePaths: string[];
  const parentHasPaths = parentCeiling?.writablePaths !== undefined;
  const childHasPaths = childRequested?.writablePaths !== undefined;
  if (parentHasPaths && childHasPaths) {
    const parentPaths = parentCeiling!.writablePaths!;
    writablePaths = (childRequested!.writablePaths ?? []).filter((childPath) =>
      parentPaths.some((parentPath) => isPathWithin(parentPath, childPath))
    );
  } else if (parentHasPaths) {
    writablePaths = [...(parentCeiling!.writablePaths ?? [])];
  } else if (childHasPaths) {
    writablePaths = [...(childRequested!.writablePaths ?? [])];
  } else {
    writablePaths = [];
  }

  if (mode === 'read-only') {
    writablePaths = [];
  }

  return {
    mode,
    disallowedTools,
    writablePaths
  };
}

function cloneSeat(seat: SeatDefinition): SeatDefinition {
  return {
    ...seat,
    ...(seat.permissions
      ? {
          permissions: {
            ...seat.permissions,
            ...(seat.permissions.disallowedTools
              ? { disallowedTools: [...seat.permissions.disallowedTools] }
              : {}),
            ...(seat.permissions.writablePaths
              ? { writablePaths: [...seat.permissions.writablePaths] }
              : {})
          }
        }
      : {}),
    ...(seat.authority ? { authority: { ...seat.authority } } : {}),
    ...(seat.metadata !== undefined ? { metadata: { ...seat.metadata } } : {})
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

function validateMaxConcurrent(value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new OrchestrationValidationError('maxConcurrent must be an integer >= 1');
  }
  return value;
}

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OrchestrationValidationError(`${field} must be a non-empty string`);
  }
  return value;
}

export function createSeatManager(options: SeatManagerOptions = {}): SeatManager {
  let localSeats: Record<string, SeatDefinition> = {
    ...(options.initialState ?? {})
  };

  const loadSeats = async (): Promise<Record<string, SeatDefinition>> => {
    if (options.getSeats) {
      return { ...(await options.getSeats()) };
    }
    return { ...localSeats };
  };

  const saveSeats = async (seats: Record<string, SeatDefinition>): Promise<void> => {
    if (options.setSeats) {
      await options.setSeats(seats);
    } else {
      localSeats = seats;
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

  const updateSeatImpl = async (
    seatId: string,
    patch: UpdateSeatPatch
  ): Promise<SeatDefinition> => {
    const id = requireNonEmpty(seatId, 'seatId');
    const seats = await loadSeats();
    const existing = seats[id];
    if (!existing) {
      throw new OrchestrationNotFoundError(`Seat not found: ${id}`);
    }
    if (patch.name !== undefined) requireNonEmpty(patch.name, 'name');
    if (patch.runtimeId !== undefined) requireNonEmpty(patch.runtimeId, 'runtimeId');
    const patchMetadata = validateMetadataInput(patch.metadata);
    const maxConcurrent =
      patch.maxConcurrent !== undefined
        ? validateMaxConcurrent(patch.maxConcurrent)
        : existing.maxConcurrent;
    const seat: SeatDefinition = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.roleTitle !== undefined ? { roleTitle: patch.roleTitle } : {}),
      ...(patch.runtimeId !== undefined ? { runtimeId: patch.runtimeId } : {}),
      ...(patch.profileId !== undefined ? { profileId: patch.profileId } : {}),
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
      maxConcurrent,
      onHold: patch.onHold ?? existing.onHold,
      ...(patch.permissions !== undefined ? { permissions: patch.permissions } : {}),
      ...(patch.authority !== undefined ? { authority: patch.authority } : {}),
      ...(patchMetadata !== undefined ? { metadata: patchMetadata } : {}),
      updatedAt: new Date().toISOString()
    };
    seats[id] = seat;
    await saveSeats(seats);
    await emit('seat_updated', { seatId: id, seat });
    return cloneSeat(seat);
  };

  return {
    async registerSeat(input: RegisterSeatInput): Promise<SeatDefinition> {
      const seatId = requireNonEmpty(input.seatId, 'seatId');
      const name = requireNonEmpty(input.name, 'name');
      const runtimeId = requireNonEmpty(input.runtimeId, 'runtimeId');
      const maxConcurrent = validateMaxConcurrent(input.maxConcurrent ?? 1);
      const onHold = input.onHold ?? false;
      const inputMetadata = validateMetadataInput(input.metadata);
      const seats = await loadSeats();
      const existing = seats[seatId];
      const now = new Date().toISOString();
      const seat: SeatDefinition = {
        seatId,
        name,
        ...(input.roleTitle !== undefined
          ? { roleTitle: input.roleTitle }
          : existing?.roleTitle !== undefined
            ? { roleTitle: existing.roleTitle }
            : {}),
        runtimeId,
        ...(input.profileId !== undefined
          ? { profileId: input.profileId }
          : existing?.profileId !== undefined
            ? { profileId: existing.profileId }
            : {}),
        ...(input.model !== undefined
          ? { model: input.model }
          : existing?.model !== undefined
            ? { model: existing.model }
            : {}),
        ...(input.effort !== undefined
          ? { effort: input.effort }
          : existing?.effort !== undefined
            ? { effort: existing.effort }
            : {}),
        maxConcurrent,
        onHold,
        ...(input.permissions !== undefined
          ? { permissions: input.permissions }
          : existing?.permissions !== undefined
            ? { permissions: existing.permissions }
            : {}),
        ...(input.authority !== undefined
          ? { authority: input.authority }
          : existing?.authority !== undefined
            ? { authority: existing.authority }
            : {}),
        ...(inputMetadata !== undefined
          ? { metadata: inputMetadata }
          : existing?.metadata !== undefined
            ? { metadata: { ...existing.metadata } }
            : {}),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now
      };
      seats[seatId] = seat;
      await saveSeats(seats);
      await emit(existing ? 'seat_updated' : 'seat_registered', { seatId, seat });
      return cloneSeat(seat);
    },

    updateSeat(seatId: string, patch: UpdateSeatPatch): Promise<SeatDefinition> {
      return updateSeatImpl(seatId, patch);
    },

    async getSeat(seatId: string): Promise<SeatDefinition | null> {
      const seats = await loadSeats();
      const seat = seats[seatId];
      return seat ? cloneSeat(seat) : null;
    },

    async listSeats(): Promise<readonly SeatDefinition[]> {
      const seats = await loadSeats();
      return Object.values(seats).map(cloneSeat);
    },

    async setHold(seatId: string, onHold: boolean): Promise<SeatDefinition> {
      return updateSeatImpl(seatId, { onHold });
    }
  };
}

import path from 'node:path';
import {
  OrchestrationNotFoundError,
  OrchestrationValidationError,
  type PermissionMode,
  type PermissionPolicy,
  type RegisterSeatInput,
  type SeatDefinition,
  type SeatManager,
  type SetSeatHoldOptions,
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
    ...(seat.env !== undefined ? { env: { ...seat.env } } : {}),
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

function validateWakeDeliveryMode(value: unknown): 'send' | 'enqueue_if_busy' | undefined {
  if (value === undefined) return undefined;
  if (value !== 'send' && value !== 'enqueue_if_busy') {
    throw new OrchestrationValidationError(
      `wakeDeliveryMode must be "send" or "enqueue_if_busy" (received ${String(value)})`
    );
  }
  return value;
}

function validateWakeQuietWindowMs(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new OrchestrationValidationError('wakeQuietWindowMs must be a finite number >= 0');
  }
  return value;
}

function validateEnv(value: unknown): Readonly<Record<string, string | null>> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new OrchestrationValidationError('env must be a plain object');
  }
  const normalized: Record<string, string | null> = {};
  for (const [rawKey, rawValue] of Object.entries(value as Record<string, unknown>)) {
    const key = rawKey.trim();
    if (key.length === 0 || key.includes('=') || key.includes('\0')) {
      throw new OrchestrationValidationError(`Invalid env key: "${rawKey}"`);
    }
    if (rawValue !== null && (typeof rawValue !== 'string' || rawValue.includes('\0'))) {
      throw new OrchestrationValidationError(`Invalid env value for "${key}"`);
    }
    normalized[key] = rawValue;
  }
  return normalized;
}

function validateHoldExpiresAt(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new OrchestrationValidationError('holdExpiresAt must be a valid ISO timestamp');
  }
  return value;
}

function validateTtlMs(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new OrchestrationValidationError('ttlMs must be a finite number >= 0');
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
    const nextWakeDeliveryMode =
      patch.wakeDeliveryMode !== undefined
        ? validateWakeDeliveryMode(patch.wakeDeliveryMode)
        : existing.wakeDeliveryMode;
    const nextWakeQuietWindowMs =
      patch.wakeQuietWindowMs === null
        ? undefined
        : patch.wakeQuietWindowMs !== undefined
          ? validateWakeQuietWindowMs(patch.wakeQuietWindowMs)
          : existing.wakeQuietWindowMs;
    const nextEnv =
      patch.env === null
        ? undefined
        : patch.env !== undefined
          ? validateEnv(patch.env)
          : existing.env !== undefined
            ? { ...existing.env }
            : undefined;
    const nullableString = (
      value: string | null | undefined,
      fallback: string | undefined
    ): string | undefined => (value === null ? undefined : value !== undefined ? value : fallback);
    const nextProviderId = nullableString(patch.providerId, existing.providerId);
    const nextBoundSessionId = nullableString(patch.boundSessionId, existing.boundSessionId);
    const nextModel = nullableString(patch.model, existing.model);
    const nextEffort = nullableString(patch.effort, existing.effort);
    const nextOnHold = patch.onHold ?? existing.onHold;
    const nextHoldReason = nextOnHold
      ? nullableString(patch.holdReason, existing.holdReason)
      : undefined;
    const nextHoldExpiresAt = nextOnHold
      ? patch.holdExpiresAt === null
        ? undefined
        : patch.holdExpiresAt !== undefined
          ? validateHoldExpiresAt(patch.holdExpiresAt)
          : existing.holdExpiresAt
      : undefined;
    const seatRecord: Record<string, unknown> = { ...existing };
    const setOptional = (key: string, value: unknown): void => {
      if (value === undefined) {
        delete seatRecord[key];
      } else {
        seatRecord[key] = value;
      }
    };
    if (patch.name !== undefined) seatRecord.name = patch.name;
    if (patch.roleTitle !== undefined) setOptional('roleTitle', patch.roleTitle);
    if (patch.runtimeId !== undefined) seatRecord.runtimeId = patch.runtimeId;
    if (patch.profileId !== undefined) setOptional('profileId', patch.profileId);
    setOptional('providerId', nextProviderId);
    setOptional('boundSessionId', nextBoundSessionId);
    setOptional('model', nextModel);
    setOptional('effort', nextEffort);
    setOptional('wakeDeliveryMode', nextWakeDeliveryMode);
    setOptional('wakeQuietWindowMs', nextWakeQuietWindowMs);
    setOptional('env', nextEnv);
    seatRecord.maxConcurrent = maxConcurrent;
    seatRecord.onHold = nextOnHold;
    setOptional('holdReason', nextHoldReason);
    setOptional('holdExpiresAt', nextHoldExpiresAt);
    if (patch.permissions !== undefined) seatRecord.permissions = patch.permissions;
    if (patch.authority !== undefined) seatRecord.authority = patch.authority;
    if (patchMetadata !== undefined) seatRecord.metadata = patchMetadata;
    seatRecord.updatedAt = new Date().toISOString();
    const seat = seatRecord as unknown as SeatDefinition;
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
      const inputWakeDeliveryMode = validateWakeDeliveryMode(input.wakeDeliveryMode);
      const inputWakeQuietWindowMs = validateWakeQuietWindowMs(input.wakeQuietWindowMs);
      const inputEnv = validateEnv(input.env);
      const inputHoldExpiresAt = validateHoldExpiresAt(input.holdExpiresAt);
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
        ...(input.providerId !== undefined
          ? { providerId: input.providerId }
          : existing?.providerId !== undefined
            ? { providerId: existing.providerId }
            : {}),
        ...(input.boundSessionId !== undefined
          ? { boundSessionId: input.boundSessionId }
          : existing?.boundSessionId !== undefined
            ? { boundSessionId: existing.boundSessionId }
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
        ...(inputWakeDeliveryMode !== undefined
          ? { wakeDeliveryMode: inputWakeDeliveryMode }
          : existing?.wakeDeliveryMode !== undefined
            ? { wakeDeliveryMode: existing.wakeDeliveryMode }
            : {}),
        ...(inputWakeQuietWindowMs !== undefined
          ? { wakeQuietWindowMs: inputWakeQuietWindowMs }
          : existing?.wakeQuietWindowMs !== undefined
            ? { wakeQuietWindowMs: existing.wakeQuietWindowMs }
            : {}),
        ...(inputEnv !== undefined
          ? { env: inputEnv }
          : existing?.env !== undefined
            ? { env: { ...existing.env } }
            : {}),
        maxConcurrent,
        onHold,
        ...(onHold
          ? {
              ...(input.holdReason !== undefined
                ? { holdReason: input.holdReason }
                : existing?.holdReason !== undefined
                  ? { holdReason: existing.holdReason }
                  : {}),
              ...(inputHoldExpiresAt !== undefined
                ? { holdExpiresAt: inputHoldExpiresAt }
                : existing?.holdExpiresAt !== undefined
                  ? { holdExpiresAt: existing.holdExpiresAt }
                  : {})
            }
          : {}),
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

    async setHold(
      seatId: string,
      onHold: boolean,
      holdOptions?: SetSeatHoldOptions
    ): Promise<SeatDefinition> {
      const ttlMs = validateTtlMs(holdOptions?.ttlMs);
      const patch: UpdateSeatPatch = onHold
        ? {
            onHold: true,
            holdReason: holdOptions?.reason !== undefined ? holdOptions.reason : null,
            holdExpiresAt:
              ttlMs !== undefined && ttlMs > 0
                ? new Date(Date.now() + ttlMs).toISOString()
                : null
          }
        : { onHold: false, holdReason: null, holdExpiresAt: null };
      return updateSeatImpl(seatId, patch);
    }
  };
}

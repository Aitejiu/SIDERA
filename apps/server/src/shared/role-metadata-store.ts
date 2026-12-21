import path from 'node:path';
import { readJsonFile, writeJsonAtomic0600 } from './atomic-json.js';

export interface EphemeralRoleMetadata {
  readonly demandId: string;
  readonly demandTitle: string;
  readonly spaceId: string;
  archived: boolean;
  readonly createdAt: string;
  archivedAt?: string;
}

export interface RoleMetadata {
  readonly profileId: string;
  studioAuthority: boolean;
  ephemeral?: EphemeralRoleMetadata;
  archived?: boolean;
  revision?: number;
  runtimeConfigId?: string;
  model?: { readonly providerId?: string; readonly modelId: string } | null;
  thinking?: { readonly variant?: string } | null;
  memoryConnectionIds?: readonly string[];
}

export interface RoleMetadataPatch {
  readonly studioAuthority?: boolean;
  readonly archived?: boolean;
  readonly revision?: number;
  readonly runtimeConfigId?: string;
  readonly model?: { readonly providerId?: string; readonly modelId: string } | null;
  readonly thinking?: { readonly variant?: string } | null;
  readonly memoryConnectionIds?: readonly string[];
}

export interface RoleMetadataStore {
  get(profileId: string): RoleMetadata;
  setStudioAuthority(profileId: string, studioAuthority: boolean): RoleMetadata;
  update(profileId: string, patch: RoleMetadataPatch): RoleMetadata;
  setEphemeral(
    profileId: string,
    ephemeral: {
      readonly demandId: string;
      readonly demandTitle: string;
      readonly spaceId: string;
      readonly archived?: boolean;
    }
  ): RoleMetadata;
  clearEphemeral(profileId: string): RoleMetadata;
  archiveEphemeralForDemand(demandId: string): readonly string[];
  unarchiveEphemeralForDemand(demandId: string): readonly string[];
  isEphemeralArchived(profileId: string): boolean;
  list(): readonly RoleMetadata[];
  filePath(): string;
}

function normalizeRoleMetadata(profileId: string, raw: unknown): RoleMetadata {
  const record =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const ephemeralRaw = record.ephemeral;
  let ephemeral: EphemeralRoleMetadata | undefined;
  if (
    typeof ephemeralRaw === 'object' &&
    ephemeralRaw !== null &&
    !Array.isArray(ephemeralRaw)
  ) {
    const item = ephemeralRaw as Record<string, unknown>;
    if (
      typeof item.demandId === 'string' &&
      typeof item.demandTitle === 'string' &&
      typeof item.spaceId === 'string'
    ) {
      ephemeral = {
        demandId: item.demandId,
        demandTitle: item.demandTitle,
        spaceId: item.spaceId,
        archived: item.archived === true,
        createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
        ...(typeof item.archivedAt === 'string' ? { archivedAt: item.archivedAt } : {})
      };
    }
  }
  const revision =
    typeof record.revision === 'number' &&
    Number.isInteger(record.revision) &&
    record.revision >= 1
      ? record.revision
      : 1;
  const modelRaw = record.model;
  let model: { readonly providerId?: string; readonly modelId: string } | null | undefined;
  if (modelRaw === null) {
    model = null;
  } else if (typeof modelRaw === 'object' && modelRaw !== null && !Array.isArray(modelRaw)) {
    const m = modelRaw as Record<string, unknown>;
    if (typeof m.modelId === 'string' && m.modelId.trim().length > 0) {
      model = {
        ...(typeof m.providerId === 'string' && m.providerId.trim().length > 0
          ? { providerId: m.providerId.trim() }
          : {}),
        modelId: m.modelId.trim()
      };
    }
  }
  const thinkingRaw = record.thinking;
  let thinking: { readonly variant?: string } | null | undefined;
  if (thinkingRaw === null) {
    thinking = null;
  } else if (
    typeof thinkingRaw === 'object' &&
    thinkingRaw !== null &&
    !Array.isArray(thinkingRaw)
  ) {
    const t = thinkingRaw as Record<string, unknown>;
    thinking = {
      ...(typeof t.variant === 'string' && t.variant.trim().length > 0
        ? { variant: t.variant.trim() }
        : {})
    };
  }
  const memoryConnectionIds = Array.isArray(record.memoryConnectionIds)
    ? record.memoryConnectionIds.filter((entry): entry is string => typeof entry === 'string')
    : [];
  return {
    profileId,
    studioAuthority:
      typeof record.studioAuthority === 'boolean'
        ? record.studioAuthority
        : profileId === 'manager',
    ...(ephemeral ? { ephemeral } : {}),
    archived: record.archived === true,
    revision,
    ...(typeof record.runtimeConfigId === 'string' && record.runtimeConfigId.trim().length > 0
      ? { runtimeConfigId: record.runtimeConfigId.trim() }
      : {}),
    ...(model !== undefined ? { model } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    memoryConnectionIds
  };
}

function cloneRoleMetadata(entry: RoleMetadata): RoleMetadata {
  return {
    ...entry,
    ...(entry.ephemeral ? { ephemeral: { ...entry.ephemeral } } : {}),
    ...(entry.model ? { model: { ...entry.model } } : {}),
    ...(entry.thinking ? { thinking: { ...entry.thinking } } : {}),
    ...(entry.memoryConnectionIds ? { memoryConnectionIds: [...entry.memoryConnectionIds] } : {})
  };
}

export function createRoleMetadataStore(dataDir: string): RoleMetadataStore {
  const rootDir = path.resolve(dataDir);
  const filePath = path.join(rootDir, 'l4', 'role-tags.json');
  const loaded = readJsonFile<{ readonly roles?: Record<string, unknown> } | null>(
    filePath,
    null
  );
  const roles: Record<string, RoleMetadata> = {};
  if (loaded?.roles && typeof loaded.roles === 'object') {
    for (const [profileId, raw] of Object.entries(loaded.roles)) {
      roles[profileId] = normalizeRoleMetadata(profileId, raw);
    }
  }
  if (!roles.manager) {
    roles.manager = normalizeRoleMetadata('manager', { studioAuthority: true });
  }

  const save = (): void => {
    writeJsonAtomic0600(filePath, { version: 1, roles });
  };
  save();

  return {
    get(profileId: string): RoleMetadata {
      return cloneRoleMetadata(
        roles[profileId] ?? normalizeRoleMetadata(profileId, { studioAuthority: profileId === 'manager' })
      );
    },

    setStudioAuthority(profileId: string, studioAuthority: boolean): RoleMetadata {
      const existing = roles[profileId] ?? normalizeRoleMetadata(profileId, {});
      const next: RoleMetadata = { ...existing, studioAuthority };
      roles[profileId] = next;
      save();
      return cloneRoleMetadata(next);
    },

    update(profileId: string, patch: RoleMetadataPatch): RoleMetadata {
      const existing = roles[profileId] ?? normalizeRoleMetadata(profileId, {});
      const next: RoleMetadata = {
        ...existing,
        ...(patch.studioAuthority !== undefined
          ? { studioAuthority: patch.studioAuthority }
          : {}),
        ...(patch.archived !== undefined ? { archived: patch.archived } : {}),
        ...(patch.revision !== undefined
          ? { revision: Math.max(1, Math.trunc(patch.revision)) }
          : {}),
        ...(patch.runtimeConfigId !== undefined
          ? { runtimeConfigId: patch.runtimeConfigId }
          : {}),
        ...(patch.model !== undefined
          ? {
              model:
                patch.model === null
                  ? null
                  : {
                      ...(patch.model.providerId ? { providerId: patch.model.providerId } : {}),
                      modelId: patch.model.modelId
                    }
            }
          : {}),
        ...(patch.thinking !== undefined
          ? {
              thinking:
                patch.thinking === null
                  ? null
                  : {
                      ...(patch.thinking.variant ? { variant: patch.thinking.variant } : {})
                    }
            }
          : {}),
        ...(patch.memoryConnectionIds !== undefined
          ? { memoryConnectionIds: [...patch.memoryConnectionIds] }
          : {})
      };
      roles[profileId] = next;
      save();
      return cloneRoleMetadata(next);
    },

    setEphemeral(
      profileId: string,
      ephemeral: {
        readonly demandId: string;
        readonly demandTitle: string;
        readonly spaceId: string;
        readonly archived?: boolean;
      }
    ): RoleMetadata {
      const existing = roles[profileId] ?? normalizeRoleMetadata(profileId, {});
      const next: RoleMetadata = {
        ...existing,
        studioAuthority: false,
        ephemeral: {
          demandId: ephemeral.demandId,
          demandTitle: ephemeral.demandTitle,
          spaceId: ephemeral.spaceId,
          archived: ephemeral.archived === true,
          createdAt: new Date().toISOString()
        }
      };
      roles[profileId] = next;
      save();
      return next;
    },

    clearEphemeral(profileId: string): RoleMetadata {
      const existing =
        roles[profileId] ?? normalizeRoleMetadata(profileId, { studioAuthority: profileId === 'manager' });
      const { ephemeral: _ephemeral, ...rest } = existing;
      const next: RoleMetadata = { ...rest };
      roles[profileId] = next;
      save();
      return cloneRoleMetadata(next);
    },

    archiveEphemeralForDemand(demandId: string): readonly string[] {
      const changed: string[] = [];
      const now = new Date().toISOString();
      for (const [profileId, entry] of Object.entries(roles)) {
        if (entry.ephemeral?.demandId !== demandId || entry.ephemeral.archived) continue;
        roles[profileId] = {
          ...entry,
          ephemeral: { ...entry.ephemeral, archived: true, archivedAt: now }
        };
        changed.push(profileId);
      }
      if (changed.length > 0) save();
      return changed;
    },

    unarchiveEphemeralForDemand(demandId: string): readonly string[] {
      const changed: string[] = [];
      for (const [profileId, entry] of Object.entries(roles)) {
        if (entry.ephemeral?.demandId !== demandId || !entry.ephemeral.archived) continue;
        const { archivedAt: _archivedAt, ...rest } = entry.ephemeral;
        roles[profileId] = {
          ...entry,
          ephemeral: { ...rest, archived: false }
        };
        changed.push(profileId);
      }
      if (changed.length > 0) save();
      return changed;
    },

    isEphemeralArchived(profileId: string): boolean {
      return roles[profileId]?.ephemeral?.archived === true;
    },

    list(): readonly RoleMetadata[] {
      return Object.values(roles).map(cloneRoleMetadata);
    },

    filePath(): string {
      return filePath;
    }
  };
}

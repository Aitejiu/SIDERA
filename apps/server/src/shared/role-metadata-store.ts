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
}

export interface RoleMetadataStore {
  get(profileId: string): RoleMetadata;
  setStudioAuthority(profileId: string, studioAuthority: boolean): RoleMetadata;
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
  return {
    profileId,
    studioAuthority:
      typeof record.studioAuthority === 'boolean'
        ? record.studioAuthority
        : profileId === 'manager',
    ...(ephemeral ? { ephemeral } : {})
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
    roles.manager = { profileId: 'manager', studioAuthority: true };
  }

  const save = (): void => {
    writeJsonAtomic0600(filePath, { version: 1, roles });
  };
  save();

  return {
    get(profileId: string): RoleMetadata {
      return (
        roles[profileId] ?? {
          profileId,
          studioAuthority: profileId === 'manager'
        }
      );
    },

    setStudioAuthority(profileId: string, studioAuthority: boolean): RoleMetadata {
      const existing = roles[profileId] ?? { profileId, studioAuthority: false };
      const next: RoleMetadata = { ...existing, studioAuthority };
      roles[profileId] = next;
      save();
      return next;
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
      const existing = roles[profileId] ?? { profileId, studioAuthority: false };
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
      const existing = roles[profileId] ?? {
        profileId,
        studioAuthority: profileId === 'manager'
      };
      const { ephemeral: _ephemeral, ...rest } = existing;
      const next: RoleMetadata = { ...rest };
      roles[profileId] = next;
      save();
      return { ...next };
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
      return Object.values(roles).map((entry) => ({
        ...entry,
        ...(entry.ephemeral ? { ephemeral: { ...entry.ephemeral } } : {})
      }));
    },

    filePath(): string {
      return filePath;
    }
  };
}

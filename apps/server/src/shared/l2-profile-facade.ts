import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { AgentProfile, AgentWorkspace } from '@sidera/agent';
import type {
  CreateRuntimeConfigInput,
  EphemeralRoleMetadata,
  RoleMetadata,
  RoleMetadataPatch,
  RoleMetadataStore,
  RuntimeConfig,
  RuntimeConfigStore,
  RuntimeModelRef,
  RuntimeThinkingRef,
  UpdateRuntimeConfigInput
} from './profile-meta-ports.js';

const SHADOW_PROFILE_PREFIX = '__chat_perm__';

export interface L2ProfileFacade {
  readonly roleMetadataStore: RoleMetadataStore;
  readonly runtimeConfigStore: RuntimeConfigStore;
  /** Merge any staged metadata for a not-yet-created profile into a single L2 upsert. */
  prepareProfileUpsert(profile: AgentProfile): AgentProfile;
  /** Clear staged metadata once the L2 profile upsert succeeds. */
  acknowledgeProfileUpsert(profileId: string): void;
}

interface PendingProfileFields {
  archived?: boolean;
  preferredRuntimeId?: string;
  preferredProviderId?: string;
  preferredModel?: string;
  preferredEffort?: string;
  metadata: Record<string, unknown>;
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((value, index) => deepEqual(value, right[index]));
  }
  if (typeof left === 'object' && typeof right === 'object') {
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    const leftKeys = Object.keys(leftRecord).filter((key) => leftRecord[key] !== undefined);
    const rightKeys = Object.keys(rightRecord).filter((key) => rightRecord[key] !== undefined);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every(
      (key) => Object.hasOwn(rightRecord, key) && deepEqual(leftRecord[key], rightRecord[key])
    );
  }
  return false;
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

function cloneRuntimeConfig(config: RuntimeConfig): RuntimeConfig {
  return {
    ...config,
    credentialIds: [...config.credentialIds],
    ...(config.model ? { model: { ...config.model } } : {}),
    ...(config.thinking ? { thinking: { ...config.thinking } } : {})
  };
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string');
}

function normalizeEphemeral(raw: unknown): EphemeralRoleMetadata | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const item = raw as Record<string, unknown>;
  if (
    typeof item.demandId !== 'string' ||
    typeof item.demandTitle !== 'string' ||
    typeof item.spaceId !== 'string'
  ) {
    return undefined;
  }
  return {
    demandId: item.demandId,
    demandTitle: item.demandTitle,
    spaceId: item.spaceId,
    archived: item.archived === true,
    createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
    ...(typeof item.archivedAt === 'string' ? { archivedAt: item.archivedAt } : {})
  };
}

function normalizeModelRef(raw: unknown): { readonly providerId?: string; readonly modelId: string } | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== 'object' || raw === undefined || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.modelId !== 'string' || record.modelId.trim().length === 0) return undefined;
  return {
    ...(typeof record.providerId === 'string' && record.providerId.trim().length > 0
      ? { providerId: record.providerId.trim() }
      : {}),
    modelId: record.modelId.trim()
  };
}

function normalizeThinkingRef(raw: unknown): { readonly variant?: string } | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== 'object' || raw === undefined || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  return {
    ...(typeof record.variant === 'string' && record.variant.trim().length > 0
      ? { variant: record.variant.trim() }
      : {})
  };
}

function setOptionalField(
  target: Record<string, unknown>,
  key: string,
  value: unknown
): void {
  if (value === undefined) {
    delete target[key];
  } else {
    target[key] = value;
  }
}

/**
 * Pure mapping from the legacy role-metadata patch shape onto the L2
 * AgentProfile fields (`archived`, `preferred*`, `metadata`).
 */
export function applyRoleMetadataPatchToProfile(
  profile: AgentProfile,
  patch: RoleMetadataPatch
): AgentProfile {
  const metadata: Record<string, unknown> = { ...(profile.metadata ?? {}) };
  let archived = profile.archived;
  let preferredRuntimeId: string | undefined = profile.preferredRuntimeId;
  let preferredProviderId: string | undefined = profile.preferredProviderId;
  let preferredModel: string | undefined = profile.preferredModel;
  let preferredEffort: string | undefined = profile.preferredEffort;

  if (patch.archived !== undefined) archived = patch.archived;
  if (patch.studioAuthority !== undefined) metadata.studioAuthority = patch.studioAuthority;
  if (patch.runtimeConfigId !== undefined) {
    const trimmed = patch.runtimeConfigId.trim();
    if (trimmed.length > 0) metadata.runtimeConfigId = trimmed;
    else delete metadata.runtimeConfigId;
  }
  if (patch.memoryConnectionIds !== undefined) {
    metadata.memoryConnectionIds = [...patch.memoryConnectionIds];
  }
  if (patch.authSource !== undefined) metadata.authSource = patch.authSource;
  if (patch.credentialIds !== undefined) {
    metadata.credentialIds = [...patch.credentialIds];
  }
  if (patch.runtimeConfigName !== undefined) {
    metadata.runtimeConfigName = patch.runtimeConfigName;
  }
  if (patch.runtimeConfigDescription !== undefined) {
    metadata.runtimeConfigDescription = patch.runtimeConfigDescription;
  }
  if (patch.runtimeConfigArchived !== undefined) {
    metadata.runtimeConfigArchived = patch.runtimeConfigArchived;
  }
  if (patch.model !== undefined) {
    if (patch.model === null) {
      metadata.roleModelNull = true;
      preferredModel = undefined;
      preferredProviderId = undefined;
    } else {
      delete metadata.roleModelNull;
      preferredModel = patch.model.modelId;
      preferredProviderId =
        typeof patch.model.providerId === 'string' && patch.model.providerId.trim().length > 0
          ? patch.model.providerId.trim()
          : undefined;
    }
  }
  if (patch.thinking !== undefined) {
    if (patch.thinking === null) {
      metadata.roleThinkingNull = true;
      preferredEffort = undefined;
    } else {
      delete metadata.roleThinkingNull;
      const variant =
        typeof patch.thinking.variant === 'string' ? patch.thinking.variant.trim() : '';
      preferredEffort = variant.length > 0 ? variant : undefined;
    }
  }
  const next: Record<string, unknown> = { ...profile, metadata };
  setOptionalField(next, 'archived', archived);
  setOptionalField(next, 'preferredRuntimeId', preferredRuntimeId);
  setOptionalField(
    next,
    'preferredProviderId',
    preferredModel !== undefined ? preferredProviderId : undefined
  );
  setOptionalField(next, 'preferredModel', preferredModel);
  setOptionalField(next, 'preferredEffort', preferredEffort);
  return next as unknown as AgentProfile;
}

function profileFieldsEqual(left: AgentProfile, right: AgentProfile): boolean {
  return (
    left.archived === right.archived &&
    left.preferredRuntimeId === right.preferredRuntimeId &&
    left.preferredProviderId === right.preferredProviderId &&
    left.preferredModel === right.preferredModel &&
    left.preferredEffort === right.preferredEffort &&
    deepEqual(left.metadata ?? {}, right.metadata ?? {})
  );
}

function pendingToProfile(profileId: string, fields: PendingProfileFields): AgentProfile {
  const next: Record<string, unknown> = {
    id: profileId,
    name: profileId,
    description: '',
    skillSlugs: [],
    mcpServerNames: [],
    metadata: { ...fields.metadata }
  };
  setOptionalField(next, 'archived', fields.archived);
  setOptionalField(next, 'preferredRuntimeId', fields.preferredRuntimeId);
  setOptionalField(next, 'preferredProviderId', fields.preferredProviderId);
  setOptionalField(next, 'preferredModel', fields.preferredModel);
  setOptionalField(next, 'preferredEffort', fields.preferredEffort);
  return next as unknown as AgentProfile;
}

function extractPendingFields(profile: AgentProfile): PendingProfileFields {
  return {
    ...(profile.archived !== undefined ? { archived: profile.archived } : {}),
    ...(profile.preferredRuntimeId !== undefined
      ? { preferredRuntimeId: profile.preferredRuntimeId }
      : {}),
    ...(profile.preferredProviderId !== undefined
      ? { preferredProviderId: profile.preferredProviderId }
      : {}),
    ...(profile.preferredModel !== undefined ? { preferredModel: profile.preferredModel } : {}),
    ...(profile.preferredEffort !== undefined ? { preferredEffort: profile.preferredEffort } : {}),
    metadata: { ...(profile.metadata ?? {}) }
  };
}

function mergePendingIntoProfile(profile: AgentProfile, pending: PendingProfileFields): AgentProfile {
  const metadata: Record<string, unknown> = { ...(profile.metadata ?? {}) };
  for (const [key, value] of Object.entries(pending.metadata)) {
    if (value === undefined) {
      delete metadata[key];
    } else {
      metadata[key] = value;
    }
  }
  const next: Record<string, unknown> = { ...profile, metadata };
  if (pending.archived !== undefined) next.archived = pending.archived;
  if (pending.preferredRuntimeId !== undefined) {
    next.preferredRuntimeId = pending.preferredRuntimeId;
  }
  if (pending.preferredProviderId !== undefined) {
    next.preferredProviderId = pending.preferredProviderId;
  }
  if (pending.preferredModel !== undefined) next.preferredModel = pending.preferredModel;
  if (pending.preferredEffort !== undefined) next.preferredEffort = pending.preferredEffort;
  return next as unknown as AgentProfile;
}

function buildRoleMetadata(profile: AgentProfile): RoleMetadata {
  const metadata = profile.metadata ?? {};
  const ephemeral = normalizeEphemeral(metadata.ephemeral);
  const model: RoleMetadata['model'] =
    metadata.roleModelNull === true
      ? null
      : profile.preferredModel
        ? {
            ...(profile.preferredProviderId
              ? { providerId: profile.preferredProviderId }
              : {}),
            modelId: profile.preferredModel
          }
        : undefined;
  const thinking: RoleMetadata['thinking'] =
    metadata.roleThinkingNull === true
      ? null
      : profile.preferredEffort
        ? { variant: profile.preferredEffort }
        : undefined;
  const runtimeConfigId =
    typeof metadata.runtimeConfigId === 'string' && metadata.runtimeConfigId.trim().length > 0
      ? metadata.runtimeConfigId.trim()
      : undefined;
  return {
    profileId: profile.id,
    studioAuthority:
      typeof metadata.studioAuthority === 'boolean'
        ? metadata.studioAuthority
        : profile.id === 'manager',
    ...(ephemeral ? { ephemeral } : {}),
    archived: profile.archived === true,
    revision: profile.revision ?? 1,
    ...(runtimeConfigId ? { runtimeConfigId } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    memoryConnectionIds: stringArray(metadata.memoryConnectionIds)
  };
}

function buildRuntimeConfig(profile: AgentProfile, defaultRuntimeId: string): RuntimeConfig {
  const metadata = profile.metadata ?? {};
  const runtimeConfigId =
    typeof metadata.runtimeConfigId === 'string' && metadata.runtimeConfigId.trim().length > 0
      ? metadata.runtimeConfigId.trim()
      : `rcfg_${profile.id}`;
  const name =
    typeof metadata.runtimeConfigName === 'string' && metadata.runtimeConfigName.trim().length > 0
      ? metadata.runtimeConfigName.trim()
      : profile.name || profile.id;
  const description =
    typeof metadata.runtimeConfigDescription === 'string'
      ? metadata.runtimeConfigDescription
      : profile.description;
  const authSource =
    metadata.authSource === 'workbench_credential' ? 'workbench_credential' : 'native_current';
  const credentialIds = stringArray(metadata.credentialIds);
  const model: RuntimeModelRef | undefined = profile.preferredModel
    ? {
        ...(profile.preferredProviderId ? { providerId: profile.preferredProviderId } : {}),
        modelId: profile.preferredModel
      }
    : undefined;
  const thinking: RuntimeThinkingRef | undefined = profile.preferredEffort
    ? { variant: profile.preferredEffort }
    : undefined;
  const createdAt = profile.createdAt ?? new Date().toISOString();
  const updatedAt = profile.updatedAt ?? createdAt;
  return {
    runtimeConfigId,
    name,
    description,
    runtimeId: profile.preferredRuntimeId ?? defaultRuntimeId,
    authSource,
    credentialIds,
    ...(model ? { model } : {}),
    ...(thinking ? { thinking } : {}),
    archived: metadata.runtimeConfigArchived === true,
    revision: profile.revision ?? 1,
    createdAt,
    updatedAt
  };
}

function runtimeConfigBelongsToProfile(profile: AgentProfile, runtimeConfigId: string): boolean {
  if (profile.id.startsWith(SHADOW_PROFILE_PREFIX)) return false;
  const metadata = profile.metadata ?? {};
  const configured =
    typeof metadata.runtimeConfigId === 'string' && metadata.runtimeConfigId.trim().length > 0
      ? metadata.runtimeConfigId.trim()
      : `rcfg_${profile.id}`;
  return configured === runtimeConfigId;
}

function normalizeModelInput(raw: unknown): RuntimeModelRef | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.modelId !== 'string' || record.modelId.trim().length === 0) return undefined;
  return {
    ...(typeof record.providerId === 'string' && record.providerId.trim().length > 0
      ? { providerId: record.providerId.trim() }
      : {}),
    modelId: record.modelId.trim()
  };
}

function normalizeThinkingInput(raw: unknown): RuntimeThinkingRef | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.variant !== 'string' || record.variant.trim().length === 0) return {};
  return { variant: record.variant.trim() };
}

function normalizeConfigRecord(raw: unknown): RuntimeConfig | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.runtimeConfigId !== 'string' ||
    record.runtimeConfigId.trim().length === 0 ||
    typeof record.runtimeId !== 'string' ||
    record.runtimeId.trim().length === 0
  ) {
    return null;
  }
  const now = new Date().toISOString();
  const model = normalizeModelInput(record.model);
  const thinking = normalizeThinkingInput(record.thinking);
  const revision =
    typeof record.revision === 'number' &&
    Number.isInteger(record.revision) &&
    record.revision >= 1
      ? record.revision
      : 1;
  return {
    runtimeConfigId: record.runtimeConfigId.trim(),
    name:
      typeof record.name === 'string' && record.name.trim().length > 0
        ? record.name.trim()
        : record.runtimeId.trim(),
    description: typeof record.description === 'string' ? record.description : '',
    runtimeId: record.runtimeId.trim(),
    authSource:
      record.authSource === 'workbench_credential' ? 'workbench_credential' : 'native_current',
    credentialIds: stringArray(record.credentialIds),
    ...(model ? { model } : {}),
    ...(thinking ? { thinking } : {}),
    archived: record.archived === true,
    revision,
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : now,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : now
  };
}

export function createL2ProfileFacade(
  workspace: Pick<AgentWorkspace, 'dataDir' | 'profiles'>,
  options: { readonly defaultRuntimeId?: string } = {}
): L2ProfileFacade {
  const profilesRegistry = workspace.profiles;
  const defaultRuntimeId = options.defaultRuntimeId ?? 'claude';
  const pendingByProfileId = new Map<string, PendingProfileFields>();
  const draftConfigs = new Map<string, RuntimeConfig>();

  const getPending = (profileId: string): PendingProfileFields | undefined =>
    pendingByProfileId.get(profileId);

  const updateProfileRecord = (
    profileId: string,
    updater: (profile: AgentProfile) => AgentProfile
  ): AgentProfile => {
    const existing = profilesRegistry.getProfile(profileId);
    if (!existing) {
      const pending = getPending(profileId) ?? { metadata: {} };
      const nextPendingProfile = updater(pendingToProfile(profileId, pending));
      pendingByProfileId.set(profileId, extractPendingFields(nextPendingProfile));
      return nextPendingProfile;
    }
    const pending = getPending(profileId);
    const base = pending ? mergePendingIntoProfile(existing, pending) : existing;
    const next = updater(base);
    if (profileFieldsEqual(existing, next) && !pending) {
      return existing;
    }
    if (profileFieldsEqual(base, next) && !pending) {
      return existing;
    }
    const saved = profilesRegistry.upsertProfile(next);
    if (pending) pendingByProfileId.delete(profileId);
    return saved;
  };

  const roleMetadataStore: RoleMetadataStore = {
    get(profileId: string): RoleMetadata {
      const profile = profilesRegistry.getProfile(profileId);
      if (profile) {
        const pending = getPending(profileId);
        if (pending) {
          const saved = updateProfileRecord(profileId, (current) =>
            mergePendingIntoProfile(current, pending)
          );
          return cloneRoleMetadata(buildRoleMetadata(saved));
        }
        return cloneRoleMetadata(buildRoleMetadata(profile));
      }
      const pending = getPending(profileId);
      if (pending) {
        return cloneRoleMetadata(buildRoleMetadata(pendingToProfile(profileId, pending)));
      }
      return cloneRoleMetadata(
        buildRoleMetadata({
          id: profileId,
          name: profileId,
          description: '',
          skillSlugs: [],
          mcpServerNames: []
        })
      );
    },

    setStudioAuthority(profileId: string, studioAuthority: boolean): RoleMetadata {
      const saved = updateProfileRecord(profileId, (profile) =>
        applyRoleMetadataPatchToProfile(profile, { studioAuthority })
      );
      return cloneRoleMetadata(buildRoleMetadata(saved));
    },

    update(profileId: string, patch: RoleMetadataPatch): RoleMetadata {
      const saved = updateProfileRecord(profileId, (profile) =>
        applyRoleMetadataPatchToProfile(profile, patch)
      );
      return cloneRoleMetadata(buildRoleMetadata(saved));
    },

    setEphemeral(profileId, ephemeral): RoleMetadata {
      const createdAt = new Date().toISOString();
      const saved = updateProfileRecord(profileId, (profile) => {
        const metadata = {
          ...(profile.metadata ?? {}),
          studioAuthority: false,
          ephemeral: {
            demandId: ephemeral.demandId,
            demandTitle: ephemeral.demandTitle,
            spaceId: ephemeral.spaceId,
            archived: ephemeral.archived === true,
            createdAt
          }
        };
        return { ...profile, metadata };
      });
      return cloneRoleMetadata(buildRoleMetadata(saved));
    },

    clearEphemeral(profileId: string): RoleMetadata {
      const saved = updateProfileRecord(profileId, (profile) => {
        const metadata = { ...(profile.metadata ?? {}) };
        delete metadata.ephemeral;
        return { ...profile, metadata };
      });
      return cloneRoleMetadata(buildRoleMetadata(saved));
    },

    archiveEphemeralForDemand(demandId: string): readonly string[] {
      const now = new Date().toISOString();
      const changed: string[] = [];
      const ids = new Set<string>([
        ...profilesRegistry.listProfiles().map((profile) => profile.id),
        ...pendingByProfileId.keys()
      ]);
      for (const profileId of ids) {
        const meta = roleMetadataStore.get(profileId);
        if (meta.ephemeral?.demandId !== demandId || meta.ephemeral.archived) continue;
        const saved = updateProfileRecord(profileId, (profile) => {
          const metadata = {
            ...(profile.metadata ?? {}),
            ephemeral: {
              ...meta.ephemeral!,
              archived: true,
              archivedAt: now
            }
          };
          return { ...profile, metadata };
        });
        void saved;
        changed.push(profileId);
      }
      return changed;
    },

    unarchiveEphemeralForDemand(demandId: string): readonly string[] {
      const changed: string[] = [];
      const ids = new Set<string>([
        ...profilesRegistry.listProfiles().map((profile) => profile.id),
        ...pendingByProfileId.keys()
      ]);
      for (const profileId of ids) {
        const meta = roleMetadataStore.get(profileId);
        if (meta.ephemeral?.demandId !== demandId || !meta.ephemeral.archived) continue;
        const { archivedAt: _archivedAt, ...rest } = meta.ephemeral;
        const saved = updateProfileRecord(profileId, (profile) => {
          const metadata = {
            ...(profile.metadata ?? {}),
            ephemeral: { ...rest, archived: false }
          };
          return { ...profile, metadata };
        });
        void saved;
        changed.push(profileId);
      }
      return changed;
    },

    isEphemeralArchived(profileId: string): boolean {
      return roleMetadataStore.get(profileId).ephemeral?.archived === true;
    },

    list(): readonly RoleMetadata[] {
      const out = new Map<string, RoleMetadata>();
      for (const profile of profilesRegistry.listProfiles()) {
        const pending = getPending(profile.id);
        out.set(
          profile.id,
          buildRoleMetadata(pending ? mergePendingIntoProfile(profile, pending) : profile)
        );
      }
      for (const [profileId, pending] of pendingByProfileId.entries()) {
        if (out.has(profileId)) continue;
        out.set(profileId, buildRoleMetadata(pendingToProfile(profileId, pending)));
      }
      return [...out.values()]
        .sort((left, right) => left.profileId.localeCompare(right.profileId))
        .map(cloneRoleMetadata);
    },

    filePath(): string {
      return path.join(workspace.dataDir, 'profiles.json');
    }
  };

  const boundProfilesForConfig = (runtimeConfigId: string): AgentProfile[] =>
    profilesRegistry
      .listProfiles()
      .filter((profile) => runtimeConfigBelongsToProfile(profile, runtimeConfigId));

  const runtimeConfigStore: RuntimeConfigStore = {
    get(runtimeConfigId: string): RuntimeConfig | null {
      const bound = boundProfilesForConfig(runtimeConfigId);
      if (bound.length > 0) {
        draftConfigs.delete(runtimeConfigId);
        return cloneRuntimeConfig(buildRuntimeConfig(bound[0]!, defaultRuntimeId));
      }
      const draft = draftConfigs.get(runtimeConfigId);
      return draft ? cloneRuntimeConfig(draft) : null;
    },

    list(includeArchived = false): readonly RuntimeConfig[] {
      const configsById = new Map<string, RuntimeConfig>();
      for (const profile of profilesRegistry.listProfiles()) {
        if (profile.id.startsWith(SHADOW_PROFILE_PREFIX)) continue;
        const config = buildRuntimeConfig(profile, defaultRuntimeId);
        if (!configsById.has(config.runtimeConfigId)) {
          configsById.set(config.runtimeConfigId, config);
        }
      }
      for (const [id, draft] of [...draftConfigs.entries()]) {
        if (configsById.has(id)) {
          draftConfigs.delete(id);
          continue;
        }
        configsById.set(id, cloneRuntimeConfig(draft));
      }
      return [...configsById.values()]
        .filter((config) => (includeArchived ? true : !config.archived))
        .sort((a, b) => a.runtimeConfigId.localeCompare(b.runtimeConfigId))
        .map(cloneRuntimeConfig);
    },

    create(input: CreateRuntimeConfigInput): RuntimeConfig {
      const now = new Date().toISOString();
      const runtimeId =
        typeof input.runtimeId === 'string' && input.runtimeId.trim().length > 0
          ? input.runtimeId.trim()
          : defaultRuntimeId;
      const runtimeConfigId =
        typeof input.runtimeConfigId === 'string' && input.runtimeConfigId.trim().length > 0
          ? input.runtimeConfigId.trim()
          : `rcfg_${randomUUID()}`;
      const config: RuntimeConfig = {
        runtimeConfigId,
        name:
          typeof input.name === 'string' && input.name.trim().length > 0
            ? input.name.trim()
            : runtimeId,
        description: typeof input.description === 'string' ? input.description : '',
        runtimeId,
        authSource:
          input.authSource === 'workbench_credential' ? 'workbench_credential' : 'native_current',
        credentialIds: [...(input.credentialIds ?? [])],
        ...(input.model ? { model: { ...input.model } } : {}),
        ...(input.thinking ? { thinking: { ...input.thinking } } : {}),
        archived: input.archived === true,
        revision: input.revision ?? 1,
        createdAt: now,
        updatedAt: now
      };
      draftConfigs.set(runtimeConfigId, config);
      return cloneRuntimeConfig(config);
    },

    update(runtimeConfigId: string, patch: UpdateRuntimeConfigInput): RuntimeConfig | null {
      const bound = boundProfilesForConfig(runtimeConfigId);
      if (bound.length > 0) {
        const existingConfig = buildRuntimeConfig(bound[0]!, defaultRuntimeId);
        let firstSaved: AgentProfile | null = null;
        for (const profile of bound) {
          const saved = updateProfileRecord(profile.id, (current) => {
            const metadata: Record<string, unknown> = { ...(current.metadata ?? {}) };
            let preferredRuntimeId = current.preferredRuntimeId ?? defaultRuntimeId;
            let preferredProviderId = current.preferredProviderId;
            let preferredModel = current.preferredModel;
            let preferredEffort = current.preferredEffort;
            metadata.runtimeConfigId = runtimeConfigId;
            if (patch.name !== undefined) {
              metadata.runtimeConfigName = patch.name.trim() || existingConfig.name;
            }
            if (patch.description !== undefined) {
              metadata.runtimeConfigDescription = patch.description;
            }
            if (patch.runtimeId !== undefined) {
              preferredRuntimeId = patch.runtimeId.trim() || existingConfig.runtimeId;
            }
            if (patch.authSource !== undefined) metadata.authSource = patch.authSource;
            if (patch.credentialIds !== undefined) {
              metadata.credentialIds = [...patch.credentialIds];
            }
            if (patch.archived !== undefined) {
              metadata.runtimeConfigArchived = patch.archived;
            }
            if (Object.hasOwn(patch, 'model')) {
              if (patch.model) {
                delete metadata.roleModelNull;
                preferredModel = patch.model.modelId;
                preferredProviderId =
                  typeof patch.model.providerId === 'string' &&
                  patch.model.providerId.trim().length > 0
                    ? patch.model.providerId.trim()
                    : undefined;
              } else {
                delete metadata.roleModelNull;
                preferredModel = undefined;
                preferredProviderId = undefined;
              }
            }
            if (Object.hasOwn(patch, 'thinking')) {
              if (patch.thinking) {
                delete metadata.roleThinkingNull;
                const variant =
                  typeof patch.thinking.variant === 'string'
                    ? patch.thinking.variant.trim()
                    : '';
                preferredEffort = variant.length > 0 ? variant : undefined;
              } else {
                delete metadata.roleThinkingNull;
                preferredEffort = undefined;
              }
            }
            const next: Record<string, unknown> = { ...current, metadata };
            setOptionalField(next, 'preferredRuntimeId', preferredRuntimeId);
            setOptionalField(
              next,
              'preferredProviderId',
              preferredModel !== undefined ? preferredProviderId : undefined
            );
            setOptionalField(next, 'preferredModel', preferredModel);
            setOptionalField(next, 'preferredEffort', preferredEffort);
            return next as unknown as AgentProfile;
          });
          if (!firstSaved) firstSaved = saved;
        }
        return firstSaved
          ? cloneRuntimeConfig(buildRuntimeConfig(firstSaved, defaultRuntimeId))
          : null;
      }
      const existing = draftConfigs.get(runtimeConfigId);
      if (!existing) return null;
      const next: RuntimeConfig = {
        ...existing,
        ...(patch.name !== undefined ? { name: patch.name.trim() || existing.name } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.runtimeId !== undefined
          ? { runtimeId: patch.runtimeId.trim() || existing.runtimeId }
          : {}),
        ...(patch.authSource !== undefined ? { authSource: patch.authSource } : {}),
        ...(patch.credentialIds !== undefined
          ? { credentialIds: [...patch.credentialIds] }
          : {}),
        ...(Object.hasOwn(patch, 'model')
          ? patch.model
            ? { model: { ...patch.model } }
            : {}
          : {}),
        ...(Object.hasOwn(patch, 'thinking')
          ? patch.thinking
            ? { thinking: { ...patch.thinking } }
            : {}
          : {}),
        ...(patch.archived !== undefined ? { archived: patch.archived } : {}),
        revision: existing.revision + 1,
        updatedAt: new Date().toISOString()
      };
      if (Object.hasOwn(patch, 'model') && !patch.model) {
        delete (next as { model?: RuntimeModelRef }).model;
      }
      if (Object.hasOwn(patch, 'thinking') && !patch.thinking) {
        delete (next as { thinking?: RuntimeThinkingRef }).thinking;
      }
      draftConfigs.set(runtimeConfigId, next);
      return cloneRuntimeConfig(next);
    },

    ensureDefault(input): RuntimeConfig {
      const existing = runtimeConfigStore.get(input.runtimeConfigId);
      if (existing) return cloneRuntimeConfig(existing);
      return runtimeConfigStore.create({
        runtimeConfigId: input.runtimeConfigId,
        name: input.name || input.profileId,
        description: input.description,
        runtimeId: input.runtimeId,
        authSource: 'native_current',
        credentialIds: [],
        archived: false,
        revision: 1
      });
    },

    filePath(): string {
      return path.join(workspace.dataDir, 'profiles.json');
    }
  };

  return {
    roleMetadataStore,
    runtimeConfigStore,

    prepareProfileUpsert(profile: AgentProfile): AgentProfile {
      const pending = getPending(profile.id);
      return pending ? mergePendingIntoProfile(profile, pending) : profile;
    },

    acknowledgeProfileUpsert(profileId: string): void {
      pendingByProfileId.delete(profileId);
    }
  };
}

export { normalizeConfigRecord, cloneRoleMetadata, cloneRuntimeConfig };

export function createInMemoryRoleMetadataStore(): RoleMetadataStore {
  const roles = new Map<string, RoleMetadata>();
  const snapshot = (profileId: string): RoleMetadata =>
    roles.get(profileId) ?? {
      profileId,
      studioAuthority: profileId === 'manager',
      archived: false,
      revision: 1,
      memoryConnectionIds: []
    };
  return {
    get(profileId: string): RoleMetadata {
      return cloneRoleMetadata(snapshot(profileId));
    },
    setStudioAuthority(profileId: string, studioAuthority: boolean): RoleMetadata {
      const next: RoleMetadata = { ...snapshot(profileId), studioAuthority };
      roles.set(profileId, next);
      return cloneRoleMetadata(next);
    },
    update(profileId: string, patch: RoleMetadataPatch): RoleMetadata {
      const existing = snapshot(profileId);
      const next: RoleMetadata = {
        ...existing,
        ...(patch.studioAuthority !== undefined ? { studioAuthority: patch.studioAuthority } : {}),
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
                  : { ...(patch.thinking.variant ? { variant: patch.thinking.variant } : {}) }
            }
          : {}),
        ...(patch.memoryConnectionIds !== undefined
          ? { memoryConnectionIds: [...patch.memoryConnectionIds] }
          : {})
      };
      roles.set(profileId, next);
      return cloneRoleMetadata(next);
    },
    setEphemeral(profileId, ephemeral) {
      const next: RoleMetadata = {
        ...snapshot(profileId),
        studioAuthority: false,
        ephemeral: {
          demandId: ephemeral.demandId,
          demandTitle: ephemeral.demandTitle,
          spaceId: ephemeral.spaceId,
          archived: ephemeral.archived === true,
          createdAt: new Date().toISOString()
        }
      };
      roles.set(profileId, next);
      return cloneRoleMetadata(next);
    },
    clearEphemeral(profileId: string): RoleMetadata {
      const existing = snapshot(profileId);
      const { ephemeral: _ephemeral, ...rest } = existing;
      roles.set(profileId, rest);
      return cloneRoleMetadata(rest);
    },
    archiveEphemeralForDemand(demandId: string): readonly string[] {
      const changed: string[] = [];
      for (const [profileId, entry] of roles) {
        if (entry.ephemeral?.demandId !== demandId || entry.ephemeral.archived) continue;
        roles.set(profileId, {
          ...entry,
          ephemeral: { ...entry.ephemeral, archived: true, archivedAt: new Date().toISOString() }
        });
        changed.push(profileId);
      }
      return changed;
    },
    unarchiveEphemeralForDemand(demandId: string): readonly string[] {
      const changed: string[] = [];
      for (const [profileId, entry] of roles) {
        if (entry.ephemeral?.demandId !== demandId || !entry.ephemeral.archived) continue;
        const { archivedAt: _archivedAt, ...rest } = entry.ephemeral;
        roles.set(profileId, { ...entry, ephemeral: { ...rest, archived: false } });
        changed.push(profileId);
      }
      return changed;
    },
    isEphemeralArchived(profileId: string): boolean {
      return roles.get(profileId)?.ephemeral?.archived === true;
    },
    list(): readonly RoleMetadata[] {
      return [...roles.values()].map(cloneRoleMetadata);
    },
    filePath(): string {
      return ':memory:';
    }
  };
}

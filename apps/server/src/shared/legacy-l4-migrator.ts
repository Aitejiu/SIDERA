import fs from 'node:fs';
import path from 'node:path';
import type { AgentProfile, AgentWorkspace, SessionState } from '@sidera/agent';
import { readJsonFile, writeJsonAtomic0600 } from './atomic-json.js';
import { normalizeConfigRecord } from './l2-profile-facade.js';
import {
  normalizeChatMetadataEntry,
  sessionExtensionMetadataFromChatMetadata
} from './l2-session-facade.js';
import type { RuntimeConfig } from './profile-meta-ports.js';

export const LEGACY_L4_MIGRATION_MARKER = '.migrated-to-l2-v21';

interface LegacyMigrationCounts {
  roles: number;
  runtimeConfigs: number;
  skills: number;
  mcps: number;
  chats: number;
  removedFiles: number;
}

function asObject(raw: unknown): Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function setOptionalField(
  target: Record<string, unknown>,
  key: string,
  value: unknown
): void {
  if (value === undefined) delete target[key];
  else target[key] = value;
}

type LegacyPathKind = 'missing' | 'symlink' | 'file' | 'directory' | 'other';

function lstatPathKind(filePath: string): LegacyPathKind {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) return 'symlink';
    if (stat.isDirectory()) return 'directory';
    if (stat.isFile()) return 'file';
    return 'other';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
    throw err;
  }
}

function readLegacyJsonOrNull<T>(filePath: string): T | null {
  if (lstatPathKind(filePath) !== 'file') return null;
  try {
    return readJsonFile<T | null>(filePath, null);
  } catch {
    return null;
  }
}

function migrateProfile(input: {
  readonly workspace: AgentWorkspace;
  readonly profileId: string;
  readonly rawRole: Record<string, unknown>;
  readonly config: RuntimeConfig | undefined;
}): AgentProfile {
  const { workspace, profileId, rawRole, config } = input;
  const existing = workspace.profiles.getProfile(profileId);
  const base: AgentProfile =
    existing ?? {
      id: profileId,
      name: profileId,
      description: 'Migrated legacy role',
      skillSlugs: [],
      mcpServerNames: []
    };
  const metadata: Record<string, unknown> = { ...(base.metadata ?? {}) };
  const next: Record<string, unknown> = { ...base, metadata };

  if (typeof rawRole.studioAuthority === 'boolean') {
    metadata.studioAuthority = rawRole.studioAuthority;
  }
  if (typeof rawRole.archived === 'boolean') {
    next.archived = rawRole.archived;
  }
  const ephemeralRaw = rawRole.ephemeral;
  if (typeof ephemeralRaw === 'object' && ephemeralRaw !== null && !Array.isArray(ephemeralRaw)) {
    const item = ephemeralRaw as Record<string, unknown>;
    if (
      typeof item.demandId === 'string' &&
      typeof item.demandTitle === 'string' &&
      typeof item.spaceId === 'string'
    ) {
      metadata.ephemeral = {
        demandId: item.demandId,
        demandTitle: item.demandTitle,
        spaceId: item.spaceId,
        archived: item.archived === true,
        createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
        ...(typeof item.archivedAt === 'string' ? { archivedAt: item.archivedAt } : {})
      };
    }
  }
  if (Array.isArray(rawRole.memoryConnectionIds)) {
    metadata.memoryConnectionIds = rawRole.memoryConnectionIds.filter(
      (entry): entry is string => typeof entry === 'string'
    );
  }
  if (typeof rawRole.runtimeConfigId === 'string' && rawRole.runtimeConfigId.trim().length > 0) {
    metadata.runtimeConfigId = rawRole.runtimeConfigId.trim();
  }
  if (rawRole.model === null) {
    metadata.roleModelNull = true;
  } else if (typeof rawRole.model === 'object' && rawRole.model !== null && !Array.isArray(rawRole.model)) {
    const model = rawRole.model as Record<string, unknown>;
    if (typeof model.modelId === 'string' && model.modelId.trim().length > 0) {
      delete metadata.roleModelNull;
      next.preferredModel = model.modelId.trim();
      setOptionalField(
        next,
        'preferredProviderId',
        typeof model.providerId === 'string' && model.providerId.trim().length > 0
          ? model.providerId.trim()
          : undefined
      );
    }
  }
  if (rawRole.thinking === null) {
    metadata.roleThinkingNull = true;
  } else if (
    typeof rawRole.thinking === 'object' &&
    rawRole.thinking !== null &&
    !Array.isArray(rawRole.thinking)
  ) {
    const thinking = rawRole.thinking as Record<string, unknown>;
    const variant =
      typeof thinking.variant === 'string' && thinking.variant.trim().length > 0
        ? thinking.variant.trim()
        : undefined;
    if (variant) {
      delete metadata.roleThinkingNull;
      next.preferredEffort = variant;
    }
  }

  if (config) {
    metadata.runtimeConfigId = config.runtimeConfigId;
    metadata.authSource = config.authSource;
    metadata.credentialIds = [...config.credentialIds];
    metadata.runtimeConfigName = config.name;
    metadata.runtimeConfigDescription = config.description;
    metadata.runtimeConfigArchived = config.archived;
    next.preferredRuntimeId = config.runtimeId;
    if (config.model) {
      next.preferredModel = config.model.modelId;
      if (config.model.providerId) {
        next.preferredProviderId = config.model.providerId;
      }
    }
    if (config.thinking?.variant) {
      next.preferredEffort = config.thinking.variant;
    }
  }

  next.metadata = metadata;
  return next as unknown as AgentProfile;
}

export async function migrateLegacyL4ShadowStores(input: {
  readonly dataDir: string;
  readonly workspace: AgentWorkspace;
}): Promise<void> {
  const dataDir = path.resolve(input.dataDir);
  const { workspace } = input;
  const l4Dir = path.join(dataDir, 'l4');
  const markerPath = path.join(l4Dir, LEGACY_L4_MIGRATION_MARKER);

  let l4Kind: LegacyPathKind;
  try {
    l4Kind = lstatPathKind(l4Dir);
  } catch {
    return;
  }
  if (l4Kind === 'symlink') return;
  if (l4Kind === 'missing') {
    fs.mkdirSync(l4Dir, { recursive: true, mode: 0o700 });
  } else if (l4Kind !== 'directory') {
    return;
  }

  const markerKind = lstatPathKind(markerPath);
  if (markerKind === 'symlink') {
    try {
      fs.unlinkSync(markerPath);
    } catch {
      return;
    }
  } else if (markerKind !== 'missing') {
    return;
  }

  const roleTagsPath = path.join(l4Dir, 'role-tags.json');
  const runtimeConfigsPath = path.join(l4Dir, 'runtime-configs.json');
  const resourceMetaPath = path.join(l4Dir, 'resource-meta.json');
  const chatIndexPath = path.join(l4Dir, 'chat-index.json');
  const chatRecordsDir = path.join(l4Dir, 'chat-records');

  const counts: LegacyMigrationCounts = {
    roles: 0,
    runtimeConfigs: 0,
    skills: 0,
    mcps: 0,
    chats: 0,
    removedFiles: 0
  };
  const legacyKinds: Array<readonly [string, LegacyPathKind]> = [
    [roleTagsPath, lstatPathKind(roleTagsPath)],
    [runtimeConfigsPath, lstatPathKind(runtimeConfigsPath)],
    [resourceMetaPath, lstatPathKind(resourceMetaPath)],
    [chatIndexPath, lstatPathKind(chatIndexPath)],
    [chatRecordsDir, lstatPathKind(chatRecordsDir)]
  ];
  for (const [legacyPath, kind] of legacyKinds) {
    if (kind !== 'symlink') continue;
    try {
      fs.unlinkSync(legacyPath);
      counts.removedFiles += 1;
    } catch {
      // Symlink cleanup is best effort; never follow it.
    }
  }

  const roleTags = readLegacyJsonOrNull<{ readonly roles?: Record<string, unknown> }>(
    roleTagsPath
  );
  const runtimeConfigsFile = readLegacyJsonOrNull<{ readonly configs?: unknown[] }>(
    runtimeConfigsPath
  );
  const configById = new Map<string, RuntimeConfig>();
  if (Array.isArray(runtimeConfigsFile?.configs)) {
    for (const raw of runtimeConfigsFile.configs) {
      const normalized = normalizeConfigRecord(raw);
      if (normalized) configById.set(normalized.runtimeConfigId, normalized);
    }
  }

  const matchedConfigIds = new Set<string>();
  if (roleTags?.roles && typeof roleTags.roles === 'object') {
    for (const [profileId, rawRole] of Object.entries(roleTags.roles)) {
      if (!profileId) continue;
      const roleRecord = asObject(rawRole);
      const configId =
        typeof roleRecord.runtimeConfigId === 'string' &&
        roleRecord.runtimeConfigId.trim().length > 0
          ? roleRecord.runtimeConfigId.trim()
          : undefined;
      const config = configId ? configById.get(configId) : undefined;
      if (config) matchedConfigIds.add(config.runtimeConfigId);
      const profile = migrateProfile({
        workspace,
        profileId,
        rawRole: roleRecord,
        config
      });
      workspace.profiles.upsertProfile(profile);
      counts.roles += 1;
      if (config) counts.runtimeConfigs += 1;
    }
  }
  for (const [configId, config] of configById.entries()) {
    if (matchedConfigIds.has(configId)) continue;
    const candidateProfileId = configId.startsWith('rcfg_') ? configId.slice('rcfg_'.length) : '';
    const existing = candidateProfileId ? workspace.profiles.getProfile(candidateProfileId) : null;
    if (!existing) continue;
    const currentConfigId =
      typeof existing.metadata?.runtimeConfigId === 'string' &&
      existing.metadata.runtimeConfigId.trim().length > 0
        ? existing.metadata.runtimeConfigId.trim()
        : undefined;
    if (currentConfigId && currentConfigId !== configId) continue;
    const profile = migrateProfile({
      workspace,
      profileId: existing.id,
      rawRole: {},
      config
    });
    workspace.profiles.upsertProfile(profile);
    counts.runtimeConfigs += 1;
  }

  const resourceMeta = readLegacyJsonOrNull<{
    readonly resources?: Record<string, unknown>;
  }>(resourceMetaPath);
  if (resourceMeta?.resources && typeof resourceMeta.resources === 'object') {
    for (const [resourceId, rawMeta] of Object.entries(resourceMeta.resources)) {
      const meta = asObject(rawMeta);
      if (resourceId.startsWith('skill:')) {
        const slug = resourceId.slice('skill:'.length).trim();
        const skill = workspace.skills.getSkill(slug);
        if (!skill) continue;
        const metadata: Record<string, unknown> = { ...(skill.metadata ?? {}) };
        if (typeof meta.description === 'string') metadata.description = meta.description;
        if (Array.isArray(meta.sources)) {
          metadata.sources = meta.sources.filter(
            (entry): entry is string => typeof entry === 'string'
          );
        }
        workspace.skills.updateSkillMetadata(slug, {
          ...(typeof meta.archived === 'boolean' ? { archived: meta.archived } : {}),
          metadata
        });
        counts.skills += 1;
        continue;
      }
      if (resourceId.startsWith('mcp:')) {
        const name = resourceId.slice('mcp:'.length).trim();
        const server = await workspace.mcps.getServer(name);
        if (!server) continue;
        const metadata: Record<string, unknown> = { ...(server.metadata ?? {}) };
        if (typeof meta.description === 'string') metadata.description = meta.description;
        if (Array.isArray(meta.sources)) {
          metadata.sources = meta.sources.filter(
            (entry): entry is string => typeof entry === 'string'
          );
        }
        await workspace.mcps.upsertServer({
          ...server,
          ...(typeof meta.archived === 'boolean' ? { archived: meta.archived } : {}),
          ...(typeof meta.description === 'string' && meta.description.length > 0
            ? { description: meta.description }
            : {}),
          metadata
        });
        counts.mcps += 1;
      }
    }
  }

  const chatIndex = readLegacyJsonOrNull<{ readonly chats?: Record<string, unknown> }>(
    chatIndexPath
  );
  if (chatIndex?.chats && typeof chatIndex.chats === 'object') {
    for (const [sessionId, rawChat] of Object.entries(chatIndex.chats)) {
      const state = await workspace.sessionStore.loadSessionState(sessionId);
      if (!state) continue;
      const rawRecord = asObject(rawChat);
      const normalized = normalizeChatMetadataEntry(
        sessionId,
        rawChat,
        state.createdAt || new Date().toISOString()
      );
      const extension = sessionExtensionMetadataFromChatMetadata(normalized);
      const nextState: SessionState = {
        ...state,
        title: Object.hasOwn(rawRecord, 'title') ? normalized.title : (state.title ?? ''),
        archived: Object.hasOwn(rawRecord, 'archived') ? normalized.archived : state.archived,
        pinnedAt:
          Object.hasOwn(rawRecord, 'pinned') || Object.hasOwn(rawRecord, 'pinnedAt')
            ? normalized.pinnedAt
            : (state.pinnedAt ?? null),
        permissionMode: Object.hasOwn(rawRecord, 'permissionMode')
          ? normalized.permissionMode
          : (state.permissionMode ?? null),
        queuePaused: Object.hasOwn(rawRecord, 'queuePaused')
          ? normalized.queuePaused
          : state.queuePaused,
        metadata: {
          ...(state.metadata ?? {}),
          ...extension
        },
        revision: Math.max(state.revision ?? 1, normalized.revision),
        updatedAt: normalized.updatedAt || state.updatedAt
      };
      await workspace.sessionStore.saveSessionState(sessionId, nextState);
      counts.chats += 1;
    }
  }

  for (const legacyPath of [roleTagsPath, runtimeConfigsPath, resourceMetaPath, chatIndexPath]) {
    const kind = lstatPathKind(legacyPath);
    if (kind === 'missing') continue;
    if (kind === 'symlink' || kind === 'file') {
      fs.rmSync(legacyPath, { force: true });
      counts.removedFiles += 1;
    }
  }
  const chatRecordsKind = lstatPathKind(chatRecordsDir);
  if (chatRecordsKind === 'symlink' || chatRecordsKind === 'file') {
    fs.rmSync(chatRecordsDir, { force: true });
    counts.removedFiles += 1;
  } else if (chatRecordsKind === 'directory') {
    fs.rmSync(chatRecordsDir, { recursive: true, force: true });
    counts.removedFiles += 1;
  }

  writeJsonAtomic0600(markerPath, {
    version: 1,
    migratedAt: new Date().toISOString(),
    counts
  });
}

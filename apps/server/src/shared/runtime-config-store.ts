import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { readJsonFile, writeJsonAtomic0600 } from './atomic-json.js';

export interface RuntimeModelRef {
  readonly providerId?: string;
  readonly modelId: string;
}

export interface RuntimeThinkingRef {
  readonly variant?: string;
}

export interface RuntimeConfig {
  readonly runtimeConfigId: string;
  readonly name: string;
  readonly description: string;
  readonly runtimeId: string;
  readonly authSource: 'native_current' | 'workbench_credential';
  readonly credentialIds: readonly string[];
  readonly model?: RuntimeModelRef;
  readonly thinking?: RuntimeThinkingRef;
  readonly archived: boolean;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateRuntimeConfigInput {
  readonly runtimeConfigId?: string;
  readonly name?: string;
  readonly description?: string;
  readonly runtimeId: string;
  readonly authSource?: 'native_current' | 'workbench_credential';
  readonly credentialIds?: readonly string[];
  readonly model?: RuntimeModelRef | null;
  readonly thinking?: RuntimeThinkingRef | null;
  readonly archived?: boolean;
  readonly revision?: number;
}

export interface UpdateRuntimeConfigInput {
  readonly name?: string;
  readonly description?: string;
  readonly runtimeId?: string;
  readonly authSource?: 'native_current' | 'workbench_credential';
  readonly credentialIds?: readonly string[];
  readonly model?: RuntimeModelRef | null;
  readonly thinking?: RuntimeThinkingRef | null;
  readonly archived?: boolean;
}

export interface RuntimeConfigStore {
  get(runtimeConfigId: string): RuntimeConfig | null;
  list(includeArchived?: boolean): readonly RuntimeConfig[];
  create(input: CreateRuntimeConfigInput): RuntimeConfig;
  update(runtimeConfigId: string, patch: UpdateRuntimeConfigInput): RuntimeConfig | null;
  ensureDefault(input: {
    readonly runtimeConfigId: string;
    readonly profileId: string;
    readonly name: string;
    readonly description: string;
    readonly runtimeId: string;
  }): RuntimeConfig;
  filePath(): string;
}

function normalizeModel(raw: unknown): RuntimeModelRef | undefined {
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

function normalizeThinking(raw: unknown): RuntimeThinkingRef | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.variant !== 'string' || record.variant.trim().length === 0) return {};
  return { variant: record.variant.trim() };
}

function normalizeConfig(raw: unknown): RuntimeConfig | null {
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
  const authSource =
    record.authSource === 'workbench_credential' ? 'workbench_credential' : 'native_current';
  const credentialIds = Array.isArray(record.credentialIds)
    ? record.credentialIds.filter((entry): entry is string => typeof entry === 'string')
    : [];
  const model = normalizeModel(record.model);
  const thinking = normalizeThinking(record.thinking);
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
    authSource,
    credentialIds,
    ...(model ? { model } : {}),
    ...(thinking ? { thinking } : {}),
    archived: record.archived === true,
    revision,
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : now,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : now
  };
}

function cloneConfig(config: RuntimeConfig): RuntimeConfig {
  return {
    ...config,
    credentialIds: [...config.credentialIds],
    ...(config.model ? { model: { ...config.model } } : {}),
    ...(config.thinking ? { thinking: { ...config.thinking } } : {})
  };
}

export function createRuntimeConfigStore(dataDir: string): RuntimeConfigStore {
  const filePath = path.join(path.resolve(dataDir), 'l4', 'runtime-configs.json');
  const loaded = readJsonFile<{ readonly configs?: unknown[] } | null>(filePath, null);
  const configs = new Map<string, RuntimeConfig>();
  if (Array.isArray(loaded?.configs)) {
    for (const raw of loaded.configs) {
      const config = normalizeConfig(raw);
      if (config) configs.set(config.runtimeConfigId, config);
    }
  }

  const save = (): void => {
    writeJsonAtomic0600(filePath, {
      version: 1,
      configs: [...configs.values()].sort((a, b) =>
        a.runtimeConfigId.localeCompare(b.runtimeConfigId)
      )
    });
  };

  const insert = (input: CreateRuntimeConfigInput): RuntimeConfig => {
    const now = new Date().toISOString();
    const runtimeId = input.runtimeId.trim();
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
      authSource: input.authSource === 'workbench_credential' ? 'workbench_credential' : 'native_current',
      credentialIds: [...(input.credentialIds ?? [])],
      ...(input.model ? { model: { ...input.model } } : {}),
      ...(input.thinking ? { thinking: { ...input.thinking } } : {}),
      archived: input.archived === true,
      revision: input.revision ?? 1,
      createdAt: now,
      updatedAt: now
    };
    configs.set(runtimeConfigId, config);
    save();
    return cloneConfig(config);
  };

  return {
    get(runtimeConfigId: string): RuntimeConfig | null {
      const config = configs.get(runtimeConfigId);
      return config ? cloneConfig(config) : null;
    },

    list(includeArchived = false): readonly RuntimeConfig[] {
      return [...configs.values()]
        .filter((config) => (includeArchived ? true : !config.archived))
        .sort((a, b) => a.runtimeConfigId.localeCompare(b.runtimeConfigId))
        .map(cloneConfig);
    },

    create(input: CreateRuntimeConfigInput): RuntimeConfig {
      const runtimeId =
        typeof input.runtimeId === 'string' && input.runtimeId.trim().length > 0
          ? input.runtimeId.trim()
          : 'claude';
      return insert({ ...input, runtimeId });
    },

    update(runtimeConfigId: string, patch: UpdateRuntimeConfigInput): RuntimeConfig | null {
      const existing = configs.get(runtimeConfigId);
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
      configs.set(runtimeConfigId, next);
      save();
      return cloneConfig(next);
    },

    ensureDefault(input): RuntimeConfig {
      const existing = configs.get(input.runtimeConfigId);
      if (existing) return cloneConfig(existing);
      return insert({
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
      return filePath;
    }
  };
}

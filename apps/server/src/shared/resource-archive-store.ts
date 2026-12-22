import path from 'node:path';
import { readJsonFile, writeJsonAtomic0600 } from './atomic-json.js';

export interface ResourceMeta {
  readonly resourceId: string;
  readonly archived: boolean;
  readonly revision: number;
  readonly description: string;
  readonly sources: readonly string[];
  readonly updatedAt: string;
}

export interface ResourceMetaPatch {
  readonly archived?: boolean;
  readonly revision?: number;
  readonly description?: string;
  readonly sources?: readonly string[];
}

export interface ResourceArchiveStore {
  get(resourceId: string): ResourceMeta | null;
  list(): readonly ResourceMeta[];
  set(resourceId: string, patch: ResourceMetaPatch): ResourceMeta;
  delete(resourceId: string): boolean;
  filePath(): string;
}

function normalizeMeta(resourceId: string, raw: unknown): ResourceMeta | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const revision =
    typeof record.revision === 'number' &&
    Number.isInteger(record.revision) &&
    record.revision >= 1
      ? record.revision
      : 1;
  return {
    resourceId,
    archived: record.archived === true,
    revision,
    description: typeof record.description === 'string' ? record.description : '',
    sources: Array.isArray(record.sources)
      ? record.sources.filter((entry): entry is string => typeof entry === 'string')
      : [],
    updatedAt:
      typeof record.updatedAt === 'string' ? record.updatedAt : new Date().toISOString()
  };
}

export function createResourceArchiveStore(dataDir: string): ResourceArchiveStore {
  const filePath = path.join(path.resolve(dataDir), 'l4', 'resource-meta.json');
  const loaded = readJsonFile<{ readonly resources?: Record<string, unknown> } | null>(
    filePath,
    null
  );
  const resources: Record<string, ResourceMeta> = {};
  if (loaded?.resources && typeof loaded.resources === 'object') {
    for (const [resourceId, raw] of Object.entries(loaded.resources)) {
      const normalized = normalizeMeta(resourceId, raw);
      if (normalized) resources[resourceId] = normalized;
    }
  }

  const save = (): void => {
    writeJsonAtomic0600(filePath, {
      version: 1,
      resources
    });
  };

  const clone = (entry: ResourceMeta): ResourceMeta => ({
    ...entry,
    sources: [...entry.sources]
  });

  return {
    get(resourceId: string): ResourceMeta | null {
      const entry = resources[resourceId];
      return entry ? clone(entry) : null;
    },

    list(): readonly ResourceMeta[] {
      return Object.values(resources)
        .map(clone)
        .sort((a, b) => a.resourceId.localeCompare(b.resourceId));
    },

    set(resourceId: string, patch: ResourceMetaPatch): ResourceMeta {
      const existing = resources[resourceId];
      const next: ResourceMeta = {
        resourceId,
        archived: patch.archived !== undefined ? patch.archived : (existing?.archived ?? false),
        revision:
          patch.revision !== undefined
            ? Math.max(1, Math.trunc(patch.revision))
            : (existing?.revision ?? 1),
        description:
          patch.description !== undefined
            ? patch.description
            : (existing?.description ?? ''),
        sources:
          patch.sources !== undefined
            ? [...patch.sources]
            : existing
              ? [...existing.sources]
              : [],
        updatedAt: new Date().toISOString()
      };
      resources[resourceId] = next;
      save();
      return clone(next);
    },

    delete(resourceId: string): boolean {
      if (!Object.hasOwn(resources, resourceId)) return false;
      delete resources[resourceId];
      save();
      return true;
    },

    filePath(): string {
      return filePath;
    }
  };
}

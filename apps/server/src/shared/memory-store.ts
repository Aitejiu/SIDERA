import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { readJsonFile, writeJsonAtomic0600 } from './atomic-json.js';

export type MemoryScope = 'global' | 'project' | 'role';

export interface MemoryEntry {
  readonly id: string;
  readonly title: string;
  readonly content: string;
  readonly scope: MemoryScope;
  readonly scopeTarget: string | null;
  readonly tags: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MemoryStore {
  list(filter?: {
    readonly q?: string;
    readonly scope?: MemoryScope;
  }): readonly MemoryEntry[];
  get(id: string): MemoryEntry | null;
  create(input: {
    readonly title: string;
    readonly content: string;
    readonly scope: MemoryScope;
    readonly scopeTarget?: string | null;
    readonly tags?: readonly string[];
  }): MemoryEntry;
  update(
    id: string,
    patch: Partial<{
      readonly title: string;
      readonly content: string;
      readonly scope: MemoryScope;
      readonly scopeTarget: string | null;
      readonly tags: readonly string[];
    }>
  ): MemoryEntry | null;
  remove(id: string): boolean;
  filePath(): string;
}

const SCOPES: readonly MemoryScope[] = ['global', 'project', 'role'];

export function isMemoryScope(value: unknown): value is MemoryScope {
  return typeof value === 'string' && (SCOPES as readonly string[]).includes(value);
}

function normalizeEntry(raw: unknown): MemoryEntry | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.id !== 'string' ||
    typeof record.title !== 'string' ||
    typeof record.content !== 'string' ||
    !isMemoryScope(record.scope)
  ) {
    return null;
  }
  const now = new Date().toISOString();
  return {
    id: record.id,
    title: record.title,
    content: record.content,
    scope: record.scope,
    scopeTarget:
      typeof record.scopeTarget === 'string' && record.scopeTarget.trim().length > 0
        ? record.scopeTarget.trim()
        : null,
    tags: Array.isArray(record.tags)
      ? record.tags.filter((tag): tag is string => typeof tag === 'string')
      : [],
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : now,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : now
  };
}

export function createMemoryStore(dataDir: string): MemoryStore {
  const filePath = path.join(path.resolve(dataDir), 'l4', 'memories.json');
  const loaded = readJsonFile<{ readonly memories?: unknown[] } | null>(filePath, null);
  const memories: Record<string, MemoryEntry> = {};
  if (Array.isArray(loaded?.memories)) {
    for (const raw of loaded.memories) {
      const entry = normalizeEntry(raw);
      if (entry) memories[entry.id] = entry;
    }
  }

  const save = (): void => {
    writeJsonAtomic0600(filePath, {
      version: 20260901,
      memories: Object.values(memories).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    });
  };

  return {
    list(filter = {}): readonly MemoryEntry[] {
      const q = filter.q?.trim().toLowerCase() ?? '';
      return Object.values(memories)
        .filter((entry) => (filter.scope ? entry.scope === filter.scope : true))
        .filter((entry) => {
          if (q.length === 0) return true;
          return (
            entry.title.toLowerCase().includes(q) ||
            entry.content.toLowerCase().includes(q) ||
            entry.tags.some((tag) => tag.toLowerCase().includes(q)) ||
            (entry.scopeTarget ?? '').toLowerCase().includes(q)
          );
        })
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map((entry) => ({ ...entry, tags: [...entry.tags] }));
    },

    get(id: string): MemoryEntry | null {
      const entry = memories[id];
      return entry ? { ...entry, tags: [...entry.tags] } : null;
    },

    create(input): MemoryEntry {
      const now = new Date().toISOString();
      const entry: MemoryEntry = {
        id: `mem-${randomUUID()}`,
        title: input.title,
        content: input.content,
        scope: input.scope,
        scopeTarget:
          typeof input.scopeTarget === 'string' && input.scopeTarget.trim().length > 0
            ? input.scopeTarget.trim()
            : null,
        tags: [...(input.tags ?? [])],
        createdAt: now,
        updatedAt: now
      };
      memories[entry.id] = entry;
      save();
      return { ...entry, tags: [...entry.tags] };
    },

    update(id, patch): MemoryEntry | null {
      const existing = memories[id];
      if (!existing) return null;
      const next: MemoryEntry = {
        ...existing,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.content !== undefined ? { content: patch.content } : {}),
        ...(patch.scope !== undefined ? { scope: patch.scope } : {}),
        ...(patch.scopeTarget !== undefined
          ? {
              scopeTarget:
                typeof patch.scopeTarget === 'string' && patch.scopeTarget.trim().length > 0
                  ? patch.scopeTarget.trim()
                  : null
            }
          : {}),
        ...(patch.tags !== undefined ? { tags: [...patch.tags] } : {}),
        updatedAt: new Date().toISOString()
      };
      memories[id] = next;
      save();
      return { ...next, tags: [...next.tags] };
    },

    remove(id: string): boolean {
      if (!Object.hasOwn(memories, id)) return false;
      delete memories[id];
      save();
      return true;
    },

    filePath(): string {
      return filePath;
    }
  };
}

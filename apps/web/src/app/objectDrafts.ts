/**
 * In-memory, non-secret drafts. A draft belongs to one object sub-surface
 * (for example `role:<id>:settings`). Nothing here is persisted to storage;
 * browser reload draft persistence is explicitly out of scope for W07.
 */
const drafts = new Map<string, unknown>();
const editVersions = new Map<string, number>();

export function draftKey(kind: string, id: string, surface: string): string {
  return `${kind}:${id}:${surface}`;
}

export function objectPrefix(kind: string, id: string): string {
  return `${kind}:${id}:`;
}

export function readDraft<T>(key: string): T | undefined {
  return drafts.get(key) as T | undefined;
}

export function writeDraft(key: string, value: unknown): void {
  drafts.set(key, value);
}

export function clearDraft(key: string): void {
  drafts.delete(key);
}

export function clearObjectDrafts(kind: string, id: string): void {
  const prefix = objectPrefix(kind, id);
  for (const key of drafts.keys()) {
    if (key.startsWith(prefix)) drafts.delete(key);
  }
}

export function hasObjectDrafts(kind: string, id: string): boolean {
  const prefix = objectPrefix(kind, id);
  for (const key of drafts.keys()) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

export function hasAnyDrafts(): boolean {
  return drafts.size > 0;
}

export function clearAllDrafts(): void {
  drafts.clear();
  editVersions.clear();
}

export function objectEditVersion(key: string): number {
  return editVersions.get(key) ?? 0;
}

export function bumpObjectEditVersion(key: string): number {
  const next = objectEditVersion(key) + 1;
  editVersions.set(key, next);
  return next;
}

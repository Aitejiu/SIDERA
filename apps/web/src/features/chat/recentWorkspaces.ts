const RECENT_WORKSPACES_KEY = 'sidera.recent-workspaces.v1';
const MAX_STORED = 6;
const MAX_VISIBLE = 5;

function normalizeWorkspacePath(rawPath: string | undefined): string | null {
  if (rawPath === undefined) return null;
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith('/')) return null;
  const withoutTrailing = trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed;
  return withoutTrailing === '' ? '/' : withoutTrailing;
}

function readStored(): string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_WORKSPACES_KEY);
    if (raw === null) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const roots: string[] = [];
    for (const item of parsed) {
      if (typeof item !== 'string') continue;
      const normalized = normalizeWorkspacePath(item);
      if (normalized === null || seen.has(normalized)) continue;
      seen.add(normalized);
      roots.push(normalized);
      if (roots.length >= MAX_STORED) break;
    }
    return roots;
  } catch {
    return [];
  }
}

export function readRecentWorkspaces(): readonly string[] {
  return readStored();
}

export function recordRecentWorkspace(directory: string): void {
  const normalized = normalizeWorkspacePath(directory);
  if (normalized === null) return;
  try {
    const next = [normalized, ...readStored().filter((item) => item !== normalized)].slice(
      0,
      MAX_STORED
    );
    window.localStorage.setItem(RECENT_WORKSPACES_KEY, JSON.stringify(next));
  } catch {
    // Private browsing or a full quota must not break directory selection.
  }
}

export function mergeRecentWorkspaces(
  stored: readonly string[],
  chats: readonly { readonly directory?: string }[],
  limit = MAX_VISIBLE
): readonly string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  const append = (raw: string | undefined) => {
    const normalized = normalizeWorkspacePath(raw);
    if (normalized === null || seen.has(normalized)) return;
    seen.add(normalized);
    merged.push(normalized);
  };
  for (const directory of stored) append(directory);
  for (const chat of chats) append(chat.directory);
  return merged.slice(0, Math.max(0, limit));
}

export function expandHomeInput(
  rawPath: string,
  homeDirectory?: string | null
): string {
  const trimmed = rawPath.trim();
  if (
    homeDirectory === undefined ||
    homeDirectory === null ||
    !homeDirectory.startsWith('/')
  ) {
    return trimmed;
  }
  const home = homeDirectory.replace(/\/+$/, '') || '/';
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/')) return `${home}/${trimmed.slice(2)}`;
  return trimmed;
}

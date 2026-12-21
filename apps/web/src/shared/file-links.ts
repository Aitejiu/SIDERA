export interface ParsedFileReference {
  readonly rawPath: string;
  readonly lineStart?: number;
  readonly lineEnd?: number;
  readonly isFileUri: boolean;
}

export interface ResolvedWorkspaceFile {
  readonly path: string;
  readonly lineStart?: number;
  readonly lineEnd?: number;
}

function parsePositiveInt(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function parseFileReference(raw: string): ParsedFileReference | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  let target = trimmed;
  let lineStart: number | undefined;
  let lineEnd: number | undefined;
  const isFileUri = /^file:\/\//i.test(target);
  if (isFileUri) {
    try {
      const url = new URL(target);
      target = decodeURIComponent(url.pathname);
      const fragment = url.hash.replace(/^#/, '');
      if (fragment.length > 0) {
        const match = /^L(\d+)(?:-L?(\d+))?$/i.exec(fragment);
        if (match) {
          lineStart = parsePositiveInt(match[1]);
          lineEnd = parsePositiveInt(match[2]) ?? lineStart;
        }
      }
    } catch {
      return null;
    }
  } else {
    const hashMatch = /^(.*)#L(\d+)(?:-L?(\d+))?$/i.exec(target);
    if (hashMatch) {
      target = hashMatch[1] ?? target;
      lineStart = parsePositiveInt(hashMatch[2]);
      lineEnd = parsePositiveInt(hashMatch[3]) ?? lineStart;
    }
  }
  if (lineStart === undefined) {
    const colonMatch = /^(.*):(\d+)(?:-(\d+))?$/.exec(target);
    if (colonMatch && !/^[a-z]+:\/\//i.test(target)) {
      target = colonMatch[1] ?? target;
      lineStart = parsePositiveInt(colonMatch[2]);
      lineEnd = parsePositiveInt(colonMatch[3]) ?? lineStart;
    }
  }
  const rawPath = target.trim();
  if (rawPath.length === 0 || rawPath.includes('\0')) return null;
  if (!isFileUri && rawPath.includes('\n')) return null;
  return {
    rawPath,
    ...(lineStart !== undefined ? { lineStart } : {}),
    ...(lineEnd !== undefined ? { lineEnd } : {}),
    isFileUri
  };
}

function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+/g, '/');
}

function stripPrefix(value: string, prefix: string): string | null {
  const a = normalizeSlashes(value);
  const b = normalizeSlashes(prefix).replace(/\/$/, '');
  if (b.length === 0) return null;
  if (a === b) return '';
  if (a.startsWith(`${b}/`)) return a.slice(b.length + 1);
  return null;
}

export function resolveWorkspaceFile(
  raw: string,
  workspaceFiles: readonly string[],
  cwd?: string
): ResolvedWorkspaceFile | null {
  if (workspaceFiles.length === 0) return null;
  const normalizedFiles = workspaceFiles.map((file) => normalizeSlashes(file).replace(/^\.\//, ''));
  const known = new Set(normalizedFiles);
  const parsed = parseFileReference(raw);
  if (!parsed) return null;
  let candidate = normalizeSlashes(parsed.rawPath);
  if (candidate.startsWith('./')) candidate = candidate.slice(2);
  if (candidate.startsWith('/')) {
    if (cwd) {
      const relative = stripPrefix(candidate, cwd);
      if (relative !== null) candidate = relative;
    }
    if (candidate.startsWith('/') && !known.has(candidate)) {
      const segments = candidate.split('/').filter(Boolean);
      const suffixMatches = normalizedFiles.filter((file) =>
        candidate.endsWith(`/${file}`) || segments.join('/').endsWith(file)
      );
      if (suffixMatches.length === 1) {
        candidate = suffixMatches[0]!;
      } else {
        return null;
      }
    }
  }
  let resolved: string | null = null;
  if (known.has(candidate)) {
    resolved = candidate;
  } else if (!parsed.isFileUri && !parsed.rawPath.includes('/')) {
    const baseMatches = normalizedFiles.filter((file) => {
      const basename = file.split('/').pop() ?? file;
      return basename === candidate;
    });
    if (baseMatches.length === 1) resolved = baseMatches[0]!;
  } else {
    const suffixMatches = normalizedFiles.filter((file) => file.endsWith(`/${candidate}`));
    if (suffixMatches.length === 1) resolved = suffixMatches[0]!;
  }
  if (resolved === null) return null;
  return {
    path: resolved,
    ...(parsed.lineStart !== undefined ? { lineStart: parsed.lineStart } : {}),
    ...(parsed.lineEnd !== undefined ? { lineEnd: parsed.lineEnd } : {})
  };
}

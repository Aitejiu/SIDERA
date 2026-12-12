import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Clipboard, Code2, FileText, FolderOpen } from 'lucide-react';

import { chatApi } from '../../shared/api/client.js';
import { isTopOverlay, pushOverlay, removeOverlay } from '../../shared/ui/overlayStack.js';
import { useContainedPopoverStyle } from './useContainedPopoverStyle.js';
import { highlightFindString, useThreadFindQuery } from './ThreadFindBar.js';

export interface WorkspaceFileTarget {
  readonly relativePath: string;
  readonly lineStart?: number;
  readonly lineEnd?: number;
  readonly displayLabel?: string;
}

export interface WorkspaceFileIndex {
  readonly exactLowerToActual: ReadonlyMap<string, string>;
  readonly byBasenameLower: ReadonlyMap<string, readonly string[]>;
  readonly repoFolderLower: string | null;
  readonly indexedComplete: boolean;
}

const SOURCE_EXTENSIONS =
  /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|md|mdx|css|scss|less|sass|html|py|rs|go|java|kt|kts|swift|c|cc|cpp|h|hpp|cs|rb|php|lua|zig|prisma|graphql|gql|proto|sql|sh|yml|yaml|toml|xml|csv|ini|cfg|conf|env|lock|wasm|ipynb|dart|ex|exs|scala|gradle|plist|properties|txt)$/i;
const IMAGE_EXTENSIONS = /\.(?:png|jpe?g|gif|webp|svg)$/i;
const DOT_CONFIG_FILES = /^\.(?:env|eslintrc|prettierrc)(?:\.[a-z0-9_-]+)*$/i;
const KNOWN_EXTENSIONLESS_FILES = new Set([
  'makefile',
  'dockerfile',
  'containerfile',
  'procfile',
  'gemfile',
  'rakefile',
  'justfile',
  'vagrantfile',
  'brewfile',
  'license',
  'readme',
  'changelog',
  'authors',
  'notice',
  'codeowners',
  '.gitignore',
  '.gitattributes',
  '.editorconfig',
  '.npmrc',
  '.nvmrc',
  '.dockerignore',
  '.eslintignore',
  '.prettierignore'
]);

function normalizeRelativePath(value: string, allowImageExtensions = false): string | null {
  const trimmed = value.trim().replace(/^(?:\.\/)+/, '');
  if (
    trimmed === '' ||
    trimmed.startsWith('/') ||
    /[\s`"'\\\u0000-\u001f]/.test(trimmed)
  ) {
    return null;
  }
  const segments = trimmed.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return null;
  }
  const basename = segments[segments.length - 1] ?? '';
  const fileAllowed =
    SOURCE_EXTENSIONS.test(basename) ||
    (allowImageExtensions && IMAGE_EXTENSIONS.test(basename)) ||
    DOT_CONFIG_FILES.test(basename) ||
    KNOWN_EXTENSIONLESS_FILES.has(basename.toLowerCase());
  if (!fileAllowed) return null;
  return trimmed;
}

function lineSuffix(raw: string): {
  readonly path: string;
  readonly lineStart?: number;
  readonly lineEnd?: number;
} | null {
  const match = /^(.*?)(?::(\d+)(?:-(\d+))?|#L(\d+)(?:-L(\d+))?)$/.exec(raw.trim());
  if (match === null) {
    return { path: raw.trim() };
  }
  const path = match[1] ?? '';
  const start = Number(match[2] ?? match[4]);
  const end = Number(match[3] ?? match[5] ?? start);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
    return null;
  }
  return { path, lineStart: start, lineEnd: end };
}

export function parseWorkspaceFileReference(
  raw: string,
  chatDirectory?: string,
  allowImageExtensions = false
): WorkspaceFileTarget | null {
  const trimmed = raw.trim();
  if (trimmed === '' || /^(?:https?:\/\/|data:|javascript:|mailto:|\/\/)/i.test(trimmed)) {
    return null;
  }
  let candidate = trimmed;
  if (candidate.startsWith('file://')) {
    if (chatDirectory === undefined) return null;
    try {
      const url = new URL(candidate);
      const absolute = decodeURIComponent(url.pathname);
      const root = chatDirectory.replace(/\/+$/, '');
      if (!absolute.startsWith(`${root}/`)) return null;
      candidate = `${absolute.slice(root.length + 1)}${url.hash}`;
    } catch {
      return null;
    }
  } else if (candidate.startsWith('/')) {
    if (chatDirectory === undefined) return null;
    const root = chatDirectory.replace(/\/+$/, '');
    if (root === '' || !candidate.startsWith(`${root}/`)) return null;
    candidate = candidate.slice(root.length + 1);
  }
  const parsed = lineSuffix(candidate);
  if (parsed === null) return null;
  const relativePath = normalizeRelativePath(parsed.path, allowImageExtensions);
  if (relativePath === null) return null;
  return {
    relativePath,
    ...(parsed.lineStart === undefined
      ? {}
      : { lineStart: parsed.lineStart, lineEnd: parsed.lineEnd })
  };
}

export function fileLabel(target: WorkspaceFileTarget): string {
  if (target.lineStart === undefined) return target.relativePath;
  return target.lineEnd === undefined || target.lineEnd === target.lineStart
    ? `${target.relativePath}:${target.lineStart}`
    : `${target.relativePath}:${target.lineStart}-${target.lineEnd}`;
}

function repoFolderLowerFor(chatDirectory: string | undefined): string | null {
  if (chatDirectory === undefined) return null;
  const trimmedDir = chatDirectory.replace(/\/+$/, '');
  const sep = trimmedDir.lastIndexOf('/');
  const folder = sep >= 0 ? trimmedDir.slice(sep + 1) : trimmedDir;
  return folder === '' ? null : folder.toLowerCase();
}

export function buildWorkspaceFileIndex(
  candidates: readonly { readonly path: string }[],
  chatDirectory: string | undefined,
  indexedComplete: boolean
): WorkspaceFileIndex {
  const exactLowerToActual = new Map<string, string>();
  const byBasenameBuckets = new Map<string, string[]>();
  const seenPaths = new Set<string>();

  for (const candidate of candidates) {
    const relPath = candidate.path;
    if (!relPath || seenPaths.has(relPath)) continue;
    seenPaths.add(relPath);
    const lower = relPath.toLowerCase();
    if (!exactLowerToActual.has(lower)) {
      exactLowerToActual.set(lower, relPath);
    }
    const slash = relPath.lastIndexOf('/');
    const baseLower = (slash >= 0 ? relPath.slice(slash + 1) : relPath).toLowerCase();
    const bucket = byBasenameBuckets.get(baseLower);
    if (bucket !== undefined) {
      bucket.push(relPath);
    } else {
      byBasenameBuckets.set(baseLower, [relPath]);
    }
  }

  for (const bucket of byBasenameBuckets.values()) {
    bucket.sort((left, right) => {
      const depthDiff = left.split('/').length - right.split('/').length;
      if (depthDiff !== 0) return depthDiff;
      return left.localeCompare(right);
    });
  }

  const repoFolderLower = repoFolderLowerFor(chatDirectory);

  return {
    exactLowerToActual,
    byBasenameLower: byBasenameBuckets,
    repoFolderLower,
    indexedComplete
  };
}

function targetNeedsIndexResolution(
  target: WorkspaceFileTarget | null,
  repoFolderLower: string | null
): boolean {
  if (target === null) return false;
  const rel = target.relativePath;
  if (!rel.includes('/')) return true;
  return repoFolderLower !== null && rel.toLowerCase().startsWith(`${repoFolderLower}/`);
}

/**
 * Scan assistant markdown prose (excluding fenced code blocks) to determine
 * whether background workspace tree indexing is needed to resolve bare or
 * repo-prefixed inline file references.
 */
export function hasPendingWorkspaceFileCandidate(
  source: string,
  chatDirectory: string | undefined
): boolean {
  if (chatDirectory === undefined || source.trim() === '') return false;
  const repoFolderLower = repoFolderLowerFor(chatDirectory);
  const withoutFences = source.replace(
    /(?:^|\n)[ \t]*(?:```|~~~)[^\n]*(?:\n[\s\S]*?(?:\n[ \t]*(?:```|~~~)[^\n]*(?=\n|$)|$))?/g,
    '\n'
  );
  for (const match of withoutFences.matchAll(/`([^`\r\n]+)`/g)) {
    const raw = match[1];
    if (
      raw !== undefined &&
      targetNeedsIndexResolution(parseWorkspaceFileReference(raw, chatDirectory), repoFolderLower)
    ) {
      return true;
    }
  }
  for (const match of withoutFences.matchAll(
    /\[[^\]\r\n]*\]\((<[^>\r\n]+>|[^)\s\r\n]+)(?:\s+["'][^"']*["'])?\)/g
  )) {
    const rawDest = match[1];
    if (rawDest === undefined) continue;
    const dest =
      rawDest.startsWith('<') && rawDest.endsWith('>') ? rawDest.slice(1, -1) : rawDest;
    if (
      targetNeedsIndexResolution(parseWorkspaceFileReference(dest, chatDirectory), repoFolderLower)
    ) {
      return true;
    }
  }
  return false;
}

export function resolveWorkspaceFileTarget(
  target: WorkspaceFileTarget | null,
  fileIndex?: WorkspaceFileIndex
): WorkspaceFileTarget | null {
  if (target === null) return null;
  if (fileIndex === undefined) return target;
  const rel = target.relativePath;
  const relLower = rel.toLowerCase();

  const exact = fileIndex.exactLowerToActual.get(relLower);
  if (exact !== undefined) {
    return exact === rel ? target : { ...target, relativePath: exact };
  }

  if (
    fileIndex.repoFolderLower !== null &&
    relLower.startsWith(`${fileIndex.repoFolderLower}/`)
  ) {
    const innerLower = relLower.slice(fileIndex.repoFolderLower.length + 1);
    const strippedExact = fileIndex.exactLowerToActual.get(innerLower);
    if (strippedExact !== undefined) {
      return { ...target, relativePath: strippedExact };
    }
  }

  if (!rel.includes('/')) {
    const matches = fileIndex.byBasenameLower.get(relLower);
    if (matches !== undefined && matches.length > 0) {
      const preferred =
        matches.find((candidate) => {
          const slash = candidate.lastIndexOf('/');
          return (slash >= 0 ? candidate.slice(slash + 1) : candidate) === rel;
        }) ?? matches[0]!;
      return {
        ...target,
        relativePath: preferred,
        ...(preferred === rel ? {} : { displayLabel: fileLabel(target) })
      };
    }
    if (fileIndex.indexedComplete) {
      return null;
    }
  }

  return target;
}

export interface MarkdownFileLinkProps {
  readonly target: WorkspaceFileTarget;
  readonly chatId?: string;
  readonly chatDirectory?: string;
  readonly onOpenWorkspaceFile?: (target: WorkspaceFileTarget) => void;
  readonly className?: string;
}

export function MarkdownFileLink({
  target,
  chatId,
  chatDirectory,
  onOpenWorkspaceFile,
  className
}: MarkdownFileLinkProps) {
  const query = useThreadFindQuery();
  const [menuOpen, setMenuOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const tokenRef = useRef<symbol>(Symbol('markdown-file-menu'));
  const onReturnFocusRef = useRef<() => void>(() => undefined);
  onReturnFocusRef.current = () => triggerRef.current?.focus();
  const popoverStyle = useContainedPopoverStyle(triggerRef, menuOpen, 244, 'start', 'auto', 'fixed');
  const fullPath =
    chatDirectory === undefined
      ? target.relativePath
      : `${chatDirectory.replace(/\/+$/, '')}/${target.relativePath}`;

  useEffect(() => {
    if (!menuOpen) return;
    pushOverlay(tokenRef.current);
    const handlePointerDown = (event: PointerEvent) => {
      const node = event.target as Node | null;
      if (node === null) return;
      if (menuRef.current?.contains(node) || triggerRef.current?.contains(node)) return;
      setMenuOpen(false);
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || !isTopOverlay(tokenRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      setMenuOpen(false);
      onReturnFocusRef.current();
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      removeOverlay(tokenRef.current);
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [menuOpen]);

  const openExternal = async () => {
    if (chatId === undefined) return;
    setMenuOpen(false);
    try {
      await chatApi.openLocalWorkspaceTarget(chatId, {
        relativePath: target.relativePath,
        ...(target.lineStart === undefined ? {} : { line: target.lineStart })
      });
      setNotice('已在外部编辑器打开');
    } catch {
      setNotice('外部打开失败');
    }
  };

  const copy = async (value: string, label: string) => {
    setMenuOpen(false);
    try {
      await navigator.clipboard.writeText(value);
      setNotice(`已复制${label}`);
    } catch {
      setNotice('复制失败');
    }
  };

  const displayText = target.displayLabel ?? fileLabel(target);

  return (
    <span className="chat-file-link-wrap">
      <button
        ref={triggerRef}
        type="button"
        className={`chat-file-chip${className === undefined ? '' : ` ${className}`}`}
        title={fileLabel(target)}
        onClick={() => onOpenWorkspaceFile?.(target)}
        onContextMenu={(event) => {
          event.preventDefault();
          setMenuOpen(true);
        }}
      >
        <FileText size={12} aria-hidden="true" />
        <span>{highlightFindString(displayText, query, target.relativePath)}</span>
      </button>
      {menuOpen && typeof document !== 'undefined' ? createPortal(
        <div
          ref={menuRef}
          className="composer-popover chat-file-menu"
          role="menu"
          aria-label="文件操作"
          style={popoverStyle}
          onKeyDown={(event) => {
            const items = [
              ...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])
            ];
            const current = items.indexOf(document.activeElement as HTMLElement);
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              items[(current + 1 + items.length) % items.length]?.focus();
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              items[(current - 1 + items.length) % items.length]?.focus();
            }
          }}
        >
          <button
            type="button"
            role="menuitem"
            autoFocus
            onClick={() => void openExternal()}
          >
            <Code2 size={13} aria-hidden="true" />
            在外部编辑器打开
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => void copy(target.relativePath, '相对路径')}
          >
            <Clipboard size={13} aria-hidden="true" />
            复制相对路径
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => void copy(fullPath, '完整路径')}
          >
            <FolderOpen size={13} aria-hidden="true" />
            复制完整路径
          </button>
        </div>,
        document.body
      ) : null}
      {notice !== null ? (
        <span className="chat-file-link__notice" role="status">
          {notice}
        </span>
      ) : null}
    </span>
  );
}

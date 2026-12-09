import type { ResourceEncoding, ResourceSourceFile } from '../chat/types.js';

export interface RawPackageFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface DraftPackageFile extends ResourceSourceFile {
  readonly size: number;
  readonly editable: boolean;
}

export interface SkillPackageDraft {
  readonly files: readonly DraftPackageFile[];
  readonly activePath: string;
  readonly baseRevision: number;
  readonly dirty: true;
  readonly lastError?: string;
}

export type PackageTreeNode =
  | {
      readonly type: 'directory';
      readonly name: string;
      readonly path: string;
      readonly children: readonly PackageTreeNode[];
    }
  | {
      readonly type: 'file';
      readonly name: string;
      readonly path: string;
      readonly fileIndex: number;
      readonly file: DraftPackageFile;
    };

function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (value.includes('\u0000')) return null;
    return value;
  } catch {
    return null;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

function commonRoot(paths: readonly string[]): string | null {
  const first = paths[0]?.split('/')[0];
  if (first === undefined || first === '') return null;
  return paths.every((path) => {
    const segments = path.split('/');
    return segments.length > 1 && segments[0] === first;
  })
    ? first
    : null;
}

/**
 * Converts selected files into the server ABI's file array. It preserves the
 * relative tree and only chooses UTF-8 for bytes that decode strictly without
 * NUL; every other byte stays as base64. Path and package validation remain
 * server-owned.
 */
export function normalizePackageFiles(raw: readonly RawPackageFile[]): DraftPackageFile[] {
  const root = commonRoot(raw.map((item) => item.path));
  const files = raw.map(({ path, bytes }) => {
    const relative = root === null ? path : path.split('/').slice(1).join('/');
    const text = decodeUtf8(bytes);
    return {
      path: relative,
      encoding: (text === null ? 'base64' : 'utf8') as ResourceEncoding,
      content: text ?? bytesToBase64(bytes),
      size: bytes.byteLength,
      editable: text !== null
    } satisfies DraftPackageFile;
  });
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return files;
}

export async function readDirectorySelection(files: FileList): Promise<DraftPackageFile[]> {
  const raw: RawPackageFile[] = [];
  for (const file of Array.from(files)) {
    const relative = (file as File & { readonly webkitRelativePath?: string }).webkitRelativePath;
    raw.push({
      path: relative === undefined || relative === '' ? file.name : relative,
      bytes: new Uint8Array(await file.arrayBuffer())
    });
  }
  return normalizePackageFiles(raw);
}

export function templateSkillMd(
  displayName: string,
  description: string,
  fallbackSlug = 'new-skill'
): string {
  const slug =
    displayName
      .trim()
      .toLocaleLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || fallbackSlug;
  const summary = description.trim() || '本地 Skill 包。';
  const title = displayName.trim() || 'New Skill';
  return `---\nname: ${slug}\ndescription: ${JSON.stringify(summary)}\n---\n\n# ${title}\n\n在这里写 Skill 指令。\n`;
}

function compareNodes(left: PackageTreeNode, right: PackageTreeNode): number {
  if (left.type === 'file' && left.path === 'SKILL.md') return -1;
  if (right.type === 'file' && right.path === 'SKILL.md') return 1;
  if (left.type !== right.type) return left.type === 'directory' ? -1 : 1;
  return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
}

export function buildPackageTree(files: readonly DraftPackageFile[]): readonly PackageTreeNode[] {
  interface MutableDirectory {
    readonly name: string;
    readonly path: string;
    readonly directories: Map<string, MutableDirectory>;
    readonly files: PackageTreeNode[];
  }
  const root: MutableDirectory = { name: '', path: '', directories: new Map(), files: [] };
  files.forEach((file, fileIndex) => {
    const segments = file.path.split('/');
    let directory = root;
    for (const segment of segments.slice(0, -1)) {
      const existing = directory.directories.get(segment);
      if (existing !== undefined) {
        directory = existing;
        continue;
      }
      const next: MutableDirectory = {
        name: segment,
        path: directory.path === '' ? segment : `${directory.path}/${segment}`,
        directories: new Map(),
        files: []
      };
      directory.directories.set(segment, next);
      directory = next;
    }
    directory.files.push({
      type: 'file',
      name: segments[segments.length - 1] ?? file.path,
      path: file.path,
      fileIndex,
      file
    });
  });
  const materialize = (directory: MutableDirectory): PackageTreeNode[] => [
    ...directory.files.sort(compareNodes),
    ...[...directory.directories.values()]
      .sort((left, right) =>
        left.path < right.path ? -1 : left.path > right.path ? 1 : 0
      )
      .map((child) => ({
        type: 'directory' as const,
        name: child.name,
        path: child.path,
        children: materialize(child)
      }))
  ];
  return materialize(root).sort(compareNodes);
}

export function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value % 1024 === 0 ? 0 : 1)} KiB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
}

const SOURCE_DOT_LABELS: Readonly<Record<string, string>> = {
  '.agents': '~/.agents',
  '.claude': '~/.claude',
  '.codex': '~/.codex',
  '.gemini': '~/.gemini'
};

const SOURCE_SHORT_LABELS: Readonly<Record<string, string>> = {
  agents: '~/.agents',
  claude: '~/.claude',
  codex: '~/.codex',
  gemini: '~/.gemini',
  'local-directory': '本地目录'
};

/**
 * The catalog-owned host-skill DTO exposes short source labels
 * (`agents`, `claude`, `codex`, `gemini`) and never absolute host paths.
 * Diagnostics and older tests may still supply a path; both forms map to the
 * same user-facing label. Unknown sources keep the previous parent-directory
 * fallback so injected source names remain readable.
 */
export function formatSkillSourceLabel(source: string): string {
  const parts = source.split(/[\\/]+/).filter((part) => part !== '');
  for (const part of parts) {
    const label = SOURCE_DOT_LABELS[part];
    if (label !== undefined) return label;
  }
  const single = parts[0]?.toLocaleLowerCase();
  if (parts.length === 1 && single !== undefined && SOURCE_SHORT_LABELS[single] !== undefined) {
    return SOURCE_SHORT_LABELS[single]!;
  }
  return parts.length > 1 ? parts[parts.length - 2]! : source;
}

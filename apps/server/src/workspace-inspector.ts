import { execFile } from 'node:child_process';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import type { ChatService } from '@workbench/chat';

const execFileAsync = promisify(execFile);

const MAX_CHANGED_FILES = 200;
const MAX_TREE_ENTRIES = 500;
const GIT_COMMAND_TIMEOUT_MS = 2_500;
const GIT_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const LSTAT_CONCURRENCY = 64;

const HEAVY_DIRECTORY_NAMES = new Set([
  'node_modules',
  'dist',
  'build',
  '.next',
  'coverage',
  '.turbo',
  'target'
]);

const SAFE_GIT_ENV_KEYS = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'SYSTEMROOT'
] as const;

export interface ChatWorkspaceGitDirtySummary {
  readonly modified: number;
  readonly added: number;
  readonly deleted: number;
  readonly renamed: number;
  readonly untracked: number;
  readonly conflicted: number;
  readonly total: number;
}

export type ChatWorkspaceGitFileStatus =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'untracked'
  | 'conflicted';

export interface ChatWorkspaceChangedFile {
  /** Relative path from `workspaceDirectory` using POSIX `/` separators. */
  readonly path: string;
  readonly status: ChatWorkspaceGitFileStatus;
  readonly staged: boolean;
  readonly unstaged: boolean;
  readonly originalPath?: string;
}

export interface ChatWorkspaceGitInfo {
  readonly branch: string | null;
  readonly detached: boolean;
  readonly headShortSha: string | null;
  readonly ahead: number;
  readonly behind: number;
  /** Canonical root of the current checkout / worktree (`--show-toplevel`). */
  readonly worktreeRoot: string;
  /** Canonical root of the primary repository (shared across linked worktrees for Stage 2 TWUX). */
  readonly repoRoot: string;
  /** True when `gitDir` and `gitCommonDir` resolve to different directories. */
  readonly isWorktree: boolean;
  readonly dirtySummary: ChatWorkspaceGitDirtySummary;
  readonly changedFiles: readonly ChatWorkspaceChangedFile[];
  readonly changedFilesTruncated: boolean;
}

export interface ChatWorkspaceSummary {
  readonly chatId: string;
  readonly status: 'ready' | 'no_directory' | 'unauthorized' | 'unavailable';
  readonly reasonCode?:
    | 'project_not_authorized'
    | 'directory_missing'
    | 'not_a_directory'
    | 'filesystem_root_refused';
  readonly workspaceDirectory: string | null;
  readonly directoryName: string | null;
  readonly projectContextAuthorized: boolean;
  readonly isGitRepo: boolean;
  readonly git: ChatWorkspaceGitInfo | null;
}

export interface ChatWorkspaceTreeEntry {
  readonly name: string;
  /** Relative path from `workspaceDirectory` using POSIX `/` separators. */
  readonly path: string;
  readonly kind: 'directory' | 'file' | 'symlink' | 'other';
  readonly sizeBytes: number | null;
  readonly expandable: boolean;
  /** True for heavy build/dependency folders (`node_modules`, `dist`, `build`, `.next`, `coverage`, `.turbo`, `target`). */
  readonly ignoredOrHeavy: boolean;
  /** True only when `kind === 'file'` and `projectContextAuthorized === true`. */
  readonly referenceable: boolean;
}

export interface ChatWorkspaceTreeResult {
  readonly chatId: string;
  readonly status: 'ready' | 'no_directory';
  readonly relativePath: string;
  readonly entries: readonly ChatWorkspaceTreeEntry[];
  readonly totalEntries: number;
  readonly truncated: boolean;
}

export class WorkspaceInspectorError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'WorkspaceInspectorError';
    this.status = status;
    this.code = code;
  }
}

export type ChatWorkspaceServicePort = Pick<ChatService, 'read' | 'projectContext'>;

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function directoryDisplayName(directory: string): string {
  return path.basename(directory) || directory;
}

type WorkspaceRootResolution =
  | { readonly ok: true; readonly canonicalRoot: string }
  | {
      readonly ok: false;
      readonly reasonCode: 'directory_missing' | 'not_a_directory' | 'filesystem_root_refused';
      readonly message: string;
    };

async function resolveWorkspaceRoot(directory: string): Promise<WorkspaceRootResolution> {
  let entryStat;
  try {
    entryStat = await lstat(directory);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') {
      return {
        ok: false,
        reasonCode: 'directory_missing',
        message: 'Chat workspace directory does not exist.'
      };
    }
    if (code === 'ENOTDIR' || code === 'ELOOP') {
      return {
        ok: false,
        reasonCode: 'not_a_directory',
        message: 'Chat workspace path is not a directory.'
      };
    }
    throw error;
  }

  if (!entryStat.isDirectory() && !entryStat.isSymbolicLink()) {
    return {
      ok: false,
      reasonCode: 'not_a_directory',
      message: 'Chat workspace path is not a directory.'
    };
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(directory);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') {
      return {
        ok: false,
        reasonCode: 'directory_missing',
        message: 'Chat workspace directory does not exist.'
      };
    }
    if (code === 'ENOTDIR' || code === 'ELOOP') {
      return {
        ok: false,
        reasonCode: 'not_a_directory',
        message: 'Chat workspace path is not a directory.'
      };
    }
    throw error;
  }

  let canonicalStat;
  try {
    canonicalStat = await stat(canonicalRoot);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') {
      return {
        ok: false,
        reasonCode: 'directory_missing',
        message: 'Chat workspace directory does not exist.'
      };
    }
    if (code === 'ENOTDIR') {
      return {
        ok: false,
        reasonCode: 'not_a_directory',
        message: 'Chat workspace path is not a directory.'
      };
    }
    throw error;
  }

  if (!canonicalStat.isDirectory()) {
    return {
      ok: false,
      reasonCode: 'not_a_directory',
      message: 'Chat workspace path is not a directory.'
    };
  }

  if (path.dirname(canonicalRoot) === canonicalRoot) {
    return {
      ok: false,
      reasonCode: 'filesystem_root_refused',
      message: 'Inspecting the filesystem root is not allowed.'
    };
  }

  return { ok: true, canonicalRoot };
}

function buildSanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0'
  };
  for (const key of SAFE_GIT_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

async function runGit(cwd: string, args: readonly string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      env: buildSanitizedGitEnv(),
      timeout: GIT_COMMAND_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      windowsHide: true,
      encoding: 'utf8'
    });
    return stdout;
  } catch {
    return null;
  }
}

function extractPorcelainPath(record: string, fieldsBeforePath: number): string | null {
  const parts = record.split(' ');
  if (parts.length <= fieldsBeforePath) return null;
  const filePath = parts.slice(fieldsBeforePath).join(' ');
  return filePath.length > 0 ? filePath : null;
}

function classifyGitStatus(recordType: string, xy: string): ChatWorkspaceGitFileStatus {
  if (recordType === 'u') return 'conflicted';
  if (recordType === '?') return 'untracked';
  const x = xy[0] ?? '.';
  const y = xy[1] ?? '.';
  if (x === 'U' || y === 'U' || xy === 'AA' || xy === 'DD') return 'conflicted';
  if (recordType === '2' || x === 'R' || y === 'R') return 'renamed';
  if (x === 'A' || y === 'A') return 'added';
  if (x === 'D' || y === 'D') return 'deleted';
  return 'modified';
}

function parsePorcelainV2Status(
  statusStdout: string,
  worktreeRoot: string,
  canonicalRoot: string,
  repoRoot: string,
  isWorktree: boolean
): ChatWorkspaceGitInfo | null {
  const relativeToWorktree = path.relative(worktreeRoot, canonicalRoot);
  if (
    relativeToWorktree === '..' ||
    relativeToWorktree.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeToWorktree)
  ) {
    return null;
  }
  const workspaceSubdirPosix =
    relativeToWorktree === '' ? '' : relativeToWorktree.split(path.sep).join('/');
  const workspaceSubdirPrefix = workspaceSubdirPosix === '' ? '' : `${workspaceSubdirPosix}/`;

  const toWorkspaceRelative = (worktreeRelPath: string): string | undefined => {
    const normalized = worktreeRelPath.replaceAll('\\', '/');
    if (workspaceSubdirPrefix === '') return normalized;
    if (!normalized.startsWith(workspaceSubdirPrefix)) return undefined;
    const rel = normalized.slice(workspaceSubdirPrefix.length);
    return rel.length > 0 ? rel : undefined;
  };

  let branch: string | null = null;
  let detached = false;
  let headShortSha: string | null = null;
  let ahead = 0;
  let behind = 0;

  let modified = 0;
  let added = 0;
  let deleted = 0;
  let renamed = 0;
  let untracked = 0;
  let conflicted = 0;
  let total = 0;
  const changedFiles: ChatWorkspaceChangedFile[] = [];

  const recordChange = (
    relPath: string,
    status: ChatWorkspaceGitFileStatus,
    xy: string,
    originalPath?: string
  ): void => {
    total += 1;
    switch (status) {
      case 'modified':
        modified += 1;
        break;
      case 'added':
        added += 1;
        break;
      case 'deleted':
        deleted += 1;
        break;
      case 'renamed':
        renamed += 1;
        break;
      case 'untracked':
        untracked += 1;
        break;
      case 'conflicted':
        conflicted += 1;
        break;
    }
    if (changedFiles.length < MAX_CHANGED_FILES) {
      const x = xy[0] ?? '.';
      const y = xy[1] ?? '.';
      changedFiles.push({
        path: relPath,
        status,
        staged: x !== '.' && x !== '?',
        unstaged: y !== '.' && y !== '?',
        ...(originalPath === undefined ? {} : { originalPath })
      });
    }
  };

  const tokens = statusStdout.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const record = tokens[i]!;
    if (record.length === 0) continue;

    if (record.startsWith('# branch.oid ')) {
      const oid = record.slice('# branch.oid '.length).trim();
      headShortSha = oid === '(initial)' || oid.length === 0 ? null : oid.slice(0, 8);
      continue;
    }
    if (record.startsWith('# branch.head ')) {
      const head = record.slice('# branch.head '.length).trim();
      detached = head === '(detached)';
      branch = detached || head === '(unknown)' || head.length === 0 ? null : head;
      continue;
    }
    if (record.startsWith('# branch.ab ')) {
      const match = /^\+(\d+)\s+-(\d+)$/.exec(record.slice('# branch.ab '.length).trim());
      if (match) {
        ahead = Number(match[1]);
        behind = Number(match[2]);
      }
      continue;
    }
    if (record.startsWith('# ')) {
      continue;
    }

    const tag = record[0];
    if (tag === '2') {
      const rawOriginalPath = tokens[i + 1];
      if (rawOriginalPath !== undefined) i += 1;

      const xy = record.slice(2, 4);
      const rawPath = extractPorcelainPath(record, 9);
      if (!rawPath) continue;
      const relPath = toWorkspaceRelative(rawPath);
      if (relPath === undefined) continue;
      const origNormalized =
        rawOriginalPath === undefined ? '' : rawOriginalPath.replaceAll('\\', '/');
      const originalPath =
        origNormalized.length === 0
          ? undefined
          : workspaceSubdirPosix === ''
            ? origNormalized
            : path.posix.relative(workspaceSubdirPosix, origNormalized);
      recordChange(relPath, classifyGitStatus('2', xy), xy, originalPath);
      continue;
    }

    let xy: string;
    let rawPath: string | null;
    if (tag === '1') {
      xy = record.slice(2, 4);
      rawPath = extractPorcelainPath(record, 8);
    } else if (tag === 'u') {
      xy = record.slice(2, 4);
      rawPath = extractPorcelainPath(record, 10);
    } else if (tag === '?') {
      xy = '??';
      rawPath = record.length > 2 ? record.slice(2) : null;
    } else {
      continue;
    }

    if (!rawPath) continue;
    const relPath = toWorkspaceRelative(rawPath);
    if (relPath === undefined) continue;
    recordChange(relPath, classifyGitStatus(tag, xy), xy);
  }

  return {
    branch,
    detached,
    headShortSha,
    ahead,
    behind,
    worktreeRoot,
    repoRoot,
    isWorktree,
    dirtySummary: {
      modified,
      added,
      deleted,
      renamed,
      untracked,
      conflicted,
      total
    },
    changedFiles,
    changedFilesTruncated: total > MAX_CHANGED_FILES
  };
}

async function inspectGitRepository(canonicalRoot: string): Promise<ChatWorkspaceGitInfo | null> {
  const revParseStdout = await runGit(canonicalRoot, [
    '--no-optional-locks',
    'rev-parse',
    '--path-format=absolute',
    '--show-toplevel',
    '--git-dir',
    '--git-common-dir'
  ]);
  if (revParseStdout === null) return null;

  const lines = revParseStdout.replace(/\r?\n$/, '').split(/\r?\n/);
  if (lines.length !== 3 || lines.some((line) => line.length === 0)) return null;
  const [worktreeRootRaw, gitDirRaw, gitCommonDirRaw] = lines as [string, string, string];

  let realWorktreeRoot: string;
  let realGitDir: string;
  let realGitCommonDir: string;
  try {
    [realWorktreeRoot, realGitDir, realGitCommonDir] = await Promise.all([
      realpath(worktreeRootRaw),
      realpath(gitDirRaw),
      realpath(gitCommonDirRaw)
    ]);
  } catch {
    return null;
  }

  const isWorktree = realGitDir !== realGitCommonDir;
  const repoRoot =
    path.basename(realGitCommonDir) === '.git'
      ? path.dirname(realGitCommonDir)
      : realWorktreeRoot;

  const statusStdout = await runGit(canonicalRoot, [
    '--no-optional-locks',
    'status',
    '--porcelain=v2',
    '--branch',
    '-z',
    '-uall'
  ]);
  if (statusStdout === null) return null;

  return parsePorcelainV2Status(
    statusStdout,
    realWorktreeRoot,
    canonicalRoot,
    repoRoot,
    isWorktree
  );
}

export function validateTreeRelativePath(rawPath: string): string {
  if (rawPath === '') return '';
  if (rawPath.startsWith('/') || rawPath.includes('\0') || rawPath.includes('\\')) {
    throw new WorkspaceInspectorError(
      400,
      'workspace_path_invalid',
      "'path' must be a valid relative POSIX directory path within the workspace."
    );
  }
  const segments = rawPath.split('/');
  if (
    segments.some(
      (segment) => segment === '' || segment === '.' || segment === '..' || segment === '.git'
    )
  ) {
    throw new WorkspaceInspectorError(
      400,
      'workspace_path_invalid',
      "'path' must be a valid relative POSIX directory path within the workspace."
    );
  }
  return rawPath;
}

async function resolveSafeTreeDirectory(
  canonicalRoot: string,
  relativePath: string
): Promise<string> {
  if (relativePath === '') return canonicalRoot;

  const segments = relativePath.split('/');
  let currentDir = canonicalRoot;
  for (const segment of segments) {
    currentDir = path.join(currentDir, segment);
    let entryStat;
    try {
      entryStat = await lstat(currentDir);
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT') {
        throw new WorkspaceInspectorError(
          404,
          'workspace_path_not_found',
          'Requested workspace directory does not exist.'
        );
      }
      if (code === 'ENOTDIR') {
        throw new WorkspaceInspectorError(
          400,
          'workspace_not_a_directory',
          'Requested workspace path is not a directory.'
        );
      }
      throw error;
    }

    if (entryStat.isSymbolicLink()) {
      throw new WorkspaceInspectorError(
        400,
        'workspace_symlink_refused',
        'Symbolic links cannot be traversed in workspace tree inspection.'
      );
    }
    if (!entryStat.isDirectory()) {
      throw new WorkspaceInspectorError(
        400,
        'workspace_not_a_directory',
        'Requested workspace path is not a directory.'
      );
    }
  }

  let resolvedTarget: string;
  try {
    resolvedTarget = await realpath(currentDir);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      throw new WorkspaceInspectorError(
        404,
        'workspace_path_not_found',
        'Requested workspace directory does not exist.'
      );
    }
    throw error;
  }

  if (resolvedTarget !== canonicalRoot && !resolvedTarget.startsWith(`${canonicalRoot}${path.sep}`)) {
    throw new WorkspaceInspectorError(
      400,
      'workspace_symlink_refused',
      'Target directory resolves outside the workspace root.'
    );
  }

  return resolvedTarget;
}

function compareTreeEntries(a: ChatWorkspaceTreeEntry, b: ChatWorkspaceTreeEntry): number {
  const groupA = a.kind === 'directory' ? 0 : 1;
  const groupB = b.kind === 'directory' ? 0 : 1;
  if (groupA !== groupB) return groupA - groupB;

  const lowerA = a.name.toLowerCase();
  const lowerB = b.name.toLowerCase();
  if (lowerA < lowerB) return -1;
  if (lowerA > lowerB) return 1;
  if (a.name < b.name) return -1;
  if (a.name > b.name) return 1;
  return 0;
}

async function mapDirectoryEntries(
  targetDir: string,
  relativePath: string,
  names: readonly string[],
  projectContextAuthorized: boolean
): Promise<ChatWorkspaceTreeEntry[]> {
  const entries: ChatWorkspaceTreeEntry[] = [];
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (cursor < names.length) {
      const index = cursor;
      cursor += 1;
      const name = names[index]!;
      let entryStat;
      try {
        entryStat = await lstat(path.join(targetDir, name));
      } catch (error) {
        if (errorCode(error) === 'ENOENT') continue;
        throw error;
      }

      const entryPath = relativePath === '' ? name : `${relativePath}/${name}`;
      if (entryStat.isSymbolicLink()) {
        entries.push({
          name,
          path: entryPath,
          kind: 'symlink',
          sizeBytes: null,
          expandable: false,
          ignoredOrHeavy: false,
          referenceable: false
        });
      } else if (entryStat.isDirectory()) {
        entries.push({
          name,
          path: entryPath,
          kind: 'directory',
          sizeBytes: null,
          expandable: true,
          ignoredOrHeavy: HEAVY_DIRECTORY_NAMES.has(name),
          referenceable: false
        });
      } else if (entryStat.isFile()) {
        entries.push({
          name,
          path: entryPath,
          kind: 'file',
          sizeBytes: entryStat.size,
          expandable: false,
          ignoredOrHeavy: false,
          referenceable: projectContextAuthorized
        });
      } else {
        entries.push({
          name,
          path: entryPath,
          kind: 'other',
          sizeBytes: null,
          expandable: false,
          ignoredOrHeavy: false,
          referenceable: false
        });
      }
    }
  };

  const workerCount = Math.min(LSTAT_CONCURRENCY, names.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return entries;
}

export async function inspectChatWorkspace(
  chat: ChatWorkspaceServicePort,
  chatId: string,
  configuredProjectRoots: readonly string[]
): Promise<ChatWorkspaceSummary> {
  const summary = await chat.read(chatId);
  if (summary.directory === undefined) {
    return {
      chatId: summary.chatId,
      status: 'no_directory',
      workspaceDirectory: null,
      directoryName: null,
      projectContextAuthorized: false,
      isGitRepo: false,
      git: null
    };
  }

  const projectCtx = await chat.projectContext(chatId);
  const directoryName = directoryDisplayName(summary.directory);

  if (configuredProjectRoots.length > 0 && !projectCtx.authorized) {
    return {
      chatId: summary.chatId,
      status: 'unauthorized',
      reasonCode: 'project_not_authorized',
      workspaceDirectory: summary.directory,
      directoryName,
      projectContextAuthorized: false,
      isGitRepo: false,
      git: null
    };
  }

  const rootResolution = await resolveWorkspaceRoot(summary.directory);
  if (!rootResolution.ok) {
    return {
      chatId: summary.chatId,
      status: 'unavailable',
      reasonCode: rootResolution.reasonCode,
      workspaceDirectory: summary.directory,
      directoryName,
      projectContextAuthorized: projectCtx.authorized,
      isGitRepo: false,
      git: null
    };
  }

  const git = await inspectGitRepository(rootResolution.canonicalRoot);
  return {
    chatId: summary.chatId,
    status: 'ready',
    workspaceDirectory: summary.directory,
    directoryName,
    projectContextAuthorized: projectCtx.authorized,
    isGitRepo: git !== null,
    git
  };
}

export async function readChatWorkspaceTree(
  chat: ChatWorkspaceServicePort,
  chatId: string,
  rawPath: string,
  configuredProjectRoots: readonly string[]
): Promise<ChatWorkspaceTreeResult> {
  const relativePath = validateTreeRelativePath(rawPath);
  const summary = await chat.read(chatId);
  if (summary.directory === undefined) {
    if (relativePath !== '') {
      throw new WorkspaceInspectorError(
        400,
        'workspace_path_invalid',
        'Cannot inspect a subdirectory when the chat has no associated directory.'
      );
    }
    return {
      chatId: summary.chatId,
      status: 'no_directory',
      relativePath: '',
      entries: [],
      totalEntries: 0,
      truncated: false
    };
  }

  const projectCtx = await chat.projectContext(chatId);
  if (configuredProjectRoots.length > 0 && !projectCtx.authorized) {
    throw new WorkspaceInspectorError(
      403,
      'project_not_authorized',
      'Current chat directory is outside configured WORKBENCH_PROJECT_ROOT.'
    );
  }

  const rootResolution = await resolveWorkspaceRoot(summary.directory);
  if (!rootResolution.ok) {
    throw new WorkspaceInspectorError(409, rootResolution.reasonCode, rootResolution.message);
  }

  const targetDir = await resolveSafeTreeDirectory(rootResolution.canonicalRoot, relativePath);
  let names: string[];
  try {
    names = await readdir(targetDir);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') {
      throw new WorkspaceInspectorError(
        404,
        'workspace_path_not_found',
        'Requested workspace directory does not exist.'
      );
    }
    if (code === 'ENOTDIR') {
      throw new WorkspaceInspectorError(
        400,
        'workspace_not_a_directory',
        'Requested workspace path is not a directory.'
      );
    }
    throw error;
  }

  const visibleNames = names.filter((name) => name !== '.git');
  const resolvedEntries = await mapDirectoryEntries(
    targetDir,
    relativePath,
    visibleNames,
    projectCtx.authorized
  );
  resolvedEntries.sort(compareTreeEntries);

  const totalEntries = resolvedEntries.length;
  return {
    chatId: summary.chatId,
    status: 'ready',
    relativePath,
    entries: resolvedEntries.slice(0, MAX_TREE_ENTRIES),
    totalEntries,
    truncated: totalEntries > MAX_TREE_ENTRIES
  };
}

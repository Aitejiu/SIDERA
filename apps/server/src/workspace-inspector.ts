import { execFile } from 'node:child_process';
import { constants, lstatSync, realpathSync, statSync, type Stats } from 'node:fs';
import { lstat, open, readdir, realpath, stat, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import type { ChatService } from '@workbench/chat';

const execFileAsync = promisify(execFile);

const MAX_CHANGED_FILES = 200;
const MAX_TREE_ENTRIES = 500;
const GIT_COMMAND_TIMEOUT_MS = 2_500;
const GIT_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const LSTAT_CONCURRENCY = 64;

/** Darwin's O_NOFOLLOW_ANY; Node does not export a named constant for it. */
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;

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

const SAFE_GIT_ARGS_PREFIX = [
  '--no-optional-locks',
  '--no-lazy-fetch',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'protocol.allow=never',
  '-c',
  'core.sshCommand=false',
  '-c',
  'diff.external='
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

export type ChatWorkspaceGitStatusReasonCode =
  | 'git_status_timeout'
  | 'git_status_overflow'
  | 'git_status_failed';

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
  readonly statusAvailable: boolean;
  readonly statusReasonCode?: ChatWorkspaceGitStatusReasonCode;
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

export type ChatWorkspaceServicePort = Pick<ChatService, 'read'>;

export interface PinnedAuthorizedRoot {
  readonly canonicalPath: string;
  readonly dev: number;
  readonly ino: number;
}

export interface WorkspaceAuthorizedRoots {
  readonly hasExplicitProjectRoots: boolean;
  readonly pinnedRoots: readonly PinnedAuthorizedRoot[];
}

function pinDirectoryIdentitySync(rawPath: string): PinnedAuthorizedRoot | undefined {
  try {
    const canonicalPath = realpathSync(rawPath);
    const lstatInfo = lstatSync(canonicalPath);
    if (lstatInfo.isSymbolicLink() || !lstatInfo.isDirectory()) return undefined;
    const statInfo = statSync(canonicalPath);
    if (!statInfo.isDirectory()) return undefined;
    return {
      canonicalPath,
      dev: statInfo.dev,
      ino: statInfo.ino
    };
  } catch {
    return undefined;
  }
}

/**
 * Snapshot authorized roots at app/route construction time to match
 * `ChatService.#projectRootsNow()`: explicit `projectRoots` plus the
 * server-owned `defaultWorkspaceDirectory`.
 */
export function createWorkspaceAuthorizedRoots(options: {
  readonly projectRoots?: readonly string[];
  readonly defaultWorkspaceDirectory?: string;
}): WorkspaceAuthorizedRoots {
  const configured = options.projectRoots ?? [];
  const pinnedRoots: PinnedAuthorizedRoot[] = [];
  const seen = new Set<string>();

  for (const raw of configured) {
    const pinned = pinDirectoryIdentitySync(raw);
    if (pinned && !seen.has(pinned.canonicalPath)) {
      seen.add(pinned.canonicalPath);
      pinnedRoots.push(pinned);
    }
  }
  if (options.defaultWorkspaceDirectory !== undefined) {
    const pinnedDefault = pinDirectoryIdentitySync(options.defaultWorkspaceDirectory);
    if (pinnedDefault && !seen.has(pinnedDefault.canonicalPath)) {
      seen.add(pinnedDefault.canonicalPath);
      pinnedRoots.push(pinnedDefault);
    }
  }

  return {
    hasExplicitProjectRoots: configured.length > 0,
    pinnedRoots
  };
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function directoryDisplayName(directory: string): string {
  return path.basename(directory) || directory;
}

function directoryOpenFlags(): number {
  return (
    constants.O_RDONLY |
    constants.O_DIRECTORY |
    (process.platform === 'darwin' ? DARWIN_O_NOFOLLOW_ANY : constants.O_NOFOLLOW)
  );
}

function sameFileIdentity(
  left: Pick<Stats, 'dev' | 'ino'>,
  right: Pick<Stats, 'dev' | 'ino'>
): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function isWithinDirectory(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return (
    rel === '' ||
    (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
  );
}

async function isPinnedRootValid(pinned: PinnedAuthorizedRoot): Promise<boolean> {
  try {
    const entryLstat = await lstat(pinned.canonicalPath);
    if (entryLstat.isSymbolicLink() || !entryLstat.isDirectory()) return false;
    const resolved = await realpath(pinned.canonicalPath);
    if (resolved !== pinned.canonicalPath) return false;
    const currentStat = await stat(pinned.canonicalPath);
    return currentStat.isDirectory() && sameFileIdentity(currentStat, pinned);
  } catch {
    return false;
  }
}

async function findValidMatchingPinnedRoot(
  canonicalTarget: string,
  targetStat: Stats,
  authorizedRoots: WorkspaceAuthorizedRoots
): Promise<PinnedAuthorizedRoot | undefined> {
  for (const pinned of authorizedRoots.pinnedRoots) {
    if (!isWithinDirectory(pinned.canonicalPath, canonicalTarget)) continue;
    if (canonicalTarget === pinned.canonicalPath && !sameFileIdentity(targetStat, pinned)) {
      continue;
    }
    if (await isPinnedRootValid(pinned)) {
      return pinned;
    }
  }
  return undefined;
}

interface OpenedWorkspaceRoot {
  readonly ok: true;
  readonly canonicalRoot: string;
  readonly rootHandle: FileHandle;
  readonly rootStat: Stats;
}

interface FailedWorkspaceRoot {
  readonly ok: false;
  readonly reasonCode: 'directory_missing' | 'not_a_directory' | 'filesystem_root_refused';
  readonly message: string;
}

async function resolveAndOpenWorkspaceRoot(
  directory: string
): Promise<OpenedWorkspaceRoot | FailedWorkspaceRoot> {
  let entryLstat: Stats;
  try {
    entryLstat = await lstat(directory);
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

  if (!entryLstat.isDirectory() && !entryLstat.isSymbolicLink()) {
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

  if (path.dirname(canonicalRoot) === canonicalRoot) {
    return {
      ok: false,
      reasonCode: 'filesystem_root_refused',
      message: 'Inspecting the filesystem root is not allowed.'
    };
  }

  let rootHandle: FileHandle;
  try {
    rootHandle = await open(canonicalRoot, directoryOpenFlags());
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

  try {
    const rootStat = await rootHandle.stat();
    if (!rootStat.isDirectory()) {
      await rootHandle.close().catch(() => {});
      return {
        ok: false,
        reasonCode: 'not_a_directory',
        message: 'Chat workspace path is not a directory.'
      };
    }

    const dirStat = await stat(directory);
    if (!dirStat.isDirectory() || !sameFileIdentity(dirStat, rootStat)) {
      await rootHandle.close().catch(() => {});
      return {
        ok: false,
        reasonCode: 'not_a_directory',
        message: 'Chat workspace directory identity changed during inspection.'
      };
    }

    return { ok: true, canonicalRoot, rootHandle, rootStat };
  } catch (error) {
    await rootHandle.close().catch(() => {});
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
}

async function verifyWorkspaceRootIdentity(
  directory: string,
  canonicalRoot: string,
  rootStat: Stats,
  matchedPinnedRoot: PinnedAuthorizedRoot | undefined
): Promise<'ok' | 'missing' | 'changed'> {
  try {
    const [currentDirStat, currentCanonicalLstat] = await Promise.all([
      stat(directory),
      lstat(canonicalRoot)
    ]);
    if (
      !currentDirStat.isDirectory() ||
      !sameFileIdentity(currentDirStat, rootStat) ||
      currentCanonicalLstat.isSymbolicLink() ||
      !currentCanonicalLstat.isDirectory() ||
      !sameFileIdentity(currentCanonicalLstat, rootStat)
    ) {
      return 'changed';
    }
    if (matchedPinnedRoot !== undefined && !(await isPinnedRootValid(matchedPinnedRoot))) {
      return 'changed';
    }
    return 'ok';
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return 'missing';
    return 'changed';
  }
}

function buildSanitizedGitEnv(extraEnv?: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1'
  };
  for (const key of SAFE_GIT_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  if (extraEnv !== undefined) {
    Object.assign(env, extraEnv);
  }
  return env;
}

type GitRunResult =
  | { readonly ok: true; readonly stdout: string }
  | { readonly ok: false; readonly reason: 'timeout' | 'overflow' | 'failed' };

async function runGit(
  cwd: string,
  args: readonly string[],
  extraEnv?: Readonly<Record<string, string>>
): Promise<GitRunResult> {
  try {
    const { stdout } = await execFileAsync('git', [...SAFE_GIT_ARGS_PREFIX, ...args], {
      cwd,
      env: buildSanitizedGitEnv(extraEnv),
      timeout: GIT_COMMAND_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      windowsHide: true,
      encoding: 'utf8'
    });
    return { ok: true, stdout };
  } catch (error) {
    const err = error as { code?: unknown; killed?: unknown };
    if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      return { ok: false, reason: 'overflow' };
    }
    if (err.killed === true || err.code === 'ETIMEDOUT') {
      return { ok: false, reason: 'timeout' };
    }
    return { ok: false, reason: 'failed' };
  }
}

function statusReasonFromGitFailure(
  reason: 'timeout' | 'overflow' | 'failed'
): ChatWorkspaceGitStatusReasonCode {
  switch (reason) {
    case 'timeout':
      return 'git_status_timeout';
    case 'overflow':
      return 'git_status_overflow';
    case 'failed':
      return 'git_status_failed';
  }
}

function emptyDirtySummary(): ChatWorkspaceGitDirtySummary {
  return {
    modified: 0,
    added: 0,
    deleted: 0,
    renamed: 0,
    untracked: 0,
    conflicted: 0,
    total: 0
  };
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

type ProjectedGitPath =
  | { readonly kind: 'outside' }
  | { readonly kind: 'unrepresentable' }
  | { readonly kind: 'valid'; readonly relativePath: string };

function projectWorktreeGitPath(
  worktreeRoot: string,
  canonicalRoot: string,
  gitRelPath: string
): ProjectedGitPath {
  if (gitRelPath.length === 0) return { kind: 'outside' };
  const rawSegments = gitRelPath.split('/');
  const absFilePath = path.join(worktreeRoot, ...rawSegments);
  const relFromCanonical = path.relative(canonicalRoot, absFilePath);
  if (
    relFromCanonical === '' ||
    relFromCanonical === '..' ||
    relFromCanonical.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relFromCanonical)
  ) {
    return { kind: 'outside' };
  }

  const relPosix =
    path.sep === '/' ? relFromCanonical : relFromCanonical.split(path.sep).join('/');
  if (
    relPosix.includes('\\') ||
    relPosix.includes('\0') ||
    relPosix
      .split('/')
      .some(
        (segment) =>
          segment === '' ||
          segment === '.' ||
          segment === '..' ||
          segment.toLowerCase() === '.git'
      )
  ) {
    return { kind: 'unrepresentable' };
  }

  return { kind: 'valid', relativePath: relPosix };
}

function parsePorcelainV2Status(
  statusStdout: string,
  worktreeRoot: string,
  canonicalRoot: string,
  repoRoot: string,
  isWorktree: boolean
): ChatWorkspaceGitInfo | null {
  if (!isWithinDirectory(worktreeRoot, canonicalRoot)) {
    return null;
  }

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
  let hasOmittedChangedFiles = false;
  const changedFiles: ChatWorkspaceChangedFile[] = [];

  const recordChange = (
    projected: ProjectedGitPath,
    status: ChatWorkspaceGitFileStatus,
    xy: string,
    originalPath?: string
  ): void => {
    if (projected.kind === 'outside') return;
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

    if (projected.kind === 'unrepresentable') {
      hasOmittedChangedFiles = true;
      return;
    }
    if (changedFiles.length < MAX_CHANGED_FILES) {
      const x = xy[0] ?? '.';
      const y = xy[1] ?? '.';
      changedFiles.push({
        path: projected.relativePath,
        status,
        staged: x !== '.' && x !== '?',
        unstaged: y !== '.' && y !== '?',
        ...(originalPath === undefined ? {} : { originalPath })
      });
    } else {
      hasOmittedChangedFiles = true;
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
      const projectedTarget = projectWorktreeGitPath(worktreeRoot, canonicalRoot, rawPath);
      if (projectedTarget.kind === 'outside') continue;
      const projectedOrigin =
        rawOriginalPath === undefined
          ? { kind: 'outside' as const }
          : projectWorktreeGitPath(worktreeRoot, canonicalRoot, rawOriginalPath);
      const originalPath =
        projectedOrigin.kind === 'valid' ? projectedOrigin.relativePath : undefined;
      recordChange(projectedTarget, classifyGitStatus('2', xy), xy, originalPath);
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
    recordChange(
      projectWorktreeGitPath(worktreeRoot, canonicalRoot, rawPath),
      classifyGitStatus(tag, xy),
      xy
    );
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
    statusAvailable: true,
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
    changedFilesTruncated: total > MAX_CHANGED_FILES || hasOmittedChangedFiles
  };
}

async function readLightweightHeadInfo(canonicalRoot: string): Promise<{
  readonly branch: string | null;
  readonly detached: boolean;
  readonly headShortSha: string | null;
}> {
  const [branchRes, headRes] = await Promise.all([
    runGit(canonicalRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    runGit(canonicalRoot, ['rev-parse', '--verify', '--quiet', 'HEAD'])
  ]);
  const branchText = branchRes.ok ? branchRes.stdout.trim() : '';
  const detached = !branchRes.ok || branchText.length === 0;
  const branch = detached ? null : branchText;
  const oidText = headRes.ok ? headRes.stdout.trim() : '';
  const headShortSha = oidText.length > 0 ? oidText.slice(0, 8) : null;
  return { branch, detached, headShortSha };
}

async function unavailableGitStatusInfo(
  canonicalRoot: string,
  worktreeRoot: string,
  repoRoot: string,
  isWorktree: boolean,
  failureReason: 'timeout' | 'overflow' | 'failed'
): Promise<ChatWorkspaceGitInfo> {
  const headInfo = await readLightweightHeadInfo(canonicalRoot);
  return {
    branch: headInfo.branch,
    detached: headInfo.detached,
    headShortSha: headInfo.headShortSha,
    ahead: 0,
    behind: 0,
    worktreeRoot,
    repoRoot,
    isWorktree,
    statusAvailable: false,
    statusReasonCode: statusReasonFromGitFailure(failureReason),
    dirtySummary: emptyDirtySummary(),
    changedFiles: [],
    changedFilesTruncated: false
  };
}

function buildFilterSuppressionEnv(configListStdout: string): Record<string, string> | null {
  const filterNames = new Set<string>();
  for (const entry of configListStdout.split('\0')) {
    if (entry.length === 0) continue;
    const newlineIndex = entry.indexOf('\n');
    const key = newlineIndex >= 0 ? entry.slice(0, newlineIndex) : entry;
    const match = /^filter\.(.+)\.(?:clean|smudge|process)$/isu.exec(key);
    if (match?.[1]) {
      filterNames.add(match[1]);
    }
  }

  if (filterNames.size === 0) return {};

  const pairs: Array<readonly [string, string]> = [];
  for (const name of filterNames) {
    if (name.includes('\n') || name.includes('\0')) {
      return null;
    }
    pairs.push([`filter.${name}.clean`, '']);
    pairs.push([`filter.${name}.smudge`, '']);
    pairs.push([`filter.${name}.process`, '']);
    pairs.push([`filter.${name}.required`, 'false']);
  }

  const env: Record<string, string> = {
    GIT_CONFIG_COUNT: String(pairs.length)
  };
  pairs.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

async function inspectGitRepository(canonicalRoot: string): Promise<ChatWorkspaceGitInfo | null> {
  const revParseRes = await runGit(canonicalRoot, [
    'rev-parse',
    '--path-format=absolute',
    '--show-toplevel',
    '--git-dir',
    '--git-common-dir'
  ]);
  if (!revParseRes.ok) return null;

  const lines = revParseRes.stdout.replace(/\r?\n$/, '').split(/\r?\n/);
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

  if (!isWithinDirectory(realWorktreeRoot, canonicalRoot)) {
    return null;
  }

  const isWorktree = realGitDir !== realGitCommonDir;
  const repoRoot =
    path.basename(realGitCommonDir) === '.git'
      ? path.dirname(realGitCommonDir)
      : realWorktreeRoot;

  const configRes = await runGit(canonicalRoot, ['config', '--list', '-z']);
  if (!configRes.ok) {
    return unavailableGitStatusInfo(
      canonicalRoot,
      realWorktreeRoot,
      repoRoot,
      isWorktree,
      configRes.reason
    );
  }

  const filterSuppressionEnv = buildFilterSuppressionEnv(configRes.stdout);
  if (filterSuppressionEnv === null) {
    return unavailableGitStatusInfo(
      canonicalRoot,
      realWorktreeRoot,
      repoRoot,
      isWorktree,
      'failed'
    );
  }

  const statusRes = await runGit(
    canonicalRoot,
    ['status', '--porcelain=v2', '--branch', '-z', '-uall'],
    filterSuppressionEnv
  );
  if (!statusRes.ok) {
    return unavailableGitStatusInfo(
      canonicalRoot,
      realWorktreeRoot,
      repoRoot,
      isWorktree,
      statusRes.reason
    );
  }

  return parsePorcelainV2Status(
    statusRes.stdout,
    realWorktreeRoot,
    canonicalRoot,
    repoRoot,
    isWorktree
  );
}

async function readGitInternalDirs(canonicalRoot: string): Promise<readonly string[]> {
  const revParseRes = await runGit(canonicalRoot, [
    'rev-parse',
    '--path-format=absolute',
    '--git-dir',
    '--git-common-dir'
  ]);
  if (!revParseRes.ok) return [];

  const lines = revParseRes.stdout.replace(/\r?\n$/, '').split(/\r?\n/);
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const raw of lines) {
    if (raw.length === 0) continue;
    try {
      const resolved = await realpath(raw);
      if (!seen.has(resolved)) {
        seen.add(resolved);
        dirs.push(resolved);
      }
    } catch {
      // Ignore unresolvable metadata dir entries.
    }
  }
  return dirs;
}

function isInsideAnyDirectory(candidate: string, directories: readonly string[]): boolean {
  return directories.some((dir) => isWithinDirectory(dir, candidate));
}

function hasCaseInsensitiveGitSegment(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  if (rel === '') return false;
  return rel.split(path.sep).some((segment) => segment.toLowerCase() === '.git');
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
      (segment) =>
        segment === '' ||
        segment === '.' ||
        segment === '..' ||
        segment.toLowerCase() === '.git'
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

interface OpenedTargetDirectory {
  readonly targetDir: string;
  readonly targetHandle: FileHandle;
  readonly targetStat: Stats;
  readonly ownsHandle: boolean;
}

async function resolveAndOpenSafeTreeDirectory(
  canonicalRoot: string,
  rootHandle: FileHandle,
  rootStat: Stats,
  relativePath: string,
  gitInternalDirs: readonly string[]
): Promise<OpenedTargetDirectory> {
  if (relativePath === '') {
    if (isInsideAnyDirectory(canonicalRoot, gitInternalDirs)) {
      throw new WorkspaceInspectorError(
        400,
        'workspace_path_invalid',
        'Git internal directories cannot be inspected.'
      );
    }
    return {
      targetDir: canonicalRoot,
      targetHandle: rootHandle,
      targetStat: rootStat,
      ownsHandle: false
    };
  }

  const segments = relativePath.split('/');
  const flags = directoryOpenFlags();
  let currentDir = canonicalRoot;
  let finalHandle: FileHandle | undefined;
  let finalStat: Stats | undefined;

  try {
    for (let i = 0; i < segments.length; i += 1) {
      const segment = segments[i]!;
      currentDir = path.join(currentDir, segment);

      let segHandle: FileHandle;
      try {
        segHandle = await open(currentDir, flags);
      } catch (error) {
        const code = errorCode(error);
        if (code === 'ENOENT') {
          throw new WorkspaceInspectorError(
            404,
            'workspace_path_not_found',
            'Requested workspace directory does not exist.'
          );
        }
        if (code === 'ELOOP') {
          throw new WorkspaceInspectorError(
            400,
            'workspace_symlink_refused',
            'Symbolic links cannot be traversed in workspace tree inspection.'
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

      const isLast = i === segments.length - 1;
      try {
        const segStat = await segHandle.stat();
        if (!segStat.isDirectory()) {
          throw new WorkspaceInspectorError(
            400,
            'workspace_not_a_directory',
            'Requested workspace path is not a directory.'
          );
        }

        const segReal = await realpath(currentDir);
        if (!isWithinDirectory(canonicalRoot, segReal)) {
          throw new WorkspaceInspectorError(
            400,
            'workspace_symlink_refused',
            'Target directory resolves outside the workspace root.'
          );
        }
        const realStat = await stat(segReal);
        if (!sameFileIdentity(realStat, segStat)) {
          throw new WorkspaceInspectorError(
            400,
            'workspace_symlink_refused',
            'Target directory identity changed during resolution.'
          );
        }
        if (
          hasCaseInsensitiveGitSegment(canonicalRoot, segReal) ||
          isInsideAnyDirectory(segReal, gitInternalDirs)
        ) {
          throw new WorkspaceInspectorError(
            400,
            'workspace_path_invalid',
            'Git internal directories cannot be inspected.'
          );
        }

        if (isLast) {
          finalHandle = segHandle;
          finalStat = segStat;
          currentDir = segReal;
        }
      } finally {
        if (!isLast || finalHandle !== segHandle) {
          await segHandle.close().catch(() => {});
        }
      }
    }
  } catch (error) {
    if (finalHandle !== undefined) {
      await finalHandle.close().catch(() => {});
    }
    if (errorCode(error) === 'ENOENT') {
      throw new WorkspaceInspectorError(
        404,
        'workspace_path_not_found',
        'Requested workspace directory does not exist.'
      );
    }
    throw error;
  }

  return {
    targetDir: currentDir,
    targetHandle: finalHandle!,
    targetStat: finalStat!,
    ownsHandle: true
  };
}

async function verifyTargetDirectoryStillValid(
  targetDir: string,
  targetStat: Stats
): Promise<boolean> {
  try {
    const currentLstat = await lstat(targetDir);
    return (
      !currentLstat.isSymbolicLink() &&
      currentLstat.isDirectory() &&
      sameFileIdentity(currentLstat, targetStat)
    );
  } catch {
    return false;
  }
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

type MappedEntryOutcome =
  | { readonly kind: 'hidden_git' }
  | { readonly kind: 'enoent' }
  | { readonly kind: 'entry'; readonly entry: ChatWorkspaceTreeEntry };

async function readTreeEntries(
  targetDir: string,
  relativePath: string,
  names: readonly string[],
  projectContextAuthorized: boolean,
  gitInternalDirs: readonly string[]
): Promise<{ readonly entries: ChatWorkspaceTreeEntry[]; readonly totalEntries: number }> {
  const childGitNames = new Set<string>();
  for (const gitDir of gitInternalDirs) {
    if (gitDir !== targetDir && path.dirname(gitDir) === targetDir) {
      childGitNames.add(path.basename(gitDir).toLowerCase());
    }
  }

  const candidateNames = names.filter((name) => {
    const lower = name.toLowerCase();
    return lower !== '.git' && !childGitNames.has(lower);
  });

  const outcomes: MappedEntryOutcome[] = new Array(candidateNames.length);
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (cursor < candidateNames.length) {
      const index = cursor;
      cursor += 1;
      const name = candidateNames[index]!;
      const fullPath = path.join(targetDir, name);

      let entryStat: Stats;
      try {
        entryStat = await lstat(fullPath);
      } catch (error) {
        if (errorCode(error) === 'ENOENT') {
          outcomes[index] = { kind: 'enoent' };
          continue;
        }
        throw error;
      }

      if (
        gitInternalDirs.length > 0 &&
        (entryStat.isDirectory() || entryStat.isSymbolicLink())
      ) {
        try {
          const resolved = await realpath(fullPath);
          if (isInsideAnyDirectory(resolved, gitInternalDirs)) {
            outcomes[index] = { kind: 'hidden_git' };
            continue;
          }
        } catch {
          // Broken symlinks remain visible as non-expandable symlink entries.
        }
      }

      const entryPath = relativePath === '' ? name : `${relativePath}/${name}`;
      if (entryStat.isSymbolicLink()) {
        outcomes[index] = {
          kind: 'entry',
          entry: {
            name,
            path: entryPath,
            kind: 'symlink',
            sizeBytes: null,
            expandable: false,
            ignoredOrHeavy: false,
            referenceable: false
          }
        };
      } else if (entryStat.isDirectory()) {
        outcomes[index] = {
          kind: 'entry',
          entry: {
            name,
            path: entryPath,
            kind: 'directory',
            sizeBytes: null,
            expandable: true,
            ignoredOrHeavy: HEAVY_DIRECTORY_NAMES.has(name),
            referenceable: false
          }
        };
      } else if (entryStat.isFile()) {
        outcomes[index] = {
          kind: 'entry',
          entry: {
            name,
            path: entryPath,
            kind: 'file',
            sizeBytes: entryStat.size,
            expandable: false,
            ignoredOrHeavy: false,
            referenceable: projectContextAuthorized
          }
        };
      } else {
        outcomes[index] = {
          kind: 'entry',
          entry: {
            name,
            path: entryPath,
            kind: 'other',
            sizeBytes: null,
            expandable: false,
            ignoredOrHeavy: false,
            referenceable: false
          }
        };
      }
    }
  };

  const workerCount = Math.min(LSTAT_CONCURRENCY, candidateNames.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  let totalEntries = 0;
  const entries: ChatWorkspaceTreeEntry[] = [];
  for (const outcome of outcomes) {
    if (outcome.kind === 'hidden_git') continue;
    totalEntries += 1;
    if (outcome.kind === 'entry') {
      entries.push(outcome.entry);
    }
  }
  entries.sort(compareTreeEntries);
  return {
    entries: entries.slice(0, MAX_TREE_ENTRIES),
    totalEntries
  };
}

export async function inspectChatWorkspace(
  chat: ChatWorkspaceServicePort,
  chatId: string,
  authorizedRoots: WorkspaceAuthorizedRoots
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

  const directoryName = directoryDisplayName(summary.directory);
  const rootResolution = await resolveAndOpenWorkspaceRoot(summary.directory);
  if (!rootResolution.ok) {
    return {
      chatId: summary.chatId,
      status: 'unavailable',
      reasonCode: rootResolution.reasonCode,
      workspaceDirectory: summary.directory,
      directoryName,
      projectContextAuthorized: false,
      isGitRepo: false,
      git: null
    };
  }

  try {
    const matchedRoot = await findValidMatchingPinnedRoot(
      rootResolution.canonicalRoot,
      rootResolution.rootStat,
      authorizedRoots
    );
    const projectContextAuthorized = matchedRoot !== undefined;

    if (authorizedRoots.hasExplicitProjectRoots && !projectContextAuthorized) {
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

    const git = await inspectGitRepository(rootResolution.canonicalRoot);
    const validity = await verifyWorkspaceRootIdentity(
      summary.directory,
      rootResolution.canonicalRoot,
      rootResolution.rootStat,
      matchedRoot
    );
    if (validity !== 'ok') {
      return {
        chatId: summary.chatId,
        status: 'unavailable',
        reasonCode: validity === 'missing' ? 'directory_missing' : 'not_a_directory',
        workspaceDirectory: summary.directory,
        directoryName,
        projectContextAuthorized: false,
        isGitRepo: false,
        git: null
      };
    }

    return {
      chatId: summary.chatId,
      status: 'ready',
      workspaceDirectory: summary.directory,
      directoryName,
      projectContextAuthorized,
      isGitRepo: git !== null,
      git
    };
  } finally {
    await rootResolution.rootHandle.close().catch(() => {});
  }
}

export async function readChatWorkspaceTree(
  chat: ChatWorkspaceServicePort,
  chatId: string,
  rawPath: string,
  authorizedRoots: WorkspaceAuthorizedRoots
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

  const rootResolution = await resolveAndOpenWorkspaceRoot(summary.directory);
  if (!rootResolution.ok) {
    throw new WorkspaceInspectorError(409, rootResolution.reasonCode, rootResolution.message);
  }

  let openedTarget: OpenedTargetDirectory | undefined;
  try {
    const matchedRoot = await findValidMatchingPinnedRoot(
      rootResolution.canonicalRoot,
      rootResolution.rootStat,
      authorizedRoots
    );
    const projectContextAuthorized = matchedRoot !== undefined;

    if (authorizedRoots.hasExplicitProjectRoots && !projectContextAuthorized) {
      throw new WorkspaceInspectorError(
        403,
        'project_not_authorized',
        'Current chat directory is outside configured WORKBENCH_PROJECT_ROOT.'
      );
    }

    const gitInternalDirs = await readGitInternalDirs(rootResolution.canonicalRoot);
    openedTarget = await resolveAndOpenSafeTreeDirectory(
      rootResolution.canonicalRoot,
      rootResolution.rootHandle,
      rootResolution.rootStat,
      relativePath,
      gitInternalDirs
    );

    let names: string[];
    try {
      names = await readdir(openedTarget.targetDir);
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

    const { entries, totalEntries } = await readTreeEntries(
      openedTarget.targetDir,
      relativePath,
      names,
      projectContextAuthorized,
      gitInternalDirs
    );

    const rootValidity = await verifyWorkspaceRootIdentity(
      summary.directory,
      rootResolution.canonicalRoot,
      rootResolution.rootStat,
      matchedRoot
    );
    const targetValid = await verifyTargetDirectoryStillValid(
      openedTarget.targetDir,
      openedTarget.targetStat
    );
    if (rootValidity !== 'ok' || !targetValid) {
      throw new WorkspaceInspectorError(
        400,
        'workspace_symlink_refused',
        'Workspace directory changed or became a symbolic link during inspection.'
      );
    }

    return {
      chatId: summary.chatId,
      status: 'ready',
      relativePath,
      entries,
      totalEntries,
      truncated: totalEntries > MAX_TREE_ENTRIES
    };
  } finally {
    if (openedTarget?.ownsHandle) {
      await openedTarget.targetHandle.close().catch(() => {});
    }
    await rootResolution.rootHandle.close().catch(() => {});
  }
}

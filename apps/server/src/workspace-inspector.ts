import { spawn } from 'node:child_process';
import {
  constants as fsConstants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  statSync
} from 'node:fs';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { ChatService } from '@sidera/chat';

const MAX_TREE_ENTRIES = 500;
const MAX_BROWSE_DIRECTORIES = 200;
const MAX_IMAGE_PREVIEW_BYTES = 5 * 1024 * 1024;
const MAX_SVG_PREVIEW_BYTES = 512 * 1024;
const MAX_TEXT_PREVIEW_BYTES = 256 * 1024;
const WORKER_TIMEOUT_MS = 10_000;
const WORKER_MAX_STDOUT_BYTES = 10 * 1024 * 1024;
const WORKER_MAX_STDERR_BYTES = 512 * 1024;

const WORKER_ALLOWED_ENV_KEYS = [
  'PATH',
  'HOME',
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
  /** True only when `projectContextAuthorized`, non-deleted, non-symlink regular file <= 256 KiB valid UTF-8 without NUL. */
  readonly referenceable: boolean;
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
  /** True only when `kind === 'file'`, `projectContextAuthorized === true`, valid path, non-symlink regular file <= 256 KiB valid UTF-8 without NUL. */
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

export interface ChatWorkspaceFileDiff {
  readonly path: string;
  readonly status: 'ready' | 'empty' | 'binary' | 'too_large' | 'unavailable';
  readonly untracked: boolean;
  readonly truncated: boolean;
  readonly patch?: string;
  readonly reasonCode?: string;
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
  readonly resolvedPath?: string;
  readonly dev: number;
  readonly ino: number;
}

export interface WorkspaceAuthorizedRoots {
  readonly hasExplicitProjectRoots: boolean;
  readonly explicitRoots?: readonly PinnedAuthorizedRoot[];
  readonly pinnedRoots: readonly PinnedAuthorizedRoot[];
}

export function pinDirectoryIdentitySync(rawPath: string): PinnedAuthorizedRoot | undefined {
  try {
    const resolvedPath = path.resolve(rawPath);
    const canonicalPath = realpathSync(resolvedPath);
    const lstatInfo = lstatSync(canonicalPath);
    if (lstatInfo.isSymbolicLink() || !lstatInfo.isDirectory()) return undefined;
    const statInfo = statSync(canonicalPath);
    if (!statInfo.isDirectory()) return undefined;
    return {
      canonicalPath,
      ...(resolvedPath === canonicalPath ? {} : { resolvedPath }),
      dev: statInfo.dev,
      ino: statInfo.ino
    };
  } catch {
    return undefined;
  }
}

/**
 * Snapshot authorized roots at app/route construction time with strict
 * `(canonicalPath, dev, ino)` identity pinning.
 */
export function createWorkspaceAuthorizedRoots(options: {
  readonly projectRoots?: readonly string[];
  readonly defaultWorkspaceDirectory?: string;
}): WorkspaceAuthorizedRoots {
  const configured = options.projectRoots ?? [];
  const explicitRoots: PinnedAuthorizedRoot[] = [];
  const pinnedRoots: PinnedAuthorizedRoot[] = [];
  const seen = new Set<string>();

  for (const raw of configured) {
    const pinned = pinDirectoryIdentitySync(raw);
    if (pinned && !seen.has(pinned.canonicalPath)) {
      seen.add(pinned.canonicalPath);
      explicitRoots.push(pinned);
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
    explicitRoots,
    pinnedRoots
  };
}

function directoryDisplayName(directory: string): string {
  return path.basename(directory) || directory;
}

/**
 * Validate `path` query parameter for `/workspace/tree` as a relative POSIX path
 * without `.`, `..`, empty segments, backslashes, NUL bytes, or `.git` segments.
 */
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

/**
 * Self-contained worker executed inside a short-lived Node child process so that
 * `process.chdir()` pins the OS kernel `.` (`AT_FDCWD`) vnode exclusively for
 * a single inspection request (directory walk, `readdirSync('.')`, `lstatSync(name)`,
 * and child `git` processes inheriting `.`).
 */
const PINNED_INSPECTOR_WORKER_JS = `'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_CHANGED_FILES = 200;
const MAX_TREE_ENTRIES = ${MAX_TREE_ENTRIES};
const MAX_TREE_ENTRY_PATH_LENGTH = 1024;
const MAX_PROJECT_REF_BYTES = 256 * 1024;
const GIT_COMMAND_TIMEOUT_MS = 2500;
const GIT_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_HEAD_FILE_BYTES = 4096;
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;
const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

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
  'TMPDIR',
  'SYSTEMROOT'
];

const SAFE_GIT_ARGS_PREFIX = [
  '--no-optional-locks',
  '-c',
  'protocol.allow=never',
  '-c',
  'core.sshCommand=false',
  '-c',
  'diff.external='
];

const SAFE_FSMONITOR_STATUS_ARGS = ['-c', 'core.fsmonitor=false'];

class WorkerInspectorError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function errorCode(error) {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

function directoryOpenFlags() {
  return (
    fs.constants.O_RDONLY |
    fs.constants.O_DIRECTORY |
    (process.platform === 'darwin' ? DARWIN_O_NOFOLLOW_ANY : fs.constants.O_NOFOLLOW)
  );
}

function sameFileIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function isWithinDirectory(root, candidate) {
  const rel = path.relative(root, candidate);
  return (
    rel === '' ||
    (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel))
  );
}

function stripSingleTrailingNewline(text) {
  if (process.platform === 'win32' && text.endsWith('\\r\\n')) {
    return text.slice(0, -2);
  }
  return text.endsWith('\\n') ? text.slice(0, -1) : text;
}

function isPinnedRootValidSync(pinned) {
  try {
    const entryLstat = fs.lstatSync(pinned.canonicalPath);
    if (entryLstat.isSymbolicLink() || !entryLstat.isDirectory()) return false;
    const resolved = fs.realpathSync(pinned.canonicalPath);
    if (resolved !== pinned.canonicalPath) return false;
    const currentStat = fs.statSync(pinned.canonicalPath);
    return currentStat.isDirectory() && sameFileIdentity(currentStat, pinned);
  } catch {
    return false;
  }
}

function stepIntoDirectorySegmentNoFollow(segment) {
  let preLstat;
  try {
    preLstat = fs.lstatSync(segment);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') return { ok: false, reason: 'missing' };
    if (code === 'ENOTDIR') return { ok: false, reason: 'not_directory' };
    throw error;
  }

  if (preLstat.isSymbolicLink()) return { ok: false, reason: 'symlink' };
  if (!preLstat.isDirectory()) return { ok: false, reason: 'not_directory' };

  const flags = directoryOpenFlags();
  let segFd;
  try {
    segFd = fs.openSync(segment, flags);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') return { ok: false, reason: 'missing' };
    if (code === 'ELOOP') return { ok: false, reason: 'symlink' };
    if (code === 'ENOTDIR') {
      try {
        if (fs.lstatSync(segment).isSymbolicLink()) {
          return { ok: false, reason: 'symlink' };
        }
      } catch {}
      return { ok: false, reason: 'not_directory' };
    }
    throw error;
  }

  try {
    const fdStat = fs.fstatSync(segFd);
    if (!fdStat.isDirectory()) return { ok: false, reason: 'not_directory' };

    process.chdir(segment);
    const cwdStat = fs.statSync('.');
    if (!cwdStat.isDirectory() || !sameFileIdentity(cwdStat, fdStat)) {
      return { ok: false, reason: 'identity_changed', entered: true };
    }
    return { ok: true, stat: cwdStat };
  } finally {
    try {
      fs.closeSync(segFd);
    } catch {}
  }
}

function pinDirectCanonicalDirectory(canonicalDir, expectedStat, aliasPath) {
  let rootFd;
  try {
    rootFd = fs.openSync(canonicalDir, directoryOpenFlags());
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') {
      return { ok: false, reasonCode: 'directory_missing', message: 'Chat workspace directory does not exist.' };
    }
    if (code === 'ENOTDIR' || code === 'ELOOP') {
      return { ok: false, reasonCode: 'not_a_directory', message: 'Chat workspace path is not a directory.' };
    }
    throw error;
  }

  try {
    const fdStat = fs.fstatSync(rootFd);
    if (!fdStat.isDirectory()) {
      return { ok: false, reasonCode: 'not_a_directory', message: 'Chat workspace path is not a directory.' };
    }
    if (expectedStat !== undefined && !sameFileIdentity(fdStat, expectedStat)) {
      return {
        ok: false,
        reasonCode: 'not_a_directory',
        message: 'Chat workspace directory identity changed during inspection.'
      };
    }
    if (aliasPath !== undefined) {
      const aliasStat = fs.statSync(aliasPath);
      if (!aliasStat.isDirectory() || !sameFileIdentity(aliasStat, fdStat)) {
        return {
          ok: false,
          reasonCode: 'not_a_directory',
          message: 'Chat workspace directory identity changed during inspection.'
        };
      }
    }

    process.chdir(canonicalDir);
    const cwdStat = fs.statSync('.');
    if (!cwdStat.isDirectory() || !sameFileIdentity(cwdStat, fdStat)) {
      return {
        ok: false,
        reasonCode: 'not_a_directory',
        message: 'Chat workspace directory identity changed while locking cwd.'
      };
    }
    return { ok: true, stat: cwdStat };
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') {
      return { ok: false, reasonCode: 'directory_missing', message: 'Chat workspace directory does not exist.' };
    }
    if (code === 'ENOTDIR' || code === 'ELOOP') {
      return { ok: false, reasonCode: 'not_a_directory', message: 'Chat workspace path is not a directory.' };
    }
    throw error;
  } finally {
    try {
      fs.closeSync(rootFd);
    } catch {}
  }
}

function pinDescendantFromAuthorizedAncestor(pinned, canonicalRoot, targetStat, directory) {
  if (!isWithinDirectory(pinned.canonicalPath, canonicalRoot)) return false;
  if (canonicalRoot === pinned.canonicalPath && !sameFileIdentity(targetStat, pinned)) {
    return false;
  }
  if (!isPinnedRootValidSync(pinned)) return false;

  const ancestorPin = pinDirectCanonicalDirectory(pinned.canonicalPath, pinned, undefined);
  if (!ancestorPin.ok) return false;

  const relSegments = path
    .relative(pinned.canonicalPath, canonicalRoot)
    .split(path.sep)
    .filter(Boolean);
  for (const segment of relSegments) {
    const step = stepIntoDirectorySegmentNoFollow(segment);
    if (!step.ok) return false;
  }

  try {
    const cwdStat = fs.statSync('.');
    const cwdReal = fs.realpathSync('.');
    const currentDirStat = fs.statSync(directory);
    if (
      cwdReal !== canonicalRoot ||
      !cwdStat.isDirectory() ||
      !sameFileIdentity(cwdStat, targetStat) ||
      !currentDirStat.isDirectory() ||
      !sameFileIdentity(currentDirStat, cwdStat) ||
      !isPinnedRootValidSync(pinned)
    ) {
      return false;
    }
    return cwdStat;
  } catch {
    return false;
  }
}

function resolveAndPinWorkspaceRootWithAuthorization(directory, authorizedRoots) {
  let entryLstat;
  try {
    entryLstat = fs.lstatSync(directory);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') {
      return { ok: false, reasonCode: 'directory_missing', message: 'Chat workspace directory does not exist.' };
    }
    if (code === 'ENOTDIR' || code === 'ELOOP') {
      return { ok: false, reasonCode: 'not_a_directory', message: 'Chat workspace path is not a directory.' };
    }
    throw error;
  }

  if (!entryLstat.isDirectory() && !entryLstat.isSymbolicLink()) {
    return { ok: false, reasonCode: 'not_a_directory', message: 'Chat workspace path is not a directory.' };
  }

  let canonicalRoot;
  try {
    canonicalRoot = fs.realpathSync(directory);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') {
      return { ok: false, reasonCode: 'directory_missing', message: 'Chat workspace directory does not exist.' };
    }
    if (code === 'ENOTDIR' || code === 'ELOOP') {
      return { ok: false, reasonCode: 'not_a_directory', message: 'Chat workspace path is not a directory.' };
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

  const initialPin = pinDirectCanonicalDirectory(canonicalRoot, undefined, directory);
  if (!initialPin.ok) return initialPin;

  for (const pinned of authorizedRoots.pinnedRoots) {
    const descendantStat = pinDescendantFromAuthorizedAncestor(
      pinned,
      canonicalRoot,
      initialPin.stat,
      directory
    );
    if (descendantStat !== false) {
      return {
        ok: true,
        canonicalRoot,
        rootStat: descendantStat,
        matchedRoot: pinned,
        projectContextAuthorized: true
      };
    }
  }

  if (authorizedRoots.hasExplicitProjectRoots) {
    return {
      ok: true,
      canonicalRoot,
      rootStat: initialPin.stat,
      matchedRoot: undefined,
      projectContextAuthorized: false
    };
  }

  // When SIDERA_PROJECT_ROOT is unset and ancestor descent did not apply or failed,
  // re-pin directly at canonicalRoot so '.' is never left at an intermediate directory.
  const fallbackPin = pinDirectCanonicalDirectory(canonicalRoot, initialPin.stat, directory);
  if (!fallbackPin.ok) return fallbackPin;

  return {
    ok: true,
    canonicalRoot,
    rootStat: fallbackPin.stat,
    matchedRoot: undefined,
    projectContextAuthorized: false
  };
}

function verifyWorkspaceRootIdentity(
  directory,
  canonicalRoot,
  rootStat,
  matchedPinnedRoot,
  expectedCwdStat
) {
  try {
    const currentDirStat = fs.statSync(directory);
    const currentCanonicalLstat = fs.lstatSync(canonicalRoot);
    if (
      !currentDirStat.isDirectory() ||
      !sameFileIdentity(currentDirStat, rootStat) ||
      currentCanonicalLstat.isSymbolicLink() ||
      !currentCanonicalLstat.isDirectory() ||
      !sameFileIdentity(currentCanonicalLstat, rootStat)
    ) {
      return 'changed';
    }
    if (expectedCwdStat !== undefined) {
      try {
        const currentCwdStat = fs.statSync('.');
        if (!currentCwdStat.isDirectory() || !sameFileIdentity(currentCwdStat, expectedCwdStat)) {
          return 'changed';
        }
      } catch {
        return 'changed';
      }
    }
    if (matchedPinnedRoot !== undefined && !isPinnedRootValidSync(matchedPinnedRoot)) {
      return 'changed';
    }
    return 'ok';
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return 'missing';
    return 'changed';
  }
}

function buildSanitizedGitEnv(extraEnv) {
  const env = {
    LC_ALL: 'C',
    LANG: 'C',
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

function runGitSync(args, extraEnv) {
  try {
    const stdout = execFileSync('git', [...SAFE_GIT_ARGS_PREFIX, ...args], {
      env: buildSanitizedGitEnv(extraEnv),
      timeout: GIT_COMMAND_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { ok: true, stdout };
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : undefined;
    const killed = error && typeof error === 'object' ? error.killed : undefined;
    const status = error && typeof error === 'object' && typeof error.status === 'number' ? error.status : null;
    const stderr =
      error && typeof error === 'object' && error.stderr !== undefined && error.stderr !== null
        ? Buffer.isBuffer(error.stderr)
          ? error.stderr.toString('utf8')
          : String(error.stderr)
        : '';

    if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      return { ok: false, reason: 'overflow', code, status, stderr };
    }
    if (killed === true || code === 'ETIMEDOUT') {
      return { ok: false, reason: 'timeout', code, status, stderr };
    }
    return { ok: false, reason: 'failed', code, status, stderr };
  }
}

function statusReasonFromGitFailure(reason) {
  switch (reason) {
    case 'timeout':
      return 'git_status_timeout';
    case 'overflow':
      return 'git_status_overflow';
    default:
      return 'git_status_failed';
  }
}

function emptyDirtySummary() {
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

function isValidHexOid(value) {
  return /^[0-9a-f]{40,64}$/i.test(value);
}

function readLightweightHeadInfo() {
  const symRes = runGitSync(['symbolic-ref', '--quiet', 'HEAD']);
  if (symRes.ok) {
    const fullRef = stripSingleTrailingNewline(symRes.stdout);
    const branch = fullRef.startsWith('refs/heads/')
      ? fullRef.slice('refs/heads/'.length)
      : null;
    const headRes = runGitSync(['rev-parse', '--verify', '--quiet', 'HEAD']);
    const oidText = headRes.ok ? stripSingleTrailingNewline(headRes.stdout) : '';
    const headShortSha = headRes.ok && isValidHexOid(oidText) ? oidText.slice(0, 8) : null;
    return {
      branch: branch !== null && branch.length > 0 ? branch : null,
      detached: false,
      headShortSha
    };
  }

  if (symRes.status === 1) {
    const headRes = runGitSync(['rev-parse', '--verify', '--quiet', 'HEAD']);
    const oidText = headRes.ok ? stripSingleTrailingNewline(headRes.stdout) : '';
    if (headRes.ok && isValidHexOid(oidText)) {
      return {
        branch: null,
        detached: true,
        headShortSha: oidText.slice(0, 8)
      };
    }
  }

  return {
    branch: null,
    detached: false,
    headShortSha: null
  };
}

function unavailableGitStatusInfo(headInfo, worktreeRoot, repoRoot, isWorktree, failureReason) {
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

function extractPorcelainPath(record, fieldsBeforePath) {
  const parts = record.split(' ');
  if (parts.length <= fieldsBeforePath) return null;
  const filePath = parts.slice(fieldsBeforePath).join(' ');
  return filePath.length > 0 ? filePath : null;
}

function classifyGitStatus(recordType, xy) {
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

function projectWorktreeGitPath(worktreeRoot, canonicalRoot, gitRelPath) {
  if (gitRelPath.length === 0) return { kind: 'outside' };
  const rawSegments = gitRelPath.split('/');
  const absFilePath = path.join(worktreeRoot, ...rawSegments);
  const relFromCanonical = path.relative(canonicalRoot, absFilePath);
  if (
    relFromCanonical === '' ||
    relFromCanonical === '..' ||
    relFromCanonical.startsWith('..' + path.sep) ||
    path.isAbsolute(relFromCanonical)
  ) {
    return { kind: 'outside' };
  }

  const relPosix =
    path.sep === '/' ? relFromCanonical : relFromCanonical.split(path.sep).join('/');
  if (
    relPosix.includes('\\\\') ||
    relPosix.includes('\\0') ||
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
  statusStdout,
  worktreeRoot,
  canonicalRoot,
  repoRoot,
  isWorktree,
  projectContextAuthorized,
  rootIdentityCheck
) {
  let branch = null;
  let detached = false;
  let headShortSha = null;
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
  let rootInvalidated = false;
  const changedFiles = [];

  const recordChange = (projected, status, xy, originalPath) => {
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
      let referenceable = false;
      if (projectContextAuthorized === true && status !== 'deleted' && !rootInvalidated) {
        const check = isProjectRefEligibleFileFromRoot(
          canonicalRoot,
          rootIdentityCheck.rootStat,
          projected.relativePath,
          rootIdentityCheck.gitInternalDirs,
          rootIdentityCheck.directory,
          rootIdentityCheck.authorizedRoots
        );
        if (check.rootInvalid) {
          rootInvalidated = true;
        } else {
          referenceable = check.referenceable;
        }
      }
      changedFiles.push({
        path: projected.relativePath,
        status,
        staged: x !== '.' && x !== '?',
        unstaged: y !== '.' && y !== '?',
        referenceable,
        ...(originalPath === undefined ? {} : { originalPath })
      });
    } else {
      hasOmittedChangedFiles = true;
    }
  };

  const tokens = statusStdout.split('\\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const record = tokens[i];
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
      const match = /^\\+(\\d+)\\s+-(\\d+)$/.exec(record.slice('# branch.ab '.length).trim());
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
          ? { kind: 'outside' }
          : projectWorktreeGitPath(worktreeRoot, canonicalRoot, rawOriginalPath);
      const originalPath =
        projectedOrigin.kind === 'valid' ? projectedOrigin.relativePath : undefined;
      recordChange(projectedTarget, classifyGitStatus('2', xy), xy, originalPath);
      continue;
    }

    let xy;
    let rawPath;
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
    gitInfo: {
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
      changedFilesTruncated: hasOmittedChangedFiles
    },
    rootInvalidated
  };
}

function escapeGitConfigSubsection(value) {
  return value.replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
}

function normalizeGitBool(value) {
  const lower = value.toLowerCase();
  return lower === 'true' || lower === 'false' ? lower : null;
}

function resolveUpstreamTrackingRef(branchRemote, branchMerge, remoteFetchSpecs) {
  if (!branchRemote || !branchMerge) return null;
  if (branchRemote === '.') return branchMerge;
  for (const spec of remoteFetchSpecs) {
    const match = /^\\+?(refs\\/[^:*\\s]+?)(\\*?):(refs\\/[^:*\\s]+?)(\\*?)$/.exec(spec);
    if (!match) continue;
    const srcPrefix = match[1];
    const srcHasStar = match[2] === '*';
    const dstPrefix = match[3];
    const dstHasStar = match[4] === '*';
    if (srcHasStar && dstHasStar && branchMerge.startsWith(srcPrefix)) {
      const candidate = dstPrefix + branchMerge.slice(srcPrefix.length);
      if (isSafeGitRef(candidate)) return candidate;
    } else if (!srcHasStar && !dstHasStar && branchMerge === srcPrefix) {
      if (isSafeGitRef(dstPrefix)) return dstPrefix;
    }
  }
  return null;
}

function isSafeGitRef(ref) {
  return (
    typeof ref === 'string' &&
    ref.startsWith('refs/') &&
    !ref.includes('\\n') &&
    !ref.includes('\\r') &&
    !ref.includes('\\0') &&
    !ref.includes('..') &&
    !ref.includes('@{') &&
    !/\\s/.test(ref)
  );
}

function buildSafeGitConfigAndUpstream(configListStdout, currentBranch) {
  const core = {};
  let repoFormatVersion = '0';
  let objectFormat;
  let branchRemote;
  let branchMerge;
  const remoteFetches = new Map();

  for (const entry of configListStdout.split('\\0')) {
    if (entry.length === 0) continue;
    const newlineIndex = entry.indexOf('\\n');
    if (newlineIndex < 0) continue;
    const key = entry.slice(0, newlineIndex);
    const value = entry.slice(newlineIndex + 1);
    const keyLower = key.toLowerCase();

    if (keyLower === 'core.repositoryformatversion') {
      if (value !== '0' && value !== '1') {
        return null;
      }
      repoFormatVersion = value;
      continue;
    }

    if (
      keyLower === 'core.filemode' ||
      keyLower === 'core.ignorecase' ||
      keyLower === 'core.precomposeunicode' ||
      keyLower === 'core.symlinks'
    ) {
      const boolVal = normalizeGitBool(value);
      if (boolVal !== null) {
        core[keyLower.slice('core.'.length)] = boolVal;
      }
      continue;
    }

    if (keyLower.startsWith('extensions.')) {
      const extName = keyLower.slice('extensions.'.length);
      if (extName === 'objectformat') {
        const lowerVal = value.toLowerCase();
        if (lowerVal !== 'sha1' && lowerVal !== 'sha256') {
          return null;
        }
        objectFormat = lowerVal;
        continue;
      }
      if (extName === 'refstorage') {
        if (value.toLowerCase() !== 'files') {
          return null;
        }
        continue;
      }
      // Reject any unknown extension safely (fail-closed to statusAvailable: false).
      return null;
    }

    if (currentBranch !== null) {
      if (key === 'branch.' + currentBranch + '.remote') {
        if (/^[A-Za-z0-9._-]+$/.test(value)) {
          branchRemote = value;
        }
        continue;
      }
      if (key === 'branch.' + currentBranch + '.merge') {
        if (isSafeGitRef(value)) {
          branchMerge = value;
        }
        continue;
      }
    }

    if (keyLower.startsWith('remote.') && keyLower.endsWith('.fetch')) {
      const remoteName = key.slice('remote.'.length, key.length - '.fetch'.length);
      if (/^[A-Za-z0-9._-]+$/.test(remoteName)) {
        const list = remoteFetches.get(remoteName) ?? [];
        list.push(value);
        remoteFetches.set(remoteName, list);
      }
    }
  }

  const lines = ['[core]', '\\trepositoryformatversion = ' + repoFormatVersion];
  for (const field of ['filemode', 'ignorecase', 'precomposeunicode', 'symlinks']) {
    if (core[field] !== undefined) {
      lines.push('\\t' + field + ' = ' + core[field]);
    }
  }
  if (objectFormat !== undefined) {
    lines.push('[extensions]', '\\tobjectFormat = ' + objectFormat);
  }
  if (
    currentBranch !== null &&
    !currentBranch.includes('\\n') &&
    !currentBranch.includes('\\r') &&
    !currentBranch.includes('\\0') &&
    branchRemote !== undefined &&
    branchMerge !== undefined
  ) {
    lines.push(
      '[branch "' + escapeGitConfigSubsection(currentBranch) + '"]',
      '\\tremote = ' + branchRemote,
      '\\tmerge = ' + branchMerge
    );
  }

  const upstreamRef =
    branchRemote && branchMerge
      ? resolveUpstreamTrackingRef(
          branchRemote,
          branchMerge,
          remoteFetches.get(branchRemote) ?? []
        )
      : null;

  return {
    configText: lines.join('\\n') + '\\n',
    upstreamRef
  };
}

function readBoundedRegularFileNoFollow(filePath, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) {
      return null;
    }
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = fs.readSync(fd, buf, offset, stat.size - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    return buf.subarray(0, offset);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function isNonSymlinkRegularFile(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch (error) {
    return errorCode(error) === 'ENOENT' ? null : false;
  }
}

function isNonSymlinkDirectory(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch (error) {
    return errorCode(error) === 'ENOENT' ? null : false;
  }
}

function prepareSafeGitDir(realGitDir, realGitCommonDir, configText, scratchDir) {
  const headBytes = readBoundedRegularFileNoFollow(
    path.join(realGitDir, 'HEAD'),
    MAX_HEAD_FILE_BYTES
  );
  if (headBytes === null) return null;

  const objectsDir = path.join(realGitCommonDir, 'objects');
  if (isNonSymlinkDirectory(objectsDir) !== true) return null;

  const indexSrc = path.join(realGitDir, 'index');
  const indexCheck = isNonSymlinkRegularFile(indexSrc);
  if (indexCheck === false) return null;

  const packedRefsSrc = path.join(realGitCommonDir, 'packed-refs');
  const packedRefsCheck = isNonSymlinkRegularFile(packedRefsSrc);
  if (packedRefsCheck === false) return null;

  const refsSrc = path.join(realGitCommonDir, 'refs');
  const refsCheck = isNonSymlinkDirectory(refsSrc);
  if (refsCheck === false) return null;

  const excludeSrc = path.join(realGitCommonDir, 'info', 'exclude');
  const excludeCheck = isNonSymlinkRegularFile(excludeSrc);
  if (excludeCheck === false) return null;

  const baseTempDir = scratchDir ?? os.tmpdir();
  const safeGitDir = fs.realpathSync(fs.mkdtempSync(path.join(baseTempDir, 'cwux-safe-git-')));
  try {
    fs.chmodSync(safeGitDir, 0o700);
    fs.writeFileSync(path.join(safeGitDir, 'config'), configText, { mode: 0o600 });
    fs.writeFileSync(path.join(safeGitDir, 'HEAD'), headBytes, { mode: 0o600 });
    if (refsCheck === true) {
      fs.symlinkSync(refsSrc, path.join(safeGitDir, 'refs'));
    }
    if (packedRefsCheck === true) {
      fs.symlinkSync(packedRefsSrc, path.join(safeGitDir, 'packed-refs'));
    }
    fs.mkdirSync(path.join(safeGitDir, 'info'), { mode: 0o700 });
    if (excludeCheck === true) {
      fs.symlinkSync(excludeSrc, path.join(safeGitDir, 'info', 'exclude'));
    }

    return {
      safeGitDir,
      indexFilePath: indexCheck === true ? indexSrc : path.join(safeGitDir, 'empty-index'),
      objectDirectory: objectsDir
    };
  } catch (err) {
    try {
      fs.rmSync(safeGitDir, { recursive: true, force: true });
    } catch {}
    throw err;
  }
}

function readSingleGitPathSync(flag) {
  const res = runGitSync(['rev-parse', '--path-format=absolute', flag]);
  if (!res.ok) return { ok: false, res };
  const raw = stripSingleTrailingNewline(res.stdout);
  if (raw.length === 0) {
    return {
      ok: false,
      res: { ok: false, reason: 'failed', code: undefined, status: 0, stderr: 'empty rev-parse path' }
    };
  }
  return { ok: true, raw };
}

function isGitFsmonitorBooleanSupported() {
  const verRes = runGitSync(['--version']);
  if (!verRes.ok) return false;
  const match = /^git version (\\d+)\\.(\\d+)/.exec(verRes.stdout.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 2 || (major === 2 && minor >= 36);
}

function inspectCanonicalDirectoryStatSync(dirPath) {
  try {
    const lstatInfo = fs.lstatSync(dirPath);
    if (lstatInfo.isSymbolicLink() || !lstatInfo.isDirectory()) return null;
    if (fs.realpathSync(dirPath) !== dirPath) return null;
    const statInfo = fs.statSync(dirPath);
    return statInfo.isDirectory() ? statInfo : null;
  } catch {
    return null;
  }
}

function inspectGitRepository(canonicalRoot, options) {
  const toplevelProbe = readSingleGitPathSync('--show-toplevel');
  const gitDirProbe = readSingleGitPathSync('--git-dir');
  const gitCommonDirProbe = readSingleGitPathSync('--git-common-dir');
  if (!toplevelProbe.ok || !gitDirProbe.ok || !gitCommonDirProbe.ok) {
    return null;
  }

  let realWorktreeRoot;
  let realGitDir;
  let realGitCommonDir;
  try {
    realWorktreeRoot = fs.realpathSync(toplevelProbe.raw);
    realGitDir = fs.realpathSync(gitDirProbe.raw);
    realGitCommonDir = fs.realpathSync(gitCommonDirProbe.raw);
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

  const headInfo = readLightweightHeadInfo();

  if (
    options.enforceAuthorizedRoots &&
    (options.matchedRoot === undefined ||
      !isWithinDirectory(options.matchedRoot.canonicalPath, realWorktreeRoot))
  ) {
    return unavailableGitStatusInfo(headInfo, realWorktreeRoot, repoRoot, isWorktree, 'failed');
  }

  if (!isGitFsmonitorBooleanSupported()) {
    return unavailableGitStatusInfo(headInfo, realWorktreeRoot, repoRoot, isWorktree, 'failed');
  }

  const repoConfigPath = path.join(realGitCommonDir, 'config');
  if (isNonSymlinkRegularFile(repoConfigPath) !== true) {
    return unavailableGitStatusInfo(headInfo, realWorktreeRoot, repoRoot, isWorktree, 'failed');
  }

  const configRes = runGitSync(['config', '--file', repoConfigPath, '--no-includes', '--list', '-z']);
  if (!configRes.ok) {
    return unavailableGitStatusInfo(headInfo, realWorktreeRoot, repoRoot, isWorktree, configRes.reason);
  }

  const builtConfig = buildSafeGitConfigAndUpstream(configRes.stdout, headInfo.branch);
  if (builtConfig === null) {
    return unavailableGitStatusInfo(headInfo, realWorktreeRoot, repoRoot, isWorktree, 'failed');
  }

  const preWorktreeStat = inspectCanonicalDirectoryStatSync(realWorktreeRoot);
  if (
    preWorktreeStat === null ||
    (options.matchedRoot !== undefined && !isPinnedRootValidSync(options.matchedRoot))
  ) {
    return unavailableGitStatusInfo(headInfo, realWorktreeRoot, repoRoot, isWorktree, 'failed');
  }

  let prepared = null;
  try {
    prepared = prepareSafeGitDir(
      realGitDir,
      realGitCommonDir,
      builtConfig.configText,
      options.scratchDir
    );
    if (prepared === null) {
      return unavailableGitStatusInfo(headInfo, realWorktreeRoot, repoRoot, isWorktree, 'failed');
    }

    const workTreeForGit = path.relative(canonicalRoot, realWorktreeRoot) || '.';
    const gitStatusEnv = {
      GIT_DIR: prepared.safeGitDir,
      GIT_WORK_TREE: workTreeForGit,
      GIT_INDEX_FILE: prepared.indexFilePath,
      GIT_OBJECT_DIRECTORY: prepared.objectDirectory
    };

    const statusRes = runGitSync(
      [
        ...SAFE_FSMONITOR_STATUS_ARGS,
        'status',
        '--porcelain=v2',
        '--branch',
        '-z',
        '-uall',
        '--ignore-submodules=all'
      ],
      gitStatusEnv
    );
    if (!statusRes.ok) {
      return unavailableGitStatusInfo(
        headInfo,
        realWorktreeRoot,
        repoRoot,
        isWorktree,
        statusRes.reason
      );
    }

    const postWorktreeStat = inspectCanonicalDirectoryStatSync(realWorktreeRoot);
    if (
      postWorktreeStat === null ||
      !sameFileIdentity(preWorktreeStat, postWorktreeStat) ||
      (options.matchedRoot !== undefined && !isPinnedRootValidSync(options.matchedRoot))
    ) {
      return unavailableGitStatusInfo(headInfo, realWorktreeRoot, repoRoot, isWorktree, 'failed');
    }

    const gitInternalDirs =
      realGitDir === realGitCommonDir ? [realGitDir] : [realGitDir, realGitCommonDir];
    const parsedResult = parsePorcelainV2Status(
      statusRes.stdout,
      realWorktreeRoot,
      canonicalRoot,
      repoRoot,
      isWorktree,
      options.projectContextAuthorized,
      {
        rootStat: options.rootStat,
        directory: options.directory,
        authorizedRoots: options.authorizedRoots,
        gitInternalDirs
      }
    );
    if (parsedResult.rootInvalidated) {
      return unavailableGitStatusInfo(headInfo, realWorktreeRoot, repoRoot, isWorktree, 'failed');
    }
    const parsed = parsedResult.gitInfo;

    if (
      !parsed.detached &&
      parsed.ahead === 0 &&
      parsed.behind === 0 &&
      builtConfig.upstreamRef !== null
    ) {
      const countRes = runGitSync(
        ['rev-list', '--left-right', '--count', 'HEAD...' + builtConfig.upstreamRef],
        gitStatusEnv
      );
      if (countRes.ok) {
        const match = /^(\\d+)\\t(\\d+)$/.exec(stripSingleTrailingNewline(countRes.stdout));
        if (match) {
          parsed.ahead = Number(match[1]);
          parsed.behind = Number(match[2]);
        }
      }
    }

    return parsed;
  } catch {
    return unavailableGitStatusInfo(headInfo, realWorktreeRoot, repoRoot, isWorktree, 'failed');
  } finally {
    if (prepared !== null) {
      try {
        fs.rmSync(prepared.safeGitDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

function isNotGitRepoFailure(res) {
  if (res.code === 'ENOENT') return true;
  if (res.status === 128 && res.stderr.toLowerCase().includes('not a git repository')) {
    return true;
  }
  return false;
}

function readGitInternalDirsFailClosed() {
  const gitDirProbe = readSingleGitPathSync('--git-dir');
  if (!gitDirProbe.ok) {
    if (isNotGitRepoFailure(gitDirProbe.res)) {
      return [];
    }
    throw new WorkerInspectorError(
      503,
      'workspace_git_check_failed',
      'Unable to verify repository Git metadata boundaries for workspace tree.'
    );
  }

  const commonDirProbe = readSingleGitPathSync('--git-common-dir');
  if (!commonDirProbe.ok) {
    throw new WorkerInspectorError(
      503,
      'workspace_git_check_failed',
      'Unable to verify shared Git metadata boundaries for workspace tree.'
    );
  }

  const dirs = [];
  const seen = new Set();
  for (const raw of [gitDirProbe.raw, commonDirProbe.raw]) {
    let resolved;
    try {
      resolved = fs.realpathSync(raw);
    } catch {
      throw new WorkerInspectorError(
        503,
        'workspace_git_check_failed',
        'Resolved Git metadata directory could not be verified.'
      );
    }
    if (!seen.has(resolved)) {
      seen.add(resolved);
      dirs.push(resolved);
    }
  }
  return dirs;
}

function isInsideAnyDirectory(candidate, directories) {
  return directories.some((dir) => isWithinDirectory(dir, candidate));
}

function hasCaseInsensitiveGitSegment(root, target) {
  const rel = path.relative(root, target);
  if (rel === '') return false;
  return rel.split(path.sep).some((segment) => segment.toLowerCase() === '.git');
}

function walkAndPinTreeDirectory(canonicalRoot, relativePath, gitInternalDirs) {
  if (relativePath === '') {
    if (isInsideAnyDirectory(canonicalRoot, gitInternalDirs)) {
      throw new WorkerInspectorError(
        400,
        'workspace_path_invalid',
        'Git internal directories cannot be inspected.'
      );
    }
    return {
      targetDir: canonicalRoot,
      targetStat: fs.statSync('.')
    };
  }

  const segments = relativePath.split('/');
  let finalDir = canonicalRoot;
  let finalStat;

  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    const step = stepIntoDirectorySegmentNoFollow(segment);
    if (!step.ok) {
      if (step.reason === 'missing') {
        throw new WorkerInspectorError(
          404,
          'workspace_path_not_found',
          'Requested workspace directory does not exist.'
        );
      }
      if (step.reason === 'symlink' || step.reason === 'identity_changed') {
        throw new WorkerInspectorError(
          400,
          'workspace_symlink_refused',
          'Symbolic links cannot be traversed in workspace tree inspection.'
        );
      }
      throw new WorkerInspectorError(
        400,
        'workspace_not_a_directory',
        'Requested workspace path is not a directory.'
      );
    }

    const cwdReal = fs.realpathSync('.');
    if (!isWithinDirectory(canonicalRoot, cwdReal)) {
      throw new WorkerInspectorError(
        400,
        'workspace_symlink_refused',
        'Target directory resolves outside the workspace root.'
      );
    }
    if (
      hasCaseInsensitiveGitSegment(canonicalRoot, cwdReal) ||
      isInsideAnyDirectory(cwdReal, gitInternalDirs)
    ) {
      throw new WorkerInspectorError(
        400,
        'workspace_path_invalid',
        'Git internal directories cannot be inspected.'
      );
    }

    finalDir = cwdReal;
    finalStat = step.stat;
  }

  return { targetDir: finalDir, targetStat: finalStat };
}

function isTreeEntryPathUsable(name, entryPath) {
  return !name.includes('\\\\') && entryPath.length <= MAX_TREE_ENTRY_PATH_LENGTH;
}

function isSafeProjectRefRelativePath(relativePath) {
  if (
    typeof relativePath !== 'string' ||
    relativePath.length === 0 ||
    relativePath.length > MAX_TREE_ENTRY_PATH_LENGTH ||
    relativePath.includes('\\0') ||
    relativePath.includes('\\\\') ||
    relativePath.startsWith('/')
  ) {
    return false;
  }
  const segments = relativePath.split('/');
  return !segments.some(
    (segment) =>
      segment === '' ||
      segment === '.' ||
      segment === '..' ||
      segment.toLowerCase() === '.git'
  );
}

function fileOpenNoFollowReadFlags() {
  return (
    fs.constants.O_RDONLY |
    fs.constants.O_NONBLOCK |
    (process.platform === 'darwin' ? DARWIN_O_NOFOLLOW_ANY : fs.constants.O_NOFOLLOW)
  );
}

function isFdEligibleProjectRef(fd, expectedStat) {
  const fdStat = fs.fstatSync(fd);
  if (
    !fdStat.isFile() ||
    (expectedStat !== undefined && !sameFileIdentity(fdStat, expectedStat)) ||
    fdStat.size > MAX_PROJECT_REF_BYTES
  ) {
    return false;
  }
  const buffer = Buffer.alloc(fdStat.size + 1);
  let total = 0;
  while (total < buffer.length) {
    const bytesRead = fs.readSync(fd, buffer, total, buffer.length - total, total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  if (total > fdStat.size) return false;
  const bytes = buffer.subarray(0, total);
  if (bytes.includes(0)) return false;
  try {
    strictUtf8Decoder.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function isGitInternalChildEntryName(parentDir, name, gitInternalDirs) {
  const lower = name.toLowerCase();
  if (lower === '.git') return true;
  for (const gitDir of gitInternalDirs) {
    if (gitDir !== parentDir && path.dirname(gitDir) === parentDir && path.basename(gitDir).toLowerCase() === lower) {
      return true;
    }
  }
  return false;
}

function isProjectRefEligibleFileFromRoot(
  canonicalRoot,
  rootStat,
  relativePath,
  gitInternalDirs,
  directory,
  authorizedRoots
) {
  if (!isSafeProjectRefRelativePath(relativePath)) {
    return { referenceable: false, rootInvalid: false };
  }
  let entryCwdStat;
  try {
    entryCwdStat = fs.statSync('.');
  } catch {
    return { referenceable: false, rootInvalid: true };
  }
  if (!entryCwdStat.isDirectory() || !sameFileIdentity(entryCwdStat, rootStat)) {
    return { referenceable: false, rootInvalid: true };
  }

  const segments = relativePath.split('/');
  const parentSegments = segments.slice(0, -1);
  const fileName = segments[segments.length - 1];
  if (!fileName || fileName.includes('/')) {
    return { referenceable: false, rootInvalid: false };
  }

  let steppedDepth = 0;
  let eligible = false;
  let rootInvalid = false;

  try {
    let parentOk = true;
    for (const segment of parentSegments) {
      const step = stepIntoDirectorySegmentNoFollow(segment);
      if (step.entered) {
        steppedDepth += 1;
      }
      if (!step.ok) {
        parentOk = false;
        break;
      }
      steppedDepth += 1;
      const cwdReal = fs.realpathSync('.');
      if (
        !isWithinDirectory(canonicalRoot, cwdReal) ||
        hasCaseInsensitiveGitSegment(canonicalRoot, cwdReal) ||
        isInsideAnyDirectory(cwdReal, gitInternalDirs)
      ) {
        parentOk = false;
        break;
      }
    }

    if (parentOk) {
      const parentReal = parentSegments.length === 0 ? canonicalRoot : fs.realpathSync('.');
      if (
        isWithinDirectory(canonicalRoot, parentReal) &&
        !hasCaseInsensitiveGitSegment(canonicalRoot, parentReal) &&
        !isInsideAnyDirectory(parentReal, gitInternalDirs) &&
        !isGitInternalChildEntryName(parentReal, fileName, gitInternalDirs)
      ) {
        const fileLstat = fs.lstatSync(fileName);
        if (
          !fileLstat.isSymbolicLink() &&
          fileLstat.isFile() &&
          fileLstat.size <= MAX_PROJECT_REF_BYTES
        ) {
          const fd = fs.openSync(fileName, fileOpenNoFollowReadFlags());
          try {
            eligible = isFdEligibleProjectRef(fd, fileLstat);
          } finally {
            try {
              fs.closeSync(fd);
            } catch {}
          }
        }
      }
    }
  } catch {
    eligible = false;
  } finally {
    let restored = false;
    try {
      for (let i = 0; i < steppedDepth; i += 1) {
        process.chdir('..');
      }
      const restoredStat = fs.statSync('.');
      restored = restoredStat.isDirectory() && sameFileIdentity(restoredStat, rootStat);
    } catch {
      restored = false;
    }
    if (!restored && directory !== undefined && authorizedRoots !== undefined) {
      try {
        const repin = resolveAndPinWorkspaceRootWithAuthorization(directory, authorizedRoots);
        restored =
          repin.ok &&
          repin.canonicalRoot === canonicalRoot &&
          sameFileIdentity(repin.rootStat, rootStat) &&
          (!authorizedRoots.hasExplicitProjectRoots || repin.projectContextAuthorized);
      } catch {
        restored = false;
      }
    }
    if (!restored) {
      rootInvalid = true;
    }
  }

  return { referenceable: eligible && !rootInvalid, rootInvalid };
}

function isCurrentDirFileProjectRefEligible(entryPath, name, entryStat) {
  if (
    name.includes('/') ||
    !isSafeProjectRefRelativePath(entryPath) ||
    entryStat.size > MAX_PROJECT_REF_BYTES
  ) {
    return false;
  }
  try {
    const fd = fs.openSync(name, fileOpenNoFollowReadFlags());
    try {
      return isFdEligibleProjectRef(fd, entryStat);
    } finally {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  } catch {
    return false;
  }
}

function compareTreeEntries(a, b) {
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

function readTreeEntriesFromPinnedCwd(
  canonicalRoot,
  targetDir,
  relativePath,
  names,
  projectContextAuthorized,
  gitInternalDirs
) {
  const childGitNames = new Set();
  for (const gitDir of gitInternalDirs) {
    if (gitDir !== targetDir && path.dirname(gitDir) === targetDir) {
      childGitNames.add(path.basename(gitDir).toLowerCase());
    }
  }

  const candidateNames = names.filter((name) => {
    const lower = name.toLowerCase();
    return lower !== '.git' && !childGitNames.has(lower);
  });

  let totalEntries = 0;
  const rows = [];

  for (const name of candidateNames) {
    let entryStat;
    try {
      entryStat = fs.lstatSync(name);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        totalEntries += 1;
        continue;
      }
      throw error;
    }

    if (
      gitInternalDirs.length > 0 &&
      (entryStat.isDirectory() || entryStat.isSymbolicLink())
    ) {
      try {
        const resolved = fs.realpathSync(name);
        if (isInsideAnyDirectory(resolved, gitInternalDirs)) {
          continue;
        }
      } catch {
        // Broken symlinks remain visible as non-expandable symlink entries.
      }
    }

    totalEntries += 1;
    const entryPath = relativePath === '' ? name : relativePath + '/' + name;
    const eligible = isTreeEntryPathUsable(name, entryPath);

    if (entryStat.isSymbolicLink()) {
      rows.push({
        entry: {
          name,
          path: entryPath,
          kind: 'symlink',
          sizeBytes: null,
          expandable: false,
          ignoredOrHeavy: false,
          referenceable: false
        },
        fileStat: null
      });
    } else if (entryStat.isDirectory()) {
      rows.push({
        entry: {
          name,
          path: entryPath,
          kind: 'directory',
          sizeBytes: null,
          expandable: eligible,
          ignoredOrHeavy: HEAVY_DIRECTORY_NAMES.has(name),
          referenceable: false
        },
        fileStat: null
      });
    } else if (entryStat.isFile()) {
      rows.push({
        entry: {
          name,
          path: entryPath,
          kind: 'file',
          sizeBytes: entryStat.size,
          expandable: false,
          ignoredOrHeavy: false,
          referenceable: false
        },
        fileStat: eligible && projectContextAuthorized === true ? entryStat : null
      });
    } else {
      rows.push({
        entry: {
          name,
          path: entryPath,
          kind: 'other',
          sizeBytes: null,
          expandable: false,
          ignoredOrHeavy: false,
          referenceable: false
        },
        fileStat: null
      });
    }
  }

  rows.sort((a, b) => compareTreeEntries(a.entry, b.entry));
  const entries = rows.slice(0, MAX_TREE_ENTRIES).map(({ entry, fileStat }) => {
    if (fileStat === null) return entry;
    return {
      ...entry,
      referenceable: isCurrentDirFileProjectRefEligible(
        entry.path,
        entry.name,
        fileStat
      )
    };
  });
  return {
    entries,
    totalEntries
  };
}

function handleSummary(payload) {
  const rootPin = resolveAndPinWorkspaceRootWithAuthorization(
    payload.directory,
    payload.authorizedRoots
  );
  if (!rootPin.ok) {
    return {
      outcome: 'unavailable',
      reasonCode: rootPin.reasonCode
    };
  }

  if (payload.authorizedRoots.hasExplicitProjectRoots && !rootPin.projectContextAuthorized) {
    return {
      outcome: 'unauthorized'
    };
  }

  const git = inspectGitRepository(rootPin.canonicalRoot, {
    rootStat: rootPin.rootStat,
    directory: payload.directory,
    authorizedRoots: payload.authorizedRoots,
    matchedRoot: rootPin.matchedRoot,
    enforceAuthorizedRoots: payload.authorizedRoots.hasExplicitProjectRoots,
    projectContextAuthorized: rootPin.projectContextAuthorized,
    scratchDir: payload.scratchDir
  });
  const validity = verifyWorkspaceRootIdentity(
    payload.directory,
    rootPin.canonicalRoot,
    rootPin.rootStat,
    rootPin.matchedRoot,
    rootPin.rootStat
  );
  if (validity !== 'ok') {
    return {
      outcome: 'unavailable',
      reasonCode: validity === 'missing' ? 'directory_missing' : 'not_a_directory'
    };
  }

  return {
    outcome: 'ready',
    projectContextAuthorized: rootPin.projectContextAuthorized,
    git
  };
}

function assertAuthorizedTreeRootNoFollow(payload) {
  const roots = (payload.authorizedRoots.explicitRoots || []).filter(isPinnedRootValidSync);
  if (roots.length === 0) {
    throw new WorkerInspectorError(
      403,
      'project_not_authorized',
      'Directory tree requires an explicitly authorized SIDERA_PROJECT_ROOT.'
    );
  }
  const resolvedRaw = path.resolve(String(payload.directory));
  let matchedRoot;
  let matchedPrefix = '';
  for (const root of roots) {
    const prefixes =
      root.resolvedPath === undefined
        ? [root.canonicalPath]
        : [root.canonicalPath, root.resolvedPath];
    for (const prefix of prefixes) {
      if (isWithinDirectory(prefix, resolvedRaw) && prefix.length > matchedPrefix.length) {
        matchedRoot = root;
        matchedPrefix = prefix;
      }
    }
  }
  if (matchedRoot === undefined) {
    throw new WorkerInspectorError(
      403,
      'project_not_authorized',
      'Directory is outside the explicitly authorized project roots.'
    );
  }
  const relFromRoot = path.relative(matchedPrefix, resolvedRaw);
  const segments = relFromRoot === '' ? [] : relFromRoot.split(path.sep).filter(Boolean);
  if (
    path.isAbsolute(relFromRoot) ||
    relFromRoot === '..' ||
    relFromRoot.startsWith('..' + path.sep) ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new WorkerInspectorError(
      400,
      'invalid_workspace_path',
      'Directory must remain cleanly within an authorized project root.'
    );
  }

  const rootPin = pinDirectCanonicalDirectory(
    matchedRoot.canonicalPath,
    matchedRoot,
    undefined
  );
  if (!rootPin.ok) {
    throw new WorkerInspectorError(403, 'workspace_symlink_refused', rootPin.message);
  }
  if (
    matchedPrefix !== matchedRoot.canonicalPath &&
    fs.realpathSync(matchedPrefix) !== matchedRoot.canonicalPath
  ) {
    throw new WorkerInspectorError(
      403,
      'project_not_authorized',
      'Configured root alias resolved to an unexpected directory.'
    );
  }

  let cursor = matchedRoot.canonicalPath;
  for (const segment of segments) {
    const step = stepIntoDirectorySegmentNoFollow(segment);
    if (!step.ok) {
      if (step.reason === 'missing') {
        throw new WorkerInspectorError(
          409,
          'directory_missing',
          'Chat workspace directory does not exist.'
        );
      }
      if (step.reason === 'symlink' || step.reason === 'identity_changed') {
        throw new WorkerInspectorError(
          403,
          'project_not_authorized',
          'Symbolic links cannot be traversed in workspace access.'
        );
      }
      throw new WorkerInspectorError(
        409,
        'not_a_directory',
        'Chat workspace path is not a directory.'
      );
    }
    cursor = path.join(cursor, segment);
    if (fs.realpathSync('.') !== cursor) {
      throw new WorkerInspectorError(
        403,
        'project_not_authorized',
        'Requested directory resolves outside its authorized root.'
      );
    }
  }
}

function handleTree(payload) {
  if (payload.requireAuthorizedRoot) {
    assertAuthorizedTreeRootNoFollow(payload);
  }
  const rootPin = resolveAndPinWorkspaceRootWithAuthorization(
    payload.directory,
    payload.authorizedRoots
  );
  if (!rootPin.ok) {
    throw new WorkerInspectorError(409, rootPin.reasonCode, rootPin.message);
  }

  if (
    (payload.requireAuthorizedRoot || payload.authorizedRoots.hasExplicitProjectRoots) &&
    !rootPin.projectContextAuthorized
  ) {
    throw new WorkerInspectorError(
      403,
      'project_not_authorized',
      'Current chat directory is outside configured SIDERA_PROJECT_ROOT.'
    );
  }

  const gitInternalDirs = readGitInternalDirsFailClosed();
  const openedTarget = walkAndPinTreeDirectory(
    rootPin.canonicalRoot,
    payload.relativePath,
    gitInternalDirs
  );

  let names;
  try {
    names = fs.readdirSync('.');
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') {
      throw new WorkerInspectorError(
        404,
        'workspace_path_not_found',
        'Requested workspace directory does not exist.'
      );
    }
    if (code === 'ENOTDIR') {
      throw new WorkerInspectorError(
        400,
        'workspace_not_a_directory',
        'Requested workspace path is not a directory.'
      );
    }
    throw error;
  }

  const treeData = readTreeEntriesFromPinnedCwd(
    rootPin.canonicalRoot,
    openedTarget.targetDir,
    payload.relativePath,
    names,
    rootPin.projectContextAuthorized,
    gitInternalDirs
  );

  const rootValidity = verifyWorkspaceRootIdentity(
    payload.directory,
    rootPin.canonicalRoot,
    rootPin.rootStat,
    rootPin.matchedRoot
  );
  const targetLstat = (() => {
    try {
      const currentLstat = fs.lstatSync(openedTarget.targetDir);
      return (
        !currentLstat.isSymbolicLink() &&
        currentLstat.isDirectory() &&
        sameFileIdentity(currentLstat, openedTarget.targetStat)
      );
    } catch {
      return false;
    }
  })();

  if (rootValidity !== 'ok' || !targetLstat) {
    throw new WorkerInspectorError(
      400,
      'workspace_symlink_refused',
      'Workspace directory changed or became a symbolic link during inspection.'
    );
  }

  return {
    outcome: 'ready',
    entries: treeData.entries,
    totalEntries: treeData.totalEntries
  };
}

const PREVIEW_IMAGE_SPECS = {
  '.png': { mime: 'image/png', maxBytes: ${MAX_IMAGE_PREVIEW_BYTES} },
  '.jpg': { mime: 'image/jpeg', maxBytes: ${MAX_IMAGE_PREVIEW_BYTES} },
  '.jpeg': { mime: 'image/jpeg', maxBytes: ${MAX_IMAGE_PREVIEW_BYTES} },
  '.webp': { mime: 'image/webp', maxBytes: ${MAX_IMAGE_PREVIEW_BYTES} },
  '.gif': { mime: 'image/gif', maxBytes: ${MAX_IMAGE_PREVIEW_BYTES} },
  '.svg': { mime: 'image/svg+xml', maxBytes: ${MAX_SVG_PREVIEW_BYTES} }
};

function trimIncompleteUtf8TailWorker(buffer) {
  let end = buffer.length;
  for (let back = 1; back <= 3 && back <= end; back += 1) {
    const b = buffer[end - back];
    if ((b & 0xc0) !== 0x80) {
      let seqLen = 1;
      if ((b & 0xe0) === 0xc0) seqLen = 2;
      else if ((b & 0xf0) === 0xe0) seqLen = 3;
      else if ((b & 0xf8) === 0xf0) seqLen = 4;
      if (back < seqLen) {
        end -= back;
      }
      break;
    }
  }
  return buffer.subarray(0, end);
}

function pinAndWalkAuthorizedTargetSegments(
  directory,
  authorizedRoots,
  relativePath,
  options
) {
  let rootLstat;
  try {
    rootLstat = fs.lstatSync(directory);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') {
      throw new WorkerInspectorError(409, 'directory_missing', 'Chat workspace directory does not exist.');
    }
    if (code === 'ENOTDIR' || code === 'ELOOP') {
      throw new WorkerInspectorError(409, 'not_a_directory', 'Chat workspace path is not a directory.');
    }
    throw error;
  }
  if (rootLstat.isSymbolicLink()) {
    throw new WorkerInspectorError(
      403,
      'workspace_symlink_refused',
      'Chat workspace root cannot be a symbolic link.'
    );
  }

  const rootPin = resolveAndPinWorkspaceRootWithAuthorization(directory, authorizedRoots);
  if (!rootPin.ok) {
    throw new WorkerInspectorError(409, rootPin.reasonCode, rootPin.message);
  }
  if (rootPin.matchedRoot === undefined) {
    const anyWithin = (authorizedRoots.pinnedRoots || []).some((pinned) =>
      isWithinDirectory(pinned.canonicalPath, rootPin.canonicalRoot)
    );
    if (anyWithin) {
      throw new WorkerInspectorError(
        403,
        'workspace_symlink_refused',
        'Symbolic links cannot be traversed or opened in workspace access.'
      );
    }
    throw new WorkerInspectorError(
      403,
      'project_not_authorized',
      'Chat workspace directory is outside authorized roots.'
    );
  }

  const ancestors = [
    { path: rootPin.canonicalRoot, dev: rootPin.rootStat.dev, ino: rootPin.rootStat.ino }
  ];
  if (relativePath === undefined) {
    return {
      rootPin,
      ancestors,
      segments: [],
      parentSegments: [],
      leafName: '',
      parentReal: rootPin.canonicalRoot,
      gitInternalDirs: []
    };
  }

  if (options.rejectGit) {
    if (!isSafeProjectRefRelativePath(relativePath)) {
      throw new WorkerInspectorError(
        400,
        'workspace_path_invalid',
        "'path' must be a valid non-empty relative POSIX path within the workspace."
      );
    }
  } else {
    const segs = relativePath.split('/');
    if (
      relativePath === '' ||
      relativePath.startsWith('/') ||
      relativePath.includes(String.fromCharCode(0)) ||
      relativePath.includes(path.win32.sep) ||
      segs.some((seg) => seg === '' || seg === '.' || seg === '..')
    ) {
      throw new WorkerInspectorError(
        400,
        'workspace_path_invalid',
        "'path' must be a non-empty relative POSIX path within the workspace."
      );
    }
  }

  const segments = relativePath.split('/');
  if (options.rejectGit && segments.some((seg) => seg.toLowerCase() === '.git')) {
    throw new WorkerInspectorError(
      400,
      'workspace_path_invalid',
      'Git internal directories cannot be inspected.'
    );
  }

  const parentSegments = segments.slice(0, -1);
  const leafName = segments[segments.length - 1];
  const gitInternalDirs = options.rejectGit ? readGitInternalDirsFailClosed() : [];
  let cursorPath = rootPin.canonicalRoot;

  for (const segment of parentSegments) {
    const step = stepIntoDirectorySegmentNoFollow(segment);
    if (!step.ok) {
      if (step.reason === 'missing') {
        throw new WorkerInspectorError(
          404,
          'workspace_path_not_found',
          'Target path does not exist inside the chat workspace.'
        );
      }
      if (step.reason === 'symlink' || step.reason === 'identity_changed') {
        throw new WorkerInspectorError(
          403,
          'workspace_symlink_refused',
          'Symbolic links cannot be traversed or opened in workspace access.'
        );
      }
      throw new WorkerInspectorError(
        400,
        'workspace_path_invalid',
        'Parent segment is not a directory.'
      );
    }
    cursorPath = path.join(cursorPath, segment);
    const cwdReal = fs.realpathSync('.');
    if (
      cwdReal !== cursorPath ||
      !isWithinDirectory(rootPin.canonicalRoot, cwdReal) ||
      (options.rejectGit &&
        (hasCaseInsensitiveGitSegment(rootPin.canonicalRoot, cwdReal) ||
          isInsideAnyDirectory(cwdReal, gitInternalDirs)))
    ) {
      throw new WorkerInspectorError(
        403,
        'workspace_symlink_refused',
        'Target resolves outside the chat workspace.'
      );
    }
    ancestors.push({ path: cwdReal, dev: step.stat.dev, ino: step.stat.ino });
  }

  const parentReal = parentSegments.length === 0 ? rootPin.canonicalRoot : fs.realpathSync('.');
  if (
    parentReal !== cursorPath ||
    !isWithinDirectory(rootPin.canonicalRoot, parentReal) ||
    (options.rejectGit &&
      (hasCaseInsensitiveGitSegment(rootPin.canonicalRoot, parentReal) ||
        isInsideAnyDirectory(parentReal, gitInternalDirs) ||
        isGitInternalChildEntryName(parentReal, leafName, gitInternalDirs)))
  ) {
    throw new WorkerInspectorError(
      403,
      'workspace_symlink_refused',
      'Target resolves outside the authorized workspace.'
    );
  }

  return {
    rootPin,
    ancestors,
    segments,
    parentSegments,
    leafName,
    parentReal,
    gitInternalDirs
  };
}

function resolveFallbackRelativeFile(payload, rejectGit) {
  const rootPin = resolveAndPinWorkspaceRootWithAuthorization(
    payload.directory,
    payload.authorizedRoots
  );
  if (!rootPin.ok) {
    throw new WorkerInspectorError(409, rootPin.reasonCode, rootPin.message);
  }
  if (rootPin.matchedRoot === undefined) {
    throw new WorkerInspectorError(
      403,
      'project_not_authorized',
      'Chat workspace directory is outside authorized roots.'
    );
  }

  const rawRelativePath = payload.relativePath;
  const segments = rawRelativePath.split('/');
  const canonicalBase = path.basename(rootPin.canonicalRoot).toLowerCase();
  const rawBase = path.basename(path.resolve(String(payload.directory))).toLowerCase();
  if (
    segments.length >= 2 &&
    (segments[0].toLowerCase() === canonicalBase || segments[0].toLowerCase() === rawBase)
  ) {
    return { kind: 'direct', path: segments.slice(1).join('/') };
  }

  if (segments.length !== 1) {
    return null;
  }

  const targetName = segments[0];
  const targetLower = targetName.toLowerCase();
  if (targetLower === '.git') {
    return null;
  }

  const gitInternalDirs = rejectGit ? readGitInternalDirsFailClosed() : [];
  const MAX_BFS_DEPTH = 6;
  const MAX_BFS_ENTRIES = 1500;
  const queue = [{ segments: [], depth: 0 }];
  let scanned = 0;
  const exactMatches = [];
  const ciMatches = [];

  while (queue.length > 0 && scanned < MAX_BFS_ENTRIES) {
    const current = queue.shift();
    const repin = pinDirectCanonicalDirectory(
      rootPin.canonicalRoot,
      rootPin.rootStat,
      undefined
    );
    if (!repin.ok) break;

    let dirOk = true;
    let cursorPath = rootPin.canonicalRoot;
    for (const seg of current.segments) {
      const step = stepIntoDirectorySegmentNoFollow(seg);
      if (!step.ok) {
        dirOk = false;
        break;
      }
      cursorPath = path.join(cursorPath, seg);
      const cwdReal = fs.realpathSync('.');
      if (
        cwdReal !== cursorPath ||
        !isWithinDirectory(rootPin.canonicalRoot, cwdReal) ||
        hasCaseInsensitiveGitSegment(rootPin.canonicalRoot, cwdReal) ||
        isInsideAnyDirectory(cwdReal, gitInternalDirs)
      ) {
        dirOk = false;
        break;
      }
    }
    if (!dirOk) continue;

    let names;
    try {
      names = fs.readdirSync('.');
    } catch {
      continue;
    }
    names.sort();

    const parentReal =
      current.segments.length === 0 ? rootPin.canonicalRoot : fs.realpathSync('.');
    for (const name of names) {
      if (scanned >= MAX_BFS_ENTRIES) break;
      scanned += 1;
      if (
        name.toLowerCase() === '.git' ||
        isGitInternalChildEntryName(parentReal, name, gitInternalDirs)
      ) {
        continue;
      }
      let st;
      try {
        st = fs.lstatSync(name);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (HEAVY_DIRECTORY_NAMES.has(name)) continue;
        if (gitInternalDirs.length > 0) {
          try {
            if (isInsideAnyDirectory(fs.realpathSync(name), gitInternalDirs)) {
              continue;
            }
          } catch {
            continue;
          }
        }
        if (current.depth < MAX_BFS_DEPTH) {
          queue.push({ segments: current.segments.concat(name), depth: current.depth + 1 });
        }
      } else if (st.isFile()) {
        const relPath =
          current.segments.length === 0 ? name : current.segments.join('/') + '/' + name;
        if (name === targetName) {
          exactMatches.push(relPath);
          if (exactMatches.length >= 3) break;
        }
        if (name.toLowerCase() === targetLower) {
          ciMatches.push(relPath);
        }
      }
    }
    if (exactMatches.length >= 3) break;
  }

  if (exactMatches.length === 1) {
    return { kind: 'resolved', path: exactMatches[0] };
  }
  if (exactMatches.length >= 2) {
    throw new WorkerInspectorError(
      409,
      'workspace_path_ambiguous',
      '工作区存在多个同名文件：' + exactMatches.slice(0, 3).join('、') + '，请从右侧文件树选择具体文件。'
    );
  }
  if (ciMatches.length === 1) {
    return { kind: 'resolved', path: ciMatches[0] };
  }
  if (ciMatches.length >= 2) {
    throw new WorkerInspectorError(
      409,
      'workspace_path_ambiguous',
      '工作区存在多个同名文件：' + ciMatches.slice(0, 3).join('、') + '，请从右侧文件树选择具体文件。'
    );
  }
  return null;
}

function handleFilePreviewWithRelative(payload, targetRelativePath) {
  const walked = pinAndWalkAuthorizedTargetSegments(
    payload.directory,
    payload.authorizedRoots,
    targetRelativePath,
    { rejectGit: true }
  );
  const rootPin = walked.rootPin;
  const fileName = walked.leafName;

  const parentStatBefore = fs.statSync('.');
  let fileLstat;
  try {
    fileLstat = fs.lstatSync(fileName);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') {
      throw new WorkerInspectorError(
        404,
        'workspace_path_not_found',
        'Target path does not exist inside the chat workspace.'
      );
    }
    throw new WorkerInspectorError(
      400,
      'workspace_path_invalid',
      'Unable to inspect the target workspace path.'
    );
  }

  if (fileLstat.isSymbolicLink()) {
    throw new WorkerInspectorError(
      403,
      'workspace_symlink_refused',
      'Symbolic links cannot be accessed inside the chat workspace.'
    );
  }
  if (fileLstat.isDirectory()) {
    throw new WorkerInspectorError(
      400,
      'workspace_not_a_file',
      'Preview target must be a regular file, not a directory.'
    );
  }
  if (!fileLstat.isFile()) {
    throw new WorkerInspectorError(
      403,
      'workspace_unsupported_file_type',
      'Only regular files can be previewed.'
    );
  }

  let fd;
  try {
    try {
      fd = fs.openSync(fileName, fileOpenNoFollowReadFlags());
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ELOOP') {
        throw new WorkerInspectorError(
          403,
          'workspace_symlink_refused',
          'Symbolic links cannot be accessed inside the chat workspace.'
        );
      }
      if (code === 'ENOENT') {
        throw new WorkerInspectorError(
          404,
          'workspace_path_not_found',
          'Target path does not exist inside the chat workspace.'
        );
      }
      throw error;
    }

    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new WorkerInspectorError(
        403,
        'workspace_unsupported_file_type',
        'Only regular files can be previewed.'
      );
    }
    if (!sameFileIdentity(fdStat, fileLstat)) {
      throw new WorkerInspectorError(
        403,
        'workspace_symlink_refused',
        'Target file identity changed before opening.'
      );
    }

    const ext = path.extname(fileName).toLowerCase();
    const imageSpec = PREVIEW_IMAGE_SPECS[ext];
    let result;

    if (imageSpec !== undefined) {
      if (fdStat.size > imageSpec.maxBytes) {
        throw new WorkerInspectorError(
          413,
          'workspace_preview_too_large',
          'Image preview exceeds maximum allowed size (' + imageSpec.maxBytes + ' bytes).'
        );
      }
      const buffer = Buffer.allocUnsafe(fdStat.size);
      let offset = 0;
      while (offset < fdStat.size) {
        const bytesRead = fs.readSync(fd, buffer, offset, fdStat.size - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      const bounded = offset === buffer.length ? buffer : buffer.subarray(0, offset);
      result = {
        kind: 'image',
        path: targetRelativePath,
        contentType: imageSpec.mime,
        sizeBytes: offset,
        base64: bounded.toString('base64')
      };
    } else {
      const probeCap = ${MAX_TEXT_PREVIEW_BYTES} + 1;
      const rawBuffer = Buffer.allocUnsafe(Math.min(probeCap, Math.max(1, fdStat.size)));
      let totalRead = 0;
      while (totalRead < probeCap) {
        const remaining = Math.min(rawBuffer.length - totalRead, probeCap - totalRead);
        if (remaining <= 0) break;
        const chunk = fs.readSync(fd, rawBuffer, totalRead, remaining, totalRead);
        if (chunk === 0) break;
        totalRead += chunk;
      }
      const truncated =
        totalRead > ${MAX_TEXT_PREVIEW_BYTES} || fdStat.size > ${MAX_TEXT_PREVIEW_BYTES};
      const bounded = rawBuffer.subarray(0, Math.min(totalRead, ${MAX_TEXT_PREVIEW_BYTES}));
      if (bounded.includes(0)) {
        throw new WorkerInspectorError(
          415,
          'workspace_binary_file_unsupported',
          'Binary files cannot be previewed as text.'
        );
      }
      const decodeCandidate = truncated ? trimIncompleteUtf8TailWorker(bounded) : bounded;
      let content;
      try {
        content = strictUtf8Decoder.decode(decodeCandidate);
      } catch {
        throw new WorkerInspectorError(
          415,
          'workspace_binary_file_unsupported',
          'File is not valid UTF-8 text.'
        );
      }
      result = {
        kind: 'text',
        path: targetRelativePath,
        sizeBytes: fdStat.size,
        truncated,
        content
      };
    }

    const parentStatAfter = fs.statSync('.');
    const fileLstatAfter = fs.lstatSync(fileName);
    const rootValidity = verifyWorkspaceRootIdentity(
      payload.directory,
      rootPin.canonicalRoot,
      rootPin.rootStat,
      rootPin.matchedRoot
    );
    if (
      rootValidity !== 'ok' ||
      !sameFileIdentity(parentStatAfter, parentStatBefore) ||
      fileLstatAfter.isSymbolicLink() ||
      !fileLstatAfter.isFile() ||
      !sameFileIdentity(fileLstatAfter, fdStat)
    ) {
      throw new WorkerInspectorError(
        403,
        'workspace_symlink_refused',
        'Workspace file or parent directory identity changed during preview.'
      );
    }

    return result;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function handleFilePreview(payload) {
  try {
    return handleFilePreviewWithRelative(payload, payload.relativePath);
  } catch (error) {
    if (!(error instanceof WorkerInspectorError) || error.code !== 'workspace_path_not_found') {
      throw error;
    }
    const fallback = resolveFallbackRelativeFile(payload, true);
    if (fallback === null) {
      throw error;
    }
    return handleFilePreviewWithRelative(payload, fallback.path);
  }
}

function handleBrowse(payload) {
  const validRoots = (payload.explicitRoots || []).filter(isPinnedRootValidSync);
  const roots = validRoots.map((root) => ({
    path: root.canonicalPath,
    name: path.basename(root.canonicalPath) || root.canonicalPath
  }));

  if (roots.length === 0) {
    if (payload.rawPath !== undefined) {
      throw new WorkerInspectorError(
        403,
        'project_not_authorized',
        'No authorized project roots are configured on this server.'
      );
    }
    return {
      authorized: false,
      currentPath: null,
      parentPath: null,
      roots: [],
      directories: []
    };
  }

  if (payload.rawPath === undefined) {
    return {
      authorized: true,
      currentPath: null,
      parentPath: null,
      roots,
      directories: []
    };
  }

  const rawPath = payload.rawPath;
  if (
    rawPath.trim() === '' ||
    rawPath.includes(String.fromCharCode(0)) ||
    rawPath.includes(path.win32.sep) ||
    !path.isAbsolute(rawPath)
  ) {
    throw new WorkerInspectorError(
      400,
      'workspace_path_invalid',
      "'path' must be an absolute directory path inside an authorized root."
    );
  }
  const trimmedRaw = rawPath.length > 1 && rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath;
  if (
    trimmedRaw.split('/').slice(1).some((seg) => seg === '' || seg === '.' || seg === '..')
  ) {
    throw new WorkerInspectorError(
      400,
      'workspace_path_invalid',
      "'path' must not contain empty, '.' or '..' traversal segments."
    );
  }

  const resolvedRaw = path.resolve(rawPath);
  let matchedRoot;
  let matchedPrefix = '';
  for (const root of validRoots) {
    const prefixes =
      root.resolvedPath === undefined ? [root.canonicalPath] : [root.canonicalPath, root.resolvedPath];
    for (const prefix of prefixes) {
      if (isWithinDirectory(prefix, resolvedRaw) && prefix.length > matchedPrefix.length) {
        matchedRoot = root;
        matchedPrefix = prefix;
      }
    }
  }
  if (matchedRoot === undefined) {
    throw new WorkerInspectorError(
      403,
      'project_not_authorized',
      'Requested directory is outside configured authorized project roots.'
    );
  }

  const relFromRoot = path.relative(matchedPrefix, resolvedRaw);
  const rootToTargetSegments = relFromRoot === '' ? [] : relFromRoot.split(path.sep).filter(Boolean);
  if (
    path.isAbsolute(relFromRoot) ||
    relFromRoot === '..' ||
    relFromRoot.startsWith('..' + path.sep) ||
    rootToTargetSegments.some((seg) => seg === '' || seg === '.' || seg === '..')
  ) {
    throw new WorkerInspectorError(
      400,
      'workspace_path_invalid',
      "'path' must remain cleanly within an authorized root without traversal segments."
    );
  }

  const rootPin = pinDirectCanonicalDirectory(matchedRoot.canonicalPath, matchedRoot, undefined);
  if (!rootPin.ok) {
    throw new WorkerInspectorError(403, 'workspace_symlink_refused', rootPin.message);
  }
  if (
    matchedPrefix !== matchedRoot.canonicalPath &&
    fs.realpathSync(matchedPrefix) !== matchedRoot.canonicalPath
  ) {
    throw new WorkerInspectorError(
      403,
      'workspace_symlink_refused',
      'Configured root alias resolved to an unexpected directory.'
    );
  }

  let lastStat = rootPin.stat;
  let cursor = matchedRoot.canonicalPath;
  for (const segment of rootToTargetSegments) {
    const step = stepIntoDirectorySegmentNoFollow(segment);
    if (!step.ok) {
      if (step.reason === 'missing') {
        throw new WorkerInspectorError(
          404,
          'workspace_path_not_found',
          'Requested directory does not exist.'
        );
      }
      if (step.reason === 'symlink' || step.reason === 'identity_changed') {
        throw new WorkerInspectorError(
          403,
          'workspace_symlink_refused',
          'Symbolic links cannot be traversed or opened in workspace access.'
        );
      }
      throw new WorkerInspectorError(
        400,
        'workspace_not_a_directory',
        'Requested path is not a directory.'
      );
    }
    cursor = path.join(cursor, segment);
    if (fs.realpathSync('.') !== cursor || !isWithinDirectory(matchedRoot.canonicalPath, cursor)) {
      throw new WorkerInspectorError(
        403,
        'workspace_symlink_refused',
        'Requested directory resolves outside its authorized root.'
      );
    }
    lastStat = step.stat;
  }

  const canonicalTarget = cursor;
  if (fs.realpathSync('.') !== canonicalTarget) {
    throw new WorkerInspectorError(
      403,
      'workspace_symlink_refused',
      'Requested directory identity changed during traversal.'
    );
  }

  const dirents = fs.readdirSync('.', { withFileTypes: true });
  const items = [];
  for (const dirent of dirents) {
    if (dirent.name.startsWith('.')) continue;
    try {
      const childLstat = fs.lstatSync(dirent.name);
      if (childLstat.isSymbolicLink() || !childLstat.isDirectory()) continue;
      items.push({ name: dirent.name, path: path.join(canonicalTarget, dirent.name) });
    } catch {
      continue;
    }
  }
  items.sort((left, right) => left.name.localeCompare(right.name));

  const postStat = fs.statSync('.');
  if (
    !postStat.isDirectory() ||
    !sameFileIdentity(postStat, lastStat) ||
    fs.realpathSync('.') !== canonicalTarget ||
    !isPinnedRootValidSync(matchedRoot)
  ) {
    throw new WorkerInspectorError(
      403,
      'workspace_symlink_refused',
      'Directory identity changed during browse inspection.'
    );
  }

  const parentPath =
    canonicalTarget === matchedRoot.canonicalPath ? null : path.dirname(canonicalTarget);

  return {
    authorized: true,
    currentPath: canonicalTarget,
    parentPath,
    roots,
    directories: items.slice(0, ${MAX_BROWSE_DIRECTORIES}),
    ...(items.length > ${MAX_BROWSE_DIRECTORIES} ? { truncated: true } : {})
  };
}

function handleResolveTargetWithRelative(payload, targetRelativePath) {
  const walked = pinAndWalkAuthorizedTargetSegments(
    payload.directory,
    payload.authorizedRoots,
    targetRelativePath,
    { rejectGit: false }
  );
  const rootPin = walked.rootPin;

  if (targetRelativePath === undefined) {
    if (payload.requireFile) {
      throw new WorkerInspectorError(
        400,
        'workspace_path_invalid',
        "'path' is required for file preview."
      );
    }
    const rootValidity = verifyWorkspaceRootIdentity(
      payload.directory,
      rootPin.canonicalRoot,
      rootPin.rootStat,
      rootPin.matchedRoot
    );
    if (rootValidity !== 'ok') {
      throw new WorkerInspectorError(
        403,
        'workspace_symlink_refused',
        'Workspace root identity changed during inspection.'
      );
    }
    return {
      targetPath: rootPin.canonicalRoot,
      isDirectory: true,
      relativePath: '',
      sizeBytes: 0,
      pinnedChain: walked.ancestors
    };
  }

  const leafName = walked.leafName;
  const parentStatBefore = fs.statSync('.');
  let targetLstat;
  try {
    targetLstat = fs.lstatSync(leafName);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') {
      throw new WorkerInspectorError(
        404,
        'workspace_path_not_found',
        'Target path does not exist inside the chat workspace.'
      );
    }
    throw new WorkerInspectorError(
      400,
      'workspace_path_invalid',
      'Unable to inspect the target workspace path.'
    );
  }

  if (targetLstat.isSymbolicLink()) {
    throw new WorkerInspectorError(
      403,
      'workspace_symlink_refused',
      'Symbolic links cannot be accessed inside the chat workspace.'
    );
  }

  if (targetLstat.isDirectory()) {
    if (payload.requireFile) {
      throw new WorkerInspectorError(
        400,
        'workspace_not_a_file',
        'Preview target must be a regular file, not a directory.'
      );
    }
    const step = stepIntoDirectorySegmentNoFollow(leafName);
    if (!step.ok) {
      throw new WorkerInspectorError(
        403,
        'workspace_symlink_refused',
        'Symbolic links cannot be traversed or opened in workspace access.'
      );
    }
    const targetReal = fs.realpathSync('.');
    const expectedPath = path.join(walked.parentReal, leafName);
    const rootValidity = verifyWorkspaceRootIdentity(
      payload.directory,
      rootPin.canonicalRoot,
      rootPin.rootStat,
      rootPin.matchedRoot
    );
    if (
      rootValidity !== 'ok' ||
      targetReal !== expectedPath ||
      !isWithinDirectory(rootPin.canonicalRoot, targetReal)
    ) {
      throw new WorkerInspectorError(
        403,
        'workspace_symlink_refused',
        'Target resolves outside the chat workspace.'
      );
    }
    const targetLstatAfter = fs.lstatSync('.');
    if (!sameFileIdentity(targetLstatAfter, step.stat)) {
      throw new WorkerInspectorError(
        403,
        'workspace_symlink_refused',
        'Target directory identity changed during inspection.'
      );
    }
    return {
      targetPath: targetReal,
      isDirectory: true,
      relativePath: targetRelativePath,
      sizeBytes: step.stat.size,
      pinnedChain: [...walked.ancestors, { path: targetReal, dev: step.stat.dev, ino: step.stat.ino }]
    };
  }

  if (!targetLstat.isFile()) {
    throw new WorkerInspectorError(
      403,
      'workspace_unsupported_file_type',
      payload.requireFile
        ? 'Only regular files can be previewed.'
        : 'Only regular files or directories can be opened locally.'
    );
  }

  let fd;
  try {
    try {
      fd = fs.openSync(leafName, fileOpenNoFollowReadFlags());
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ELOOP') {
        throw new WorkerInspectorError(
          403,
          'workspace_symlink_refused',
          'Symbolic links cannot be accessed inside the chat workspace.'
        );
      }
      if (code === 'ENOENT') {
        throw new WorkerInspectorError(
          404,
          'workspace_path_not_found',
          'Target path does not exist inside the chat workspace.'
        );
      }
      throw error;
    }
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new WorkerInspectorError(
        403,
        'workspace_unsupported_file_type',
        'Only regular files or directories can be opened locally.'
      );
    }
    const targetReal = fs.realpathSync(leafName);
    const expectedPath = path.join(walked.parentReal, leafName);
    const parentStatAfter = fs.statSync('.');
    const fileLstatAfter = fs.lstatSync(leafName);
    const rootValidity = verifyWorkspaceRootIdentity(
      payload.directory,
      rootPin.canonicalRoot,
      rootPin.rootStat,
      rootPin.matchedRoot
    );
    if (
      rootValidity !== 'ok' ||
      targetReal !== expectedPath ||
      !isWithinDirectory(rootPin.canonicalRoot, targetReal) ||
      !sameFileIdentity(parentStatAfter, parentStatBefore) ||
      fileLstatAfter.isSymbolicLink() ||
      !fileLstatAfter.isFile() ||
      !sameFileIdentity(fileLstatAfter, fdStat)
    ) {
      throw new WorkerInspectorError(
        403,
        'workspace_symlink_refused',
        'Target file or parent identity changed during inspection.'
      );
    }
    return {
      targetPath: targetReal,
      isDirectory: false,
      relativePath: targetRelativePath,
      sizeBytes: fdStat.size,
      pinnedChain: [...walked.ancestors, { path: targetReal, dev: fdStat.dev, ino: fdStat.ino }]
    };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function handleFileDiff(payload) {
  const rootPin = resolveAndPinWorkspaceRootWithAuthorization(
    payload.directory,
    payload.authorizedRoots
  );
  if (!rootPin.ok) {
    throw new WorkerInspectorError(409, rootPin.reasonCode, rootPin.message);
  }
  if (payload.authorizedRoots.hasExplicitProjectRoots && !rootPin.projectContextAuthorized) {
    throw new WorkerInspectorError(
      403,
      'project_not_authorized',
      'Chat workspace directory is outside authorized roots.'
    );
  }

  const targetRelativePath = String(payload.relativePath || '');
  const segs = targetRelativePath.split('/');
  if (
    targetRelativePath === '' ||
    targetRelativePath.startsWith('/') ||
    targetRelativePath.includes(String.fromCharCode(0)) ||
    targetRelativePath.includes(path.win32.sep) ||
    segs.some((seg) => seg === '' || seg === '.' || seg === '..')
  ) {
    throw new WorkerInspectorError(
      400,
      'workspace_path_invalid',
      "'path' must be a valid non-empty relative POSIX path within the workspace."
    );
  }
  if (segs.some((seg) => seg.toLowerCase() === '.git')) {
    throw new WorkerInspectorError(
      400,
      'workspace_path_invalid',
      'Git internal directories cannot be inspected.'
    );
  }

  const gitInternalDirs = readGitInternalDirsFailClosed();
  const parentSegs = segs.slice(0, -1);
  const leafName = segs[segs.length - 1];
  let cursorPath = rootPin.canonicalRoot;
  let allParentsPresent = true;
  for (const segment of parentSegs) {
    const step = stepIntoDirectorySegmentNoFollow(segment);
    if (!step.ok) {
      if (step.reason === 'missing') {
        allParentsPresent = false;
        break;
      }
      if (step.reason === 'symlink' || step.reason === 'identity_changed') {
        throw new WorkerInspectorError(
          403,
          'workspace_symlink_refused',
          'Symbolic links cannot be traversed or opened in workspace access.'
        );
      }
      throw new WorkerInspectorError(400, 'workspace_path_invalid', 'Parent segment is not a directory.');
    }
    cursorPath = path.join(cursorPath, segment);
    const cwdReal = fs.realpathSync('.');
    if (
      cwdReal !== cursorPath ||
      !isWithinDirectory(rootPin.canonicalRoot, cwdReal) ||
      hasCaseInsensitiveGitSegment(rootPin.canonicalRoot, cwdReal) ||
      isInsideAnyDirectory(cwdReal, gitInternalDirs)
    ) {
      throw new WorkerInspectorError(
        403,
        'workspace_symlink_refused',
        'Target resolves outside the chat workspace.'
      );
    }
  }

  let leafOnDisk = false;
  if (allParentsPresent) {
    try {
      const leafLstat = fs.lstatSync(leafName);
      if (leafLstat.isSymbolicLink()) {
        throw new WorkerInspectorError(
          403,
          'workspace_symlink_refused',
          'Symbolic links cannot be accessed inside the chat workspace.'
        );
      }
      if (leafLstat.isDirectory()) {
        throw new WorkerInspectorError(
          400,
          'workspace_not_a_file',
          'Diff target must be a regular file, not a directory.'
        );
      }
      if (!leafLstat.isFile()) {
        throw new WorkerInspectorError(
          403,
          'workspace_unsupported_file_type',
          'Only regular files can be diffed.'
        );
      }
      leafOnDisk = true;
    } catch (error) {
      if (error instanceof WorkerInspectorError) throw error;
      if (errorCode(error) !== 'ENOENT') {
        throw new WorkerInspectorError(400, 'workspace_path_invalid', 'Unable to inspect the target workspace path.');
      }
    }
  }

  const repin = pinDirectCanonicalDirectory(rootPin.canonicalRoot, rootPin.rootStat, undefined);
  if (!repin.ok) {
    throw new WorkerInspectorError(403, 'workspace_symlink_refused', 'Workspace root identity changed.');
  }

  const toplevelProbe = readSingleGitPathSync('--show-toplevel');
  const gitDirProbe = readSingleGitPathSync('--git-dir');
  const gitCommonDirProbe = readSingleGitPathSync('--git-common-dir');
  if (!toplevelProbe.ok || !gitDirProbe.ok || !gitCommonDirProbe.ok) {
    if (!leafOnDisk) {
      throw new WorkerInspectorError(404, 'workspace_path_not_found', 'Target path does not exist inside the chat workspace.');
    }
    return {
      path: targetRelativePath,
      status: 'unavailable',
      untracked: false,
      truncated: false,
      reasonCode: 'not_git_repo'
    };
  }

  let realWorktreeRoot;
  let realGitDir;
  let realGitCommonDir;
  try {
    realWorktreeRoot = fs.realpathSync(toplevelProbe.raw);
    realGitDir = fs.realpathSync(gitDirProbe.raw);
    realGitCommonDir = fs.realpathSync(gitCommonDirProbe.raw);
  } catch {
    return {
      path: targetRelativePath,
      status: 'unavailable',
      untracked: false,
      truncated: false,
      reasonCode: 'git_status_failed'
    };
  }

  if (!isWithinDirectory(realWorktreeRoot, rootPin.canonicalRoot)) {
    return {
      path: targetRelativePath,
      status: 'unavailable',
      untracked: false,
      truncated: false,
      reasonCode: 'outside_git_worktree'
    };
  }
  if (
    payload.authorizedRoots.hasExplicitProjectRoots &&
    (rootPin.matchedRoot === undefined ||
      !isWithinDirectory(rootPin.matchedRoot.canonicalPath, realWorktreeRoot))
  ) {
    throw new WorkerInspectorError(
      403,
      'project_not_authorized',
      'Git worktree root extends outside the authorized project root.'
    );
  }

  if (!isGitFsmonitorBooleanSupported()) {
    return {
      path: targetRelativePath,
      status: 'unavailable',
      untracked: false,
      truncated: false,
      reasonCode: 'git_diff_failed'
    };
  }

  const repoConfigPath = path.join(realGitCommonDir, 'config');
  if (isNonSymlinkRegularFile(repoConfigPath) !== true) {
    return {
      path: targetRelativePath,
      status: 'unavailable',
      untracked: false,
      truncated: false,
      reasonCode: 'git_diff_failed'
    };
  }

  const configRes = runGitSync(['config', '--file', repoConfigPath, '--no-includes', '--list', '-z']);
  if (!configRes.ok) {
    return {
      path: targetRelativePath,
      status: 'unavailable',
      untracked: false,
      truncated: false,
      reasonCode: 'git_diff_failed'
    };
  }

  const headInfo = readLightweightHeadInfo();
  const builtConfig = buildSafeGitConfigAndUpstream(configRes.stdout, headInfo.branch);
  if (builtConfig === null) {
    return {
      path: targetRelativePath,
      status: 'unavailable',
      untracked: false,
      truncated: false,
      reasonCode: 'git_diff_failed'
    };
  }

  let prepared = null;
  try {
    prepared = prepareSafeGitDir(
      realGitDir,
      realGitCommonDir,
      builtConfig.configText,
      payload.scratchDir
    );
    if (prepared === null) {
      return {
        path: targetRelativePath,
        status: 'unavailable',
        untracked: false,
        truncated: false,
        reasonCode: 'git_diff_failed'
      };
    }

    const workTreeForGit = path.relative(rootPin.canonicalRoot, realWorktreeRoot) || '.';
    const gitEnv = {
      GIT_DIR: prepared.safeGitDir,
      GIT_WORK_TREE: workTreeForGit,
      GIT_INDEX_FILE: prepared.indexFilePath,
      GIT_OBJECT_DIRECTORY: prepared.objectDirectory
    };

    const absTarget = path.join(rootPin.canonicalRoot, ...segs);
    const relFromWorktree = path.relative(realWorktreeRoot, absTarget);
    const pathInWorktree =
      path.sep === '/' ? relFromWorktree : relFromWorktree.split(path.sep).join('/');
    if (
      pathInWorktree === '' ||
      pathInWorktree === '..' ||
      pathInWorktree.startsWith('../') ||
      path.isAbsolute(pathInWorktree)
    ) {
      throw new WorkerInspectorError(
        400,
        'workspace_path_invalid',
        'Target path escapes Git worktree.'
      );
    }

    const hasHead = runGitSync(['rev-parse', '--verify', '--quiet', 'HEAD'], gitEnv).ok;
    const isTracked = runGitSync(
      [...SAFE_FSMONITOR_STATUS_ARGS, 'ls-files', '--error-unmatch', '--', pathInWorktree],
      gitEnv
    ).ok;
    const inHead =
      !isTracked &&
      hasHead &&
      runGitSync(['cat-file', '-e', 'HEAD:' + pathInWorktree], gitEnv).ok;

    if (isTracked || inHead) {
      const diffArgs = [
        ...SAFE_FSMONITOR_STATUS_ARGS,
        'diff',
        '--no-ext-diff',
        '--no-color',
        ...(hasHead ? ['HEAD'] : []),
        '--',
        pathInWorktree
      ];
      const diffRes = runGitSync(diffArgs, gitEnv);
      if (!diffRes.ok) {
        return {
          path: targetRelativePath,
          status: diffRes.reason === 'overflow' ? 'too_large' : 'unavailable',
          untracked: false,
          truncated: diffRes.reason === 'overflow',
          reasonCode: diffRes.reason === 'overflow' ? 'diff_too_large' : 'git_diff_failed'
        };
      }
      const patchText = diffRes.stdout;
      if (Buffer.byteLength(patchText, 'utf8') > ${MAX_TEXT_PREVIEW_BYTES}) {
        return {
          path: targetRelativePath,
          status: 'too_large',
          untracked: false,
          truncated: true,
          reasonCode: 'diff_too_large'
        };
      }
      if (
        (!patchText.includes('@@ ') && /^Binary files .+ differ$/m.test(patchText)) ||
        (!patchText.includes('@@ ') && patchText.includes('GIT binary patch'))
      ) {
        return {
          path: targetRelativePath,
          status: 'binary',
          untracked: false,
          truncated: false,
          reasonCode: 'binary_file'
        };
      }
      if (patchText.trim() === '') {
        return {
          path: targetRelativePath,
          status: 'empty',
          untracked: false,
          truncated: false
        };
      }
      return {
        path: targetRelativePath,
        status: 'ready',
        untracked: false,
        truncated: false,
        patch: patchText
      };
    }

    if (!leafOnDisk) {
      throw new WorkerInspectorError(
        404,
        'workspace_path_not_found',
        'Target path does not exist inside the chat workspace.'
      );
    }

    const walked = pinAndWalkAuthorizedTargetSegments(
      payload.directory,
      payload.authorizedRoots,
      targetRelativePath,
      { rejectGit: true }
    );
    const parentStatBefore = fs.statSync('.');
    const fileLstat = fs.lstatSync(walked.leafName);
    if (fileLstat.isSymbolicLink() || !fileLstat.isFile()) {
      throw new WorkerInspectorError(
        403,
        fileLstat.isSymbolicLink() ? 'workspace_symlink_refused' : 'workspace_unsupported_file_type',
        'Untracked file must be a regular non-symlink file.'
      );
    }
    let fd;
    try {
      fd = fs.openSync(walked.leafName, fileOpenNoFollowReadFlags());
      const fdStat = fs.fstatSync(fd);
      if (!fdStat.isFile() || !sameFileIdentity(fdStat, fileLstat)) {
        throw new WorkerInspectorError(
          403,
          'workspace_symlink_refused',
          'Target file identity changed before opening.'
        );
      }
      if (fdStat.size > ${MAX_TEXT_PREVIEW_BYTES}) {
        return {
          path: targetRelativePath,
          status: 'too_large',
          untracked: true,
          truncated: true,
          reasonCode: 'diff_too_large'
        };
      }
      const rawBuffer = Buffer.allocUnsafe(fdStat.size);
      let offset = 0;
      while (offset < fdStat.size) {
        const bytesRead = fs.readSync(fd, rawBuffer, offset, fdStat.size - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      const bounded = offset === rawBuffer.length ? rawBuffer : rawBuffer.subarray(0, offset);
      if (bounded.includes(0)) {
        return {
          path: targetRelativePath,
          status: 'binary',
          untracked: true,
          truncated: false,
          reasonCode: 'binary_file'
        };
      }
      let content;
      try {
        content = strictUtf8Decoder.decode(bounded);
      } catch {
        return {
          path: targetRelativePath,
          status: 'binary',
          untracked: true,
          truncated: false,
          reasonCode: 'binary_file'
        };
      }
      const parentStatAfter = fs.statSync('.');
      const fileLstatAfter = fs.lstatSync(walked.leafName);
      const rootValidity = verifyWorkspaceRootIdentity(
        payload.directory,
        walked.rootPin.canonicalRoot,
        walked.rootPin.rootStat,
        walked.rootPin.matchedRoot
      );
      if (
        rootValidity !== 'ok' ||
        !sameFileIdentity(parentStatAfter, parentStatBefore) ||
        fileLstatAfter.isSymbolicLink() ||
        !fileLstatAfter.isFile() ||
        !sameFileIdentity(fileLstatAfter, fdStat)
      ) {
        throw new WorkerInspectorError(
          403,
          'workspace_symlink_refused',
          'Workspace file identity changed during diff.'
        );
      }

      const normalized = content.replace(/\\r\\n/g, '\\n');
      let patch;
      if (normalized === '') {
        patch = [
          'diff --git a/' + targetRelativePath + ' b/' + targetRelativePath,
          'new file mode 100644',
          '--- /dev/null',
          '+++ b/' + targetRelativePath,
          ''
        ].join('\\n');
      } else {
        const hasTrailingNewline = normalized.endsWith('\\n');
        const rawLines = normalized.split('\\n');
        const lines = hasTrailingNewline ? rawLines.slice(0, -1) : rawLines;
        patch = [
          'diff --git a/' + targetRelativePath + ' b/' + targetRelativePath,
          'new file mode 100644',
          '--- /dev/null',
          '+++ b/' + targetRelativePath,
          '@@ -0,0 +1,' + lines.length + ' @@',
          ...lines.map((line) => '+' + line),
          ...(hasTrailingNewline ? [] : ['\\\\ No newline at end of file'])
        ].join('\\n') + '\\n';
      }
      return {
        path: targetRelativePath,
        status: 'ready',
        untracked: true,
        truncated: false,
        patch
      };
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
    }
  } finally {
    if (prepared !== null) {
      try {
        fs.rmSync(prepared.safeGitDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

function handleResolveTarget(payload) {
  try {
    return handleResolveTargetWithRelative(payload, payload.relativePath);
  } catch (error) {
    if (
      typeof payload.relativePath !== 'string' ||
      !(error instanceof WorkerInspectorError) ||
      error.code !== 'workspace_path_not_found'
    ) {
      throw error;
    }
    const fallback = resolveFallbackRelativeFile(payload, false);
    if (fallback === null) {
      throw error;
    }
    return handleResolveTargetWithRelative(payload, fallback.path);
  }
}

try {
  const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
  const data =
    payload.mode === 'summary'
      ? handleSummary(payload)
      : payload.mode === 'file-preview'
        ? handleFilePreview(payload)
        : payload.mode === 'file-diff'
          ? handleFileDiff(payload)
          : payload.mode === 'browse'
            ? handleBrowse(payload)
            : payload.mode === 'resolve-target'
              ? handleResolveTarget(payload)
              : handleTree(payload);
  process.stdout.write(JSON.stringify({ ok: true, data }));
} catch (error) {
  if (error instanceof WorkerInspectorError) {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        kind: 'inspector_error',
        status: error.status,
        code: error.code,
        message: error.message
      })
    );
  } else {
    const msg = error && typeof error === 'object' && 'message' in error
      ? String(error.message)
      : 'Workspace inspector worker failed.';
    process.stdout.write(
      JSON.stringify({
        ok: false,
        kind: 'internal_error',
        message: msg
      })
    );
    process.exitCode = 1;
  }
}
`;

interface WorkerSummaryPayload {
  readonly mode: 'summary';
  readonly directory: string;
  readonly authorizedRoots: WorkspaceAuthorizedRoots;
}

interface WorkerTreePayload {
  readonly mode: 'tree';
  readonly directory: string;
  readonly relativePath: string;
  readonly authorizedRoots: WorkspaceAuthorizedRoots;
  readonly requireAuthorizedRoot?: boolean;
}

interface WorkerFilePreviewPayload {
  readonly mode: 'file-preview';
  readonly directory: string;
  readonly relativePath: string;
  readonly authorizedRoots: WorkspaceAuthorizedRoots;
}

interface WorkerFileDiffPayload {
  readonly mode: 'file-diff';
  readonly directory: string;
  readonly relativePath: string;
  readonly scratchDir: string;
  readonly authorizedRoots: WorkspaceAuthorizedRoots;
}

interface WorkerBrowsePayload {
  readonly mode: 'browse';
  readonly rawPath?: string;
  readonly explicitRoots: readonly PinnedAuthorizedRoot[];
}

interface WorkerResolveTargetPayload {
  readonly mode: 'resolve-target';
  readonly directory: string;
  readonly relativePath?: string;
  readonly authorizedRoots: WorkspaceAuthorizedRoots;
  readonly requireFile: boolean;
}

type WorkerFilePreviewResponse =
  | {
      readonly kind: 'image';
      readonly path: string;
      readonly contentType: string;
      readonly sizeBytes: number;
      readonly base64: string;
    }
  | {
      readonly kind: 'text';
      readonly path: string;
      readonly sizeBytes: number;
      readonly truncated: boolean;
      readonly content: string;
    };

type WorkerSummaryResponse =
  | {
      readonly outcome: 'unavailable';
      readonly reasonCode:
        | 'directory_missing'
        | 'not_a_directory'
        | 'filesystem_root_refused';
    }
  | { readonly outcome: 'unauthorized' }
  | {
      readonly outcome: 'ready';
      readonly projectContextAuthorized: boolean;
      readonly git: ChatWorkspaceGitInfo | null;
    };

interface WorkerTreeResponse {
  readonly outcome: 'ready';
  readonly entries: readonly ChatWorkspaceTreeEntry[];
  readonly totalEntries: number;
}

type WorkerEnvelope<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly kind: 'inspector_error';
      readonly status: number;
      readonly code: string;
      readonly message: string;
    }
  | { readonly ok: false; readonly kind: 'internal_error'; readonly message: string };

function buildWorkerEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of WORKER_ALLOWED_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

async function runPinnedInspectorWorker<T>(
  payload:
    | WorkerSummaryPayload
    | WorkerTreePayload
    | WorkerFilePreviewPayload
    | WorkerFileDiffPayload
    | WorkerBrowsePayload
    | WorkerResolveTargetPayload
): Promise<T> {
  const workerScratchDir = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'cwux-worker-')));
  await chmod(workerScratchDir, 0o700);
  const useProcessGroup = process.platform !== 'win32';

  try {
    return await new Promise<T>((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', PINNED_INSPECTOR_WORKER_JS], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: buildWorkerEnv(),
        detached: useProcessGroup,
        windowsHide: true
      });

      const stdoutChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let settled = false;
      let pendingAbortError: Error | undefined;
      let forceCloseTimer: ReturnType<typeof setTimeout> | undefined;

      const killWorkerProcessGroup = (): void => {
        if (useProcessGroup && typeof child.pid === 'number' && child.pid > 0) {
          try {
            process.kill(-child.pid, 'SIGKILL');
            return;
          } catch {
            // Process group may already have exited; fall back to direct child kill.
          }
        }
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore if already exited.
        }
      };

      const abortAndWaitForClose = (err: Error): void => {
        if (settled || pendingAbortError !== undefined) return;
        pendingAbortError = err;
        clearTimeout(timer);
        killWorkerProcessGroup();
        forceCloseTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(pendingAbortError);
        }, 1000);
      };

      const timer = setTimeout(() => {
        abortAndWaitForClose(new Error('Pinned workspace inspector worker timed out.'));
      }, WORKER_TIMEOUT_MS);

      child.on('error', (err) => {
        const normalized = err instanceof Error ? err : new Error(String(err));
        if (child.pid === undefined) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(normalized);
          return;
        }
        abortAndWaitForClose(normalized);
      });

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > WORKER_MAX_STDOUT_BYTES) {
          abortAndWaitForClose(
            new Error('Pinned workspace inspector output exceeded maximum buffer size.')
          );
          return;
        }
        stdoutChunks.push(chunk);
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        stderrBytes += chunk.length;
        if (stderrBytes > WORKER_MAX_STDERR_BYTES) {
          abortAndWaitForClose(new Error('Pinned workspace inspector error output exceeded limit.'));
        }
      });

      child.on('close', (exitCode) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (forceCloseTimer !== undefined) {
          clearTimeout(forceCloseTimer);
        }

        if (pendingAbortError !== undefined) {
          reject(pendingAbortError);
          return;
        }

        const rawOut = Buffer.concat(stdoutChunks).toString('utf8').trim();
        if (rawOut.length === 0) {
          reject(
            new Error(`Pinned workspace inspector exited (${String(exitCode)}) with no output.`)
          );
          return;
        }

        let parsed: WorkerEnvelope<T>;
        try {
          parsed = JSON.parse(rawOut) as WorkerEnvelope<T>;
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }

        if (!parsed.ok) {
          if (parsed.kind === 'inspector_error') {
            reject(new WorkspaceInspectorError(parsed.status, parsed.code, parsed.message));
            return;
          }
          reject(new Error(parsed.message));
          return;
        }

        resolve(parsed.data);
      });

      child.stdin?.end(
        JSON.stringify({ ...payload, scratchDir: workerScratchDir }),
        'utf8'
      );
    });
  } finally {
    await rm(workerScratchDir, { recursive: true, force: true }).catch(() => {});
  }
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
  const result = await runPinnedInspectorWorker<WorkerSummaryResponse>({
    mode: 'summary',
    directory: summary.directory,
    authorizedRoots
  });

  if (result.outcome === 'unavailable') {
    return {
      chatId: summary.chatId,
      status: 'unavailable',
      reasonCode: result.reasonCode,
      workspaceDirectory: summary.directory,
      directoryName,
      projectContextAuthorized: false,
      isGitRepo: false,
      git: null
    };
  }

  if (result.outcome === 'unauthorized') {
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

  return {
    chatId: summary.chatId,
    status: 'ready',
    workspaceDirectory: summary.directory,
    directoryName,
    projectContextAuthorized: result.projectContextAuthorized,
    isGitRepo: result.git !== null,
    git: result.git
  };
}

export interface AuthorizedDirectoryTreeResult {
  readonly relativePath: string;
  readonly entries: readonly ChatWorkspaceTreeEntry[];
  readonly totalEntries: number;
  readonly truncated: boolean;
}

function validateAuthorizedDirectoryPath(directory: string): string {
  if (
    directory === '' ||
    !directory.startsWith('/') ||
    directory.includes('\0') ||
    directory.includes('\\')
  ) {
    throw new WorkspaceInspectorError(
      400,
      'invalid_workspace_path',
      "'directory' must be a non-empty absolute POSIX path without NUL or backslashes."
    );
  }
  const segments = directory.split('/').slice(1);
  if (
    segments.some(
      (segment) => segment === '.' || segment === '..'
    )
  ) {
    throw new WorkspaceInspectorError(
      400,
      'invalid_workspace_path',
      "'directory' must not contain '.' or '..' segments."
    );
  }
  return directory;
}

export async function readAuthorizedDirectoryTree(
  directory: string,
  rawPath: string,
  authorizedRoots: WorkspaceAuthorizedRoots,
  options: { readonly requireAuthorizedRoot?: boolean } = {}
): Promise<AuthorizedDirectoryTreeResult> {
  const relativePath = validateTreeRelativePath(rawPath);
  const validatedDirectory = validateAuthorizedDirectoryPath(directory);
  const result = await runPinnedInspectorWorker<WorkerTreeResponse>({
    mode: 'tree',
    directory: validatedDirectory,
    relativePath,
    authorizedRoots,
    ...(options.requireAuthorizedRoot === true ? { requireAuthorizedRoot: true } : {})
  });
  return {
    relativePath,
    entries: result.entries,
    totalEntries: result.totalEntries,
    truncated: result.totalEntries > MAX_TREE_ENTRIES
  };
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

  const result = await readAuthorizedDirectoryTree(
    summary.directory,
    relativePath,
    authorizedRoots
  );

  return {
    chatId: summary.chatId,
    status: 'ready',
    relativePath: result.relativePath,
    entries: result.entries,
    totalEntries: result.totalEntries,
    truncated: result.truncated
  };
}

export interface WorkspaceDirectoryItem {
  readonly name: string;
  readonly path: string;
}

export interface WorkspaceQuickLocation {
  readonly label: string;
  readonly path: string;
}

export interface WorkspaceDirectoriesBrowseResult {
  readonly authorized: boolean;
  readonly currentPath: string | null;
  readonly parentPath: string | null;
  readonly roots: readonly WorkspaceDirectoryItem[];
  readonly directories: readonly WorkspaceDirectoryItem[];
  readonly truncated?: boolean;
  readonly homeDirectory?: string | null;
  readonly quickLocations?: readonly WorkspaceQuickLocation[];
}

export interface PinnedTargetIdentityNode {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
}

export interface ResolvedChatTarget {
  readonly targetPath: string;
  readonly isDirectory: boolean;
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly pinnedChain: readonly PinnedTargetIdentityNode[];
}

export type WorkspaceFilePreviewResult =
  | {
      readonly kind: 'image';
      readonly path: string;
      readonly contentType: string;
      readonly sizeBytes: number;
      readonly content: Buffer;
    }
  | {
      readonly kind: 'text';
      readonly path: string;
      readonly sizeBytes: number;
      readonly truncated: boolean;
      readonly content: string;
    };

const HOST_DARWIN_O_NOFOLLOW_ANY = 0x20000000;

function hostDirectoryOpenNoFollowFlags(): number {
  return (
    fsConstants.O_RDONLY |
    fsConstants.O_DIRECTORY |
    (process.platform === 'darwin' ? HOST_DARWIN_O_NOFOLLOW_ANY : fsConstants.O_NOFOLLOW)
  );
}

function hostFileOpenNoFollowFlags(): number {
  return (
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0) |
    (process.platform === 'darwin' ? HOST_DARWIN_O_NOFOLLOW_ANY : fsConstants.O_NOFOLLOW)
  );
}

/**
 * Re-verifies every pinned ancestor directory and the leaf target (`dev:ino` + `O_NOFOLLOW` +
 * `realpathSync`) immediately before handing a canonical path string to external desktop CLI /
 * LaunchServices launchers (which accept pathnames rather than open file descriptors).
 */
export function verifyResolvedChatTargetIdentity(target: ResolvedChatTarget): void {
  const chain = target.pinnedChain;
  if (chain.length === 0) {
    throw new WorkspaceInspectorError(
      403,
      'workspace_symlink_refused',
      'Pinned identity chain is required.'
    );
  }

  const held: Array<{
    readonly node: PinnedTargetIdentityNode;
    readonly isDirectory: boolean;
    readonly fd: number;
  }> = [];
  const dirFlags = hostDirectoryOpenNoFollowFlags();
  const fileFlags = hostFileOpenNoFollowFlags();

  try {
    for (let i = 0; i < chain.length; i += 1) {
      const node = chain[i]!;
      const expectDir = i < chain.length - 1 || target.isDirectory;
      let preLstat;
      try {
        preLstat = lstatSync(node.path);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === 'ENOENT') {
          throw new WorkspaceInspectorError(
            404,
            'workspace_path_not_found',
            'Target path does not exist inside the chat workspace.'
          );
        }
        throw new WorkspaceInspectorError(
          403,
          'workspace_symlink_refused',
          'Symbolic links cannot be opened inside the chat workspace.'
        );
      }
      if (preLstat.isSymbolicLink()) {
        throw new WorkspaceInspectorError(
          403,
          'workspace_symlink_refused',
          'Symbolic links cannot be opened inside the chat workspace.'
        );
      }
      let fd: number;
      try {
        fd = openSync(node.path, expectDir ? dirFlags : fileFlags);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === 'ENOENT') {
          throw new WorkspaceInspectorError(
            404,
            'workspace_path_not_found',
            'Target path does not exist inside the chat workspace.'
          );
        }
        throw new WorkspaceInspectorError(
          403,
          'workspace_symlink_refused',
          'Symbolic links or type mismatches cannot be opened inside the chat workspace.'
        );
      }
      held.push({ node, isDirectory: expectDir, fd });
      const fdStat = fstatSync(fd);
      if (
        (expectDir ? !fdStat.isDirectory() : !fdStat.isFile()) ||
        fdStat.dev !== node.dev ||
        fdStat.ino !== node.ino
      ) {
        throw new WorkspaceInspectorError(
          403,
          'workspace_symlink_refused',
          'Workspace path identity changed prior to launch.'
        );
      }
    }

    for (const entry of held) {
      const curFdStat = fstatSync(entry.fd);
      const curLstat = lstatSync(entry.node.path);
      if (
        (entry.isDirectory ? !curFdStat.isDirectory() : !curFdStat.isFile()) ||
        curLstat.isSymbolicLink() ||
        curFdStat.dev !== entry.node.dev ||
        curFdStat.ino !== entry.node.ino ||
        curLstat.dev !== entry.node.dev ||
        curLstat.ino !== entry.node.ino ||
        realpathSync(entry.node.path) !== entry.node.path
      ) {
        throw new WorkspaceInspectorError(
          403,
          'workspace_symlink_refused',
          'Workspace path identity changed prior to launch.'
        );
      }
    }
  } finally {
    for (const entry of held) {
      try {
        closeSync(entry.fd);
      } catch {}
    }
  }
}

function validateSafeRelativeTargetPath(rawPath: string): string {
  if (rawPath === '' || rawPath.startsWith('/') || rawPath.includes('\0') || rawPath.includes('\\')) {
    throw new WorkspaceInspectorError(
      400,
      'workspace_path_invalid',
      "'path' must be a non-empty relative POSIX path within the workspace."
    );
  }
  const segments = rawPath.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new WorkspaceInspectorError(
      400,
      'workspace_path_invalid',
      "'path' must be a valid relative POSIX path without '.' or '..' traversal."
    );
  }
  return rawPath;
}

/**
 * Controlled single-level workspace directory browser strictly confined to
 * configured explicit project roots and executed inside `PINNED_INSPECTOR_WORKER_JS`.
 */
function isWithinAuthorizedRoot(
  authorizedRoots: WorkspaceAuthorizedRoots,
  candidate: string
): boolean {
  return (authorizedRoots.explicitRoots ?? []).some(
    (root) =>
      candidate === root.canonicalPath ||
      candidate.startsWith(root.canonicalPath.replace(/\/+$/, '') + '/')
  );
}

function canonicalQuickDirectory(
  authorizedRoots: WorkspaceAuthorizedRoots,
  candidate: string
): string | null {
  try {
    const resolved = path.resolve(candidate);
    if (!isWithinAuthorizedRoot(authorizedRoots, resolved)) return null;
    const info = lstatSync(resolved);
    if (info.isSymbolicLink() || !info.isDirectory()) return null;
    const canonical = realpathSync(resolved);
    if (!isWithinAuthorizedRoot(authorizedRoots, canonical)) return null;
    return statSync(canonical).isDirectory() ? canonical : null;
  } catch {
    return null;
  }
}

function quickWorkspaceLocations(
  authorizedRoots: WorkspaceAuthorizedRoots,
  homeDirectory: string | null
): readonly WorkspaceQuickLocation[] {
  const candidates: Array<{ label: string; path: string }> = [];
  if (homeDirectory !== null) {
    candidates.push(
      { label: '主目录', path: homeDirectory },
      { label: '桌面', path: path.join(homeDirectory, 'Desktop') },
      { label: '文稿', path: path.join(homeDirectory, 'Documents') },
      { label: '下载', path: path.join(homeDirectory, 'Downloads') },
      { label: '项目', path: path.join(homeDirectory, 'Projects') },
      { label: '开发', path: path.join(homeDirectory, 'Developer') },
      { label: '代码', path: path.join(homeDirectory, 'Code') }
    );
  }
  for (const root of authorizedRoots.explicitRoots ?? []) {
    candidates.push(
      { label: '项目', path: path.join(root.canonicalPath, 'Projects') },
      { label: '开发', path: path.join(root.canonicalPath, 'Developer') },
      { label: '代码', path: path.join(root.canonicalPath, 'Code') }
    );
  }
  const seen = new Set<string>();
  const locations: WorkspaceQuickLocation[] = [];
  for (const candidate of candidates) {
    const canonical = canonicalQuickDirectory(authorizedRoots, candidate.path);
    if (canonical === null || seen.has(canonical)) continue;
    seen.add(canonical);
    locations.push({ label: candidate.label, path: canonical });
    if (locations.length >= 6) break;
  }
  return locations;
}

export interface BrowseWorkspaceDirectoriesOptions {
  /** Test seam; defaults to os.homedir(). */
  readonly homeDirectory?: string;
}

export async function browseWorkspaceDirectories(
  rawPath: string | undefined,
  authorizedRoots: WorkspaceAuthorizedRoots,
  options: BrowseWorkspaceDirectoriesOptions = {}
): Promise<WorkspaceDirectoriesBrowseResult> {
  const result = await runPinnedInspectorWorker<WorkspaceDirectoriesBrowseResult>({
    mode: 'browse',
    ...(rawPath === undefined ? {} : { rawPath }),
    explicitRoots: authorizedRoots.explicitRoots ?? []
  });
  if (result.authorized !== true || (authorizedRoots.explicitRoots ?? []).length === 0) {
    return result;
  }
  let homeDirectory: string | null = null;
  try {
    const rawHome = path.resolve(options.homeDirectory ?? os.homedir());
    if (
      rawHome !== path.parse(rawHome).root &&
      !lstatSync(rawHome).isSymbolicLink()
    ) {
      const home = realpathSync(rawHome);
      if (isWithinAuthorizedRoot(authorizedRoots, home) && statSync(home).isDirectory()) {
        homeDirectory = home;
      }
    }
  } catch {
    homeDirectory = null;
  }
  const quickLocations = quickWorkspaceLocations(authorizedRoots, homeDirectory);
  return {
    ...result,
    ...(homeDirectory === null ? {} : { homeDirectory }),
    ...(quickLocations.length === 0 ? {} : { quickLocations })
  };
}

/**
 * Resolve & authorize a chat directory or nested workspace file path inside
 * `PINNED_INSPECTOR_WORKER_JS`, returning the pinned ancestor/leaf `dev:ino` chain.
 */
export async function resolveChatAuthorizedTarget(
  chat: ChatWorkspaceServicePort,
  chatId: string,
  relativePath: string | undefined,
  authorizedRoots: WorkspaceAuthorizedRoots,
  options: { readonly requireFile?: boolean } = {}
): Promise<ResolvedChatTarget> {
  const summary = await chat.read(chatId);
  if (summary.directory === undefined) {
    throw new WorkspaceInspectorError(
      409,
      'workspace_no_directory',
      'This chat does not have an associated workspace directory.'
    );
  }

  const safeRelative =
    relativePath === undefined ? undefined : validateSafeRelativeTargetPath(relativePath);

  return runPinnedInspectorWorker<ResolvedChatTarget>({
    mode: 'resolve-target',
    directory: summary.directory,
    ...(safeRelative === undefined ? {} : { relativePath: safeRelative }),
    authorizedRoots,
    requireFile: options.requireFile === true
  });
}

/**
 * Controlled read-only preview of regular files inside an authorized chat workspace.
 * Runs inside the short-lived pinned inspector worker so every parent directory
 * segment is traversed via `stepIntoDirectorySegmentNoFollow` before `O_NOFOLLOW` open.
 */
export async function inspectWorkspaceFilePreview(
  chat: ChatWorkspaceServicePort,
  chatId: string,
  relativePath: string,
  authorizedRoots: WorkspaceAuthorizedRoots
): Promise<WorkspaceFilePreviewResult> {
  const summary = await chat.read(chatId);
  if (summary.directory === undefined) {
    throw new WorkspaceInspectorError(
      409,
      'workspace_no_directory',
      'This chat does not have an associated workspace directory.'
    );
  }
  const safeRelative = validateSafeRelativeTargetPath(relativePath);
  const workerRes = await runPinnedInspectorWorker<WorkerFilePreviewResponse>({
    mode: 'file-preview',
    directory: summary.directory,
    relativePath: safeRelative,
    authorizedRoots
  });
  if (workerRes.kind === 'image') {
    return {
      kind: 'image',
      path: workerRes.path,
      contentType: workerRes.contentType,
      sizeBytes: workerRes.sizeBytes,
      content: Buffer.from(workerRes.base64, 'base64')
    };
  }
  return workerRes;
}

/**
 * Controlled read-only unified diff of a modified, staged, deleted, or untracked
 * file inside an authorized chat workspace Git repository.
 */
export async function inspectWorkspaceFileDiff(
  chat: ChatWorkspaceServicePort,
  chatId: string,
  relativePath: string,
  authorizedRoots: WorkspaceAuthorizedRoots
): Promise<ChatWorkspaceFileDiff> {
  const summary = await chat.read(chatId);
  if (summary.directory === undefined) {
    throw new WorkspaceInspectorError(
      409,
      'workspace_no_directory',
      'This chat does not have an associated workspace directory.'
    );
  }
  const safeRelative = validateSafeRelativeTargetPath(relativePath);
  const scratchDir = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'cwux-diff-')));
  await chmod(scratchDir, 0o700);
  try {
    return await runPinnedInspectorWorker<ChatWorkspaceFileDiff>({
      mode: 'file-diff',
      directory: summary.directory,
      relativePath: safeRelative,
      scratchDir,
      authorizedRoots
    });
  } finally {
    await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

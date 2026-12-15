import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ChatInputView, ChatModule, ChatSummary } from '@sidera/chat';

import type { PinnedAuthorizedRoot, WorkspaceAuthorizedRoots } from '../workspace-inspector.js';
import type { WorkspaceRootRegistry } from '../workspace-root-registry.js';
import { CliHttpError, type AuthenticatedCliCaller } from './auth.js';

const SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const ACTIVE_CHAT_STATUSES = new Set(['preparing', 'accepted', 'running', 'waiting']);

export interface WorktreeChatSummary {
  readonly chatId: string;
  readonly title: string;
  readonly topic?: string;
  readonly subtopic?: string;
  readonly roleId: string;
  readonly status: string;
  readonly running: boolean;
}

export interface WorktreeInfo {
  readonly path: string;
  readonly slug?: string;
  readonly branch: string | null;
  readonly head: string | null;
  readonly detached: boolean;
  readonly isMain: boolean;
  readonly isManaged: boolean;
  readonly dirty: boolean;
  readonly locked: boolean;
  readonly prunable: boolean;
  readonly repoRoot: string;
  readonly chats: readonly WorktreeChatSummary[];
}

export interface WorktreeCreateInput {
  readonly caller: AuthenticatedCliCaller;
  readonly name?: string;
  readonly branch?: string;
  readonly base?: string;
  readonly repo?: string;
  readonly targetPath?: string;
  readonly fallbackCwd?: string;
  readonly defaultBranchPrefix?: string;
  /** When true, delegate to idempotent single-branch resolution (`ensureBranchWorktree`). */
  readonly reuseExistingBranch?: boolean;
}

export interface WorktreeEnsureBranchInput {
  readonly caller: AuthenticatedCliCaller;
  readonly branch: string;
  readonly name?: string;
  readonly base?: string;
  readonly repo?: string;
  readonly targetPath?: string;
  readonly fallbackCwd?: string;
}

export interface WorktreeEnsureBranchResult {
  readonly worktree: WorktreeInfo;
  readonly created: boolean;
  readonly rehydrated: boolean;
}

export interface ReleaseCleanBranchWorktreeInput {
  readonly caller: AuthenticatedCliCaller;
  readonly repoRoot: string;
  readonly branch: string;
  readonly hasDispatchForWorktree?: (parentChatId: string, worktreePath: string) => boolean;
}

export type ReleaseCleanBranchWorktreeSkipReason =
  | 'worktree_not_found'
  | 'worktree_is_main'
  | 'worktree_unmanaged'
  | 'worktree_dirty'
  | 'worktree_busy'
  | 'worktree_removal_in_progress'
  | 'worktree_scope_denied'
  | 'worktree_status_unknown'
  | 'worktree_remove_failed';

export type ReleaseCleanBranchWorktreeResult =
  | {
      readonly released: true;
      readonly removedPath: string;
      readonly branch: string;
    }
  | {
      readonly released: false;
      readonly reason: ReleaseCleanBranchWorktreeSkipReason;
      readonly path: string | null;
      readonly branch: string;
    };

export interface WorktreeRemoveInput {
  readonly caller: AuthenticatedCliCaller;
  readonly target: string;
  readonly repo?: string;
  readonly fallbackCwd?: string;
  readonly archiveChats?: boolean;
  readonly force?: boolean;
  readonly hasDispatchForWorktree?: (parentChatId: string, worktreePath: string) => boolean;
  readonly onBeforeForceStopChat?: (
    chatId: string
  ) => void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>;
  readonly onChatArchived?: (chatId: string) => void | Promise<void>;
}

export interface WorktreeRemoveResult {
  readonly removedPath: string;
  readonly branch: string | null;
  readonly archivedChatIds: readonly string[];
  readonly forced: boolean;
}

interface GitResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface ParsedPorcelainWorktree {
  readonly path: string;
  readonly head: string | null;
  readonly branch: string | null;
  readonly detached: boolean;
  readonly locked: boolean;
  readonly prunable: boolean;
  readonly bare: boolean;
}

function isWithinDirectory(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function pathEntryExists(targetPath: string): boolean {
  try {
    lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function isPinnedRootStillValid(root: PinnedAuthorizedRoot): boolean {
  try {
    const lstat = lstatSync(root.canonicalPath);
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) return false;
    const real = realpathSync(root.canonicalPath);
    if (real !== root.canonicalPath) return false;
    const st = statSync(root.canonicalPath);
    return st.dev === root.dev && st.ino === root.ino;
  } catch {
    return false;
  }
}

function isPathInsidePinnedRoots(
  candidate: string,
  roots: readonly PinnedAuthorizedRoot[]
): PinnedAuthorizedRoot | undefined {
  let matched: PinnedAuthorizedRoot | undefined;
  let longest = -1;
  for (const root of roots) {
    if (!isPinnedRootStillValid(root)) continue;
    if (isWithinDirectory(root.canonicalPath, candidate) && root.canonicalPath.length > longest) {
      matched = root;
      longest = root.canonicalPath.length;
    }
  }
  return matched;
}

export function isChatTurnSettled(summary: ChatSummary, inputs: readonly ChatInputView[]): boolean {
  if (summary.currentInputId !== undefined || summary.currentExecutionId !== undefined) {
    return false;
  }
  for (const input of inputs) {
    if (ACTIVE_CHAT_STATUSES.has(input.status)) return false;
    if (!summary.queuePaused && input.status === 'pending') return false;
  }
  return true;
}

function cleanGitEnv(): NodeJS.ProcessEnv {
  return {
    ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}),
    HOME: process.env.HOME ?? os.homedir(),
    ...(process.env.TMPDIR !== undefined ? { TMPDIR: process.env.TMPDIR } : {}),
    ...(process.env.SYSTEMROOT !== undefined ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
    LC_ALL: 'C',
    LANG: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_LAZY_FETCH: '1'
  };
}

function runSafeGit(cwd: string, args: readonly string[], timeoutMs = GIT_TIMEOUT_MS): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [
        '-c',
        'protocol.allow=never',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        ...args
      ],
      {
        cwd,
        shell: false,
        timeout: timeoutMs,
        maxBuffer: GIT_MAX_BUFFER,
        encoding: 'utf8',
        env: cleanGitEnv()
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const errCode = (error as { code?: unknown }).code;
        if (typeof errCode === 'number') {
          resolve({ code: errCode, stdout, stderr });
          return;
        }
        if ((error as { killed?: boolean }).killed) {
          resolve({ code: 124, stdout, stderr: stderr || 'Git command timed out.' });
          return;
        }
        reject(error);
      }
    );
  });
}

function assertValidInputPathString(raw: unknown, fieldName: string): string {
  if (typeof raw !== 'string') {
    throw new CliHttpError(400, 'invalid_request', `'${fieldName}' must be a non-empty path string.`);
  }
  if (raw !== raw.trim() || raw === '' || /[\0\r\n]/.test(raw)) {
    throw new CliHttpError(
      400,
      'invalid_request',
      `'${fieldName}' must be a clean absolute path without surrounding whitespace or control characters.`
    );
  }
  if (!path.isAbsolute(raw)) {
    throw new CliHttpError(400, 'invalid_request', `'${fieldName}' must be an absolute path.`);
  }
  return raw;
}

function canonicalizeExistingDirectoryStrict(rawPath: string, label: string): string {
  const resolved = path.resolve(rawPath);
  let st;
  try {
    st = lstatSync(resolved);
  } catch {
    throw new CliHttpError(400, 'invalid_request', `${label} directory '${resolved}' does not exist.`);
  }
  if (st.isSymbolicLink()) {
    throw new CliHttpError(403, 'workspace_symlink_refused', `${label} path cannot be a symbolic link.`);
  }
  if (!st.isDirectory()) {
    throw new CliHttpError(400, 'invalid_request', `${label} path '${resolved}' must be a directory.`);
  }
  const canonical = realpathSync(resolved);
  if (path.dirname(canonical) === canonical) {
    throw new CliHttpError(403, 'invalid_request', `${label} cannot be the filesystem root.`);
  }
  return canonical;
}

function resolveAuthorizedRootBaseInUserPath(
  resolvedUserPath: string,
  existingAncestor: string,
  matched: PinnedAuthorizedRoot,
  label: string
): string {
  if (matched.resolvedPath !== undefined && isWithinDirectory(matched.resolvedPath, resolvedUserPath)) {
    return matched.resolvedPath;
  }
  if (isWithinDirectory(matched.canonicalPath, resolvedUserPath)) {
    return matched.canonicalPath;
  }

  let cursor = existingAncestor;
  for (;;) {
    let realCursor: string | undefined;
    try {
      realCursor = realpathSync(cursor);
    } catch {
      realCursor = undefined;
    }
    if (realCursor === matched.canonicalPath) {
      let st;
      try {
        st = lstatSync(cursor);
      } catch {
        throw new CliHttpError(403, 'workspace_path_invalid', `${label} root prefix could not be inspected.`);
      }
      if (st.isSymbolicLink()) {
        throw new CliHttpError(
          403,
          'workspace_symlink_refused',
          `${label} traverses a symbolic link at '${cursor}'.`
        );
      }
      return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  throw new CliHttpError(
    403,
    'workspace_symlink_refused',
    `${label} reaches authorized root only through a symbolic link.`
  );
}

function assertNoSymlinkBetween(baseRoot: string, targetPath: string, label: string): void {
  const rel = path.relative(baseRoot, targetPath);
  if (rel === '') return;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new CliHttpError(403, 'workspace_path_invalid', `${label} escaped authorized root boundary.`);
  }
  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = baseRoot;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    if (seg.toLowerCase() === '.git') {
      throw new CliHttpError(403, 'workspace_path_invalid', `${label} cannot enter .git internal directories.`);
    }
    let st;
    try {
      st = lstatSync(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        break;
      }
      throw new CliHttpError(403, 'workspace_path_invalid', `${label} could not inspect '${cursor}'.`);
    }
    if (st.isSymbolicLink()) {
      throw new CliHttpError(403, 'workspace_symlink_refused', `${label} traverses a symbolic link at '${cursor}'.`);
    }
  }
}

function assertSafeTargetContainerSegments(absTarget: string, label: string): void {
  const resolved = path.resolve(absTarget);
  const parts = resolved.split(path.sep).filter(Boolean);
  for (const seg of parts) {
    if (seg.toLowerCase() === '.git') {
      throw new CliHttpError(403, 'workspace_path_invalid', `${label} cannot be placed inside .git directories.`);
    }
  }
}

export function isValidWorktreeSlug(slug: string): boolean {
  return (
    SLUG_PATTERN.test(slug) &&
    slug !== '.' &&
    slug !== '..' &&
    !slug.includes('..') &&
    !slug.includes('/') &&
    !slug.includes('\\')
  );
}

export function deriveWorktreeSlugFromBranch(branch: string): string {
  const sanitized = branch
    .trim()
    .replace(/[^a-z0-9._-]+/gi, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 64)
    .replace(/[.-]+$/g, '');
  if (!isValidWorktreeSlug(sanitized)) {
    throw new CliHttpError(
      400,
      'invalid_request',
      `Could not derive a valid worktree slug from branch '${branch}'; pass --name <slug> explicitly.`
    );
  }
  return sanitized;
}

function sanitizeRepoSlug(name: string): string {
  const cleaned = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 32)
    .replace(/[.-]+$/g, '');
  return cleaned || 'repo';
}

function parsePorcelainWorktreesZ(rawStdout: string): ParsedPorcelainWorktree[] {
  const tokens = rawStdout.split('\0');
  const results: ParsedPorcelainWorktree[] = [];
  let current: {
    path?: string;
    head: string | null;
    branch: string | null;
    detached: boolean;
    locked: boolean;
    prunable: boolean;
    bare: boolean;
  } | null = null;

  const flush = (): void => {
    if (current?.path !== undefined) {
      let canonicalPath = path.resolve(current.path);
      try {
        if (existsSync(canonicalPath)) {
          canonicalPath = realpathSync(canonicalPath);
        }
      } catch {
        // Keep resolved path for prunable entries.
      }
      results.push({
        path: canonicalPath,
        head: current.head,
        branch: current.branch,
        detached: current.detached,
        locked: current.locked,
        prunable: current.prunable,
        bare: current.bare
      });
    }
    current = null;
  };

  for (const token of tokens) {
    if (token === '') {
      flush();
      continue;
    }
    if (token.startsWith('worktree ')) {
      flush();
      current = {
        path: token.slice('worktree '.length),
        head: null,
        branch: null,
        detached: false,
        locked: false,
        prunable: false,
        bare: false
      };
      continue;
    }
    if (current === null) continue;
    if (token.startsWith('HEAD ')) {
      current.head = token.slice('HEAD '.length).trim() || null;
    } else if (token.startsWith('branch ')) {
      const ref = token.slice('branch '.length).trim();
      current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    } else if (token === 'detached') {
      current.detached = true;
    } else if (token === 'locked' || token.startsWith('locked ')) {
      current.locked = true;
    } else if (token === 'prunable' || token.startsWith('prunable ')) {
      current.prunable = true;
    } else if (token === 'bare') {
      current.bare = true;
    }
  }
  flush();
  return results;
}

export interface WorktreeManagerOptions {
  readonly dataDir: string;
  readonly workspaceRoots: WorkspaceRootRegistry;
  readonly chat: ChatModule;
}

/**
 * Owns fail-closed Git Worktree creation, discovery, removal, and managed root
 * authorization in `apps/server`.
 */
export class WorktreeManager {
  readonly #dataDir: string;
  readonly #workspaceRoots: WorkspaceRootRegistry;
  readonly #chat: ChatModule;
  readonly #removingWorktreePaths = new Set<string>();
  readonly #branchEnsureLocks = new Map<string, Promise<void>>();

  constructor(options: WorktreeManagerOptions) {
    this.#dataDir = path.resolve(options.dataDir);
    this.#workspaceRoots = options.workspaceRoots;
    this.#chat = options.chat;
  }

  isWorktreeRemovalInProgress(directory: string | undefined): boolean {
    if (directory === undefined || directory.trim() === '') return false;
    const resolved = path.resolve(directory);
    if (this.#removingWorktreePaths.has(resolved)) return true;
    try {
      return this.#removingWorktreePaths.has(realpathSync(resolved));
    } catch {
      return false;
    }
  }

  get managedWorktreesRootDir(): string {
    return path.join(this.#canonicalDataDir(), 'worktrees');
  }

  #canonicalDataDir(): string {
    try {
      mkdirSync(this.#dataDir, { recursive: true, mode: 0o700 });
      return realpathSync(this.#dataDir);
    } catch {
      return this.#dataDir;
    }
  }

  #managedLedgerFilePath(): string {
    return path.join(this.#canonicalDataDir(), 'managed-worktree-ledger.json');
  }

  #readManagedLedger(): Set<string> {
    const ledgerFile = this.#managedLedgerFilePath();
    let st;
    try {
      st = lstatSync(ledgerFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return new Set();
      }
      throw new CliHttpError(
        500,
        'worktree_ledger_corrupted',
        `Failed to inspect managed worktree ledger at '${ledgerFile}'.`
      );
    }
    if (st.isSymbolicLink()) {
      throw new CliHttpError(
        403,
        'workspace_symlink_refused',
        `Managed worktree ledger path '${ledgerFile}' cannot be a symbolic link.`
      );
    }
    if (!st.isFile()) {
      throw new CliHttpError(
        500,
        'worktree_ledger_corrupted',
        `Managed worktree ledger path '${ledgerFile}' must be a regular file.`
      );
    }

    let rawContent: string;
    try {
      rawContent = readFileSync(ledgerFile, 'utf8');
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new CliHttpError(
        500,
        'worktree_ledger_corrupted',
        `Failed to read managed worktree ledger '${ledgerFile}': ${msg}`
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawContent) as unknown;
    } catch {
      throw new CliHttpError(
        500,
        'worktree_ledger_corrupted',
        `Managed worktree ledger '${ledgerFile}' contains invalid JSON.`
      );
    }

    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed) ||
      !('paths' in parsed) ||
      !Array.isArray((parsed as { readonly paths?: unknown }).paths) ||
      (parsed as { readonly paths: unknown[] }).paths.some(
        (item) => typeof item !== 'string' || item.trim() === ''
      )
    ) {
      throw new CliHttpError(
        500,
        'worktree_ledger_corrupted',
        `Managed worktree ledger '${ledgerFile}' must contain a valid { paths: string[] } object.`
      );
    }

    const entries = new Set<string>();
    for (const item of (parsed as { readonly paths: readonly string[] }).paths) {
      entries.add(path.resolve(item));
    }
    return entries;
  }

  #writeManagedLedger(entries: ReadonlySet<string>): void {
    const ledgerDir = this.#canonicalDataDir();
    const ledgerFile = path.join(ledgerDir, 'managed-worktree-ledger.json');
    let temporary: string | undefined;
    try {
      mkdirSync(ledgerDir, { recursive: true, mode: 0o700 });
      if (pathEntryExists(ledgerFile)) {
        const existingStat = lstatSync(ledgerFile);
        if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
          throw new CliHttpError(
            403,
            'workspace_symlink_refused',
            'Managed worktree ledger path must be a regular non-symlink file.'
          );
        }
      }
      temporary = `${ledgerFile}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
      const payload = JSON.stringify({ version: 1, paths: [...entries].sort() }, null, 2);
      const fd = openSync(
        temporary,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
        0o600
      );
      try {
        writeFileSync(fd, payload, 'utf8');
      } finally {
        closeSync(fd);
      }
      if (pathEntryExists(ledgerFile) && lstatSync(ledgerFile).isSymbolicLink()) {
        throw new CliHttpError(
          403,
          'workspace_symlink_refused',
          'Managed worktree ledger path cannot be replaced with a symbolic link.'
        );
      }
      renameSync(temporary, ledgerFile);
    } catch (error) {
      if (error instanceof CliHttpError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      throw new CliHttpError(
        500,
        'worktree_ledger_write_failed',
        `Failed to persist managed worktree ledger '${ledgerFile}': ${msg}`
      );
    } finally {
      if (temporary !== undefined && pathEntryExists(temporary)) {
        try {
          unlinkSync(temporary);
        } catch {
          // ignore cleanup failure
        }
      }
    }
  }

  async #isChatFullySettled(summary: ChatSummary): Promise<boolean> {
    if (summary.currentInputId !== undefined || summary.currentExecutionId !== undefined) {
      return false;
    }
    const PAGE_SIZE = 200;
    let afterOrder = 0;
    for (;;) {
      const page = await this.#chat.service.inputs(summary.chatId, {
        afterOrder,
        limit: PAGE_SIZE
      });
      if (!isChatTurnSettled(summary, page)) {
        return false;
      }
      if (page.length < PAGE_SIZE) {
        return true;
      }
      const tailOrder = page[page.length - 1]?.queueOrder;
      if (typeof tailOrder !== 'number' || tailOrder <= afterOrder) {
        return false;
      }
      afterOrder = tailOrder;
    }
  }

  #recordManagedLedgerEntry(canonicalWorktreePath: string): void {
    const ledger = this.#readManagedLedger();
    const normalized = path.resolve(canonicalWorktreePath);
    if (ledger.has(normalized)) return;
    ledger.add(normalized);
    this.#writeManagedLedger(ledger);
  }

  #removeManagedLedgerEntry(worktreePath: string): void {
    const ledger = this.#readManagedLedger();
    const resolved = path.resolve(worktreePath);
    let changed = ledger.delete(resolved);
    try {
      const canonical = realpathSync(resolved);
      if (ledger.delete(canonical)) changed = true;
    } catch {
      // Directory already deleted; normalized entry removal is sufficient.
    }
    if (changed) {
      this.#writeManagedLedger(ledger);
    }
  }

  #isManagedWorktreePath(canonicalPath: string, ledger?: ReadonlySet<string>): boolean {
    const managedBase = this.managedWorktreesRootDir;
    const isUnderManagedDir =
      isWithinDirectory(managedBase, canonicalPath) && canonicalPath !== managedBase;
    const isUnderSandboxWorktrees =
      this.#workspaceRoots.isStrictProjectRoots &&
      this.#workspaceRoots
        .getStaticPinnedRoots()
        .some((root) =>
          isWithinDirectory(path.join(root.canonicalPath, '.sidera-worktrees'), canonicalPath)
        );
    const activeLedger = ledger ?? this.#readManagedLedger();
    return (
      this.#workspaceRoots.isManagedWorktree(canonicalPath) ||
      isUnderManagedDir ||
      isUnderSandboxWorktrees ||
      activeLedger.has(canonicalPath)
    );
  }

  #assertNoSymlinkEscapeFromCandidateRoots(
    resolvedUserPath: string,
    roots: readonly PinnedAuthorizedRoot[],
    label: string
  ): void {
    let bestPrefix: string | undefined;
    for (const root of roots) {
      if (!isPinnedRootStillValid(root)) continue;
      if (root.resolvedPath !== undefined && isWithinDirectory(root.resolvedPath, resolvedUserPath)) {
        if (bestPrefix === undefined || root.resolvedPath.length > bestPrefix.length) {
          bestPrefix = root.resolvedPath;
        }
      }
      if (isWithinDirectory(root.canonicalPath, resolvedUserPath)) {
        if (bestPrefix === undefined || root.canonicalPath.length > bestPrefix.length) {
          bestPrefix = root.canonicalPath;
        }
      }
    }
    if (bestPrefix !== undefined) {
      assertNoSymlinkBetween(bestPrefix, resolvedUserPath, label);
    }
  }

  async #validateBranchName(cwd: string, rawBranch: string): Promise<string> {
    const branch = rawBranch.trim();
    if (
      branch === '' ||
      branch.startsWith('-') ||
      /[\s\x00-\x1f\x7f]/.test(branch) ||
      branch.includes('..') ||
      branch.includes('@{') ||
      branch.includes('//') ||
      branch.endsWith('.lock') ||
      branch.endsWith('/') ||
      branch.endsWith('.')
    ) {
      throw new CliHttpError(400, 'invalid_request', `Invalid Git branch name '${rawBranch}'.`);
    }
    const check = await runSafeGit(cwd, ['check-ref-format', '--branch', branch]);
    if (check.code !== 0) {
      throw new CliHttpError(400, 'invalid_request', `Invalid Git branch name '${branch}'.`);
    }
    return check.stdout.trim() || branch;
  }

  async #resolveRepoContext(options: {
    readonly caller: AuthenticatedCliCaller;
    readonly repo?: string;
    readonly fallbackCwd?: string;
  }): Promise<{
    readonly canonicalSourceDir: string;
    readonly repoRoot: string;
    readonly authorizedRoots: WorkspaceAuthorizedRoots;
  }> {
    let rawSource: string | undefined;
    if (options.repo !== undefined) {
      rawSource = assertValidInputPathString(options.repo, 'repo');
    } else if (options.caller.mode === 'agent_session') {
      try {
        const callerChat = await this.#chat.service.read(options.caller.chatId);
        rawSource = callerChat.directory ?? options.caller.workspaceDirectory;
      } catch {
        rawSource = options.caller.workspaceDirectory;
      }
      if (rawSource === undefined) {
        throw new CliHttpError(
          400,
          'invalid_request',
          'Caller chat has no workspace directory; pass --repo <absPath> explicitly.'
        );
      }
    } else if (options.fallbackCwd !== undefined && options.fallbackCwd.trim() !== '') {
      rawSource = assertValidInputPathString(options.fallbackCwd, 'cwd');
    } else {
      throw new CliHttpError(
        400,
        'invalid_request',
        'A repository path is required (pass --repo <absPath>).'
      );
    }

    const canonicalSourceDir = canonicalizeExistingDirectoryStrict(rawSource, 'Repository');
    const authorizedRoots = this.#workspaceRoots.getAuthorizedRoots();

    if (authorizedRoots.hasExplicitProjectRoots) {
      const sourceMatched = isPathInsidePinnedRoots(canonicalSourceDir, authorizedRoots.pinnedRoots);
      if (sourceMatched === undefined) {
        throw new CliHttpError(
          403,
          'project_not_authorized',
          'Repository source directory is outside configured authorized project roots.'
        );
      }
      assertNoSymlinkBetween(sourceMatched.canonicalPath, canonicalSourceDir, 'Repository path');
    }

    const [topRes, commonRes] = await Promise.all([
      runSafeGit(canonicalSourceDir, ['rev-parse', '--show-toplevel']),
      runSafeGit(canonicalSourceDir, ['rev-parse', '--git-common-dir'])
    ]);
    if (topRes.code !== 0 || commonRes.code !== 0) {
      throw new CliHttpError(
        400,
        'worktree_not_git_repo',
        `Directory '${canonicalSourceDir}' is not inside a valid Git repository.`
      );
    }

    const topRaw = topRes.stdout.trim();
    const commonRaw = commonRes.stdout.trim();
    if (!topRaw || !commonRaw) {
      throw new CliHttpError(
        400,
        'worktree_not_git_repo',
        `Unable to resolve Git repository root from '${canonicalSourceDir}'.`
      );
    }
    const canonicalTop = realpathSync(path.resolve(canonicalSourceDir, topRaw));
    const canonicalCommon = realpathSync(path.resolve(canonicalSourceDir, commonRaw));
    const repoRoot =
      path.basename(canonicalCommon) === '.git' ? path.dirname(canonicalCommon) : canonicalTop;

    if (authorizedRoots.hasExplicitProjectRoots) {
      const repoMatched = isPathInsidePinnedRoots(repoRoot, authorizedRoots.pinnedRoots);
      if (repoMatched === undefined) {
        throw new CliHttpError(
          403,
          'project_not_authorized',
          'Main Git repository root is outside configured authorized project roots.'
        );
      }
    }

    return { canonicalSourceDir, repoRoot, authorizedRoots };
  }

  async #withBranchEnsureLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#branchEnsureLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(
      () => next,
      () => next
    );
    this.#branchEnsureLocks.set(key, queued);
    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.#branchEnsureLocks.get(key) === queued) {
        this.#branchEnsureLocks.delete(key);
      }
    }
  }

  #repoBucketName(repoRoot: string): string {
    return `${sanitizeRepoSlug(path.basename(repoRoot))}-${createHash('sha256')
      .update(repoRoot, 'utf8')
      .digest('hex')
      .slice(0, 8)}`;
  }

  #repoManagedContainerDir(repoRoot: string): string | undefined {
    const repoBucket = this.#repoBucketName(repoRoot);
    if (this.#workspaceRoots.isStrictProjectRoots) {
      const matchedStatic = isPathInsidePinnedRoots(
        repoRoot,
        this.#workspaceRoots.getStaticPinnedRoots()
      );
      if (matchedStatic === undefined || repoRoot === matchedStatic.canonicalPath) {
        return undefined;
      }
      return path.join(matchedStatic.canonicalPath, '.sidera-worktrees', repoBucket);
    }
    return path.join(this.managedWorktreesRootDir, repoBucket);
  }

  isPathInRepoManagedBucket(repoRoot: string, candidatePath: string): boolean {
    const containerDir = this.#repoManagedContainerDir(repoRoot);
    if (containerDir === undefined) return false;
    const resolved = path.resolve(candidatePath);
    return resolved !== containerDir && isWithinDirectory(containerDir, resolved);
  }

  resolveManagedSlugInRepoBucket(repoRoot: string, candidatePath: string): string | undefined {
    const containerDir = this.#repoManagedContainerDir(repoRoot);
    if (containerDir === undefined) return undefined;
    const resolved = path.resolve(candidatePath);
    if (path.dirname(resolved) !== containerDir) return undefined;
    const slug = path.basename(resolved);
    return isValidWorktreeSlug(slug) ? slug : undefined;
  }

  async resolveRepoRoot(options: {
    readonly caller: AuthenticatedCliCaller;
    readonly repo?: string;
    readonly fallbackCwd?: string;
  }): Promise<string> {
    const { repoRoot } = await this.#resolveRepoContext(options);
    return repoRoot;
  }

  async isChatSettled(summary: ChatSummary): Promise<boolean> {
    return this.#isChatFullySettled(summary);
  }

  #resolveTargetWorktreePath(input: {
    readonly repoRoot: string;
    readonly slug: string;
    readonly explicitPath?: string;
    readonly authorizedRoots: WorkspaceAuthorizedRoots;
  }): { readonly parentDir: string; readonly targetPath: string } {
    const repoBucket = this.#repoBucketName(input.repoRoot);

    if (input.explicitPath !== undefined) {
      const cleanPath = assertValidInputPathString(input.explicitPath, 'path');
      const resolved = path.resolve(cleanPath);
      if (path.dirname(resolved) === resolved) {
        throw new CliHttpError(400, 'invalid_request', 'Target worktree path cannot be filesystem root.');
      }
      assertSafeTargetContainerSegments(resolved, 'Worktree target path');
      if (isWithinDirectory(path.join(input.repoRoot, '.git'), resolved)) {
        throw new CliHttpError(403, 'workspace_path_invalid', 'Worktree path cannot live inside .git.');
      }

      // Walk up from deepest existing entry (including dangling symlinks) so we can verify
      // authorization & no symlinks even before creating parent directories.
      let existingAncestor = path.dirname(resolved);
      while (existingAncestor !== path.dirname(existingAncestor) && !pathEntryExists(existingAncestor)) {
        existingAncestor = path.dirname(existingAncestor);
      }
      const canonicalAncestor = canonicalizeExistingDirectoryStrict(existingAncestor, 'Target ancestor');
      const relRemainder = path.relative(existingAncestor, resolved);
      const canonicalTarget = path.join(canonicalAncestor, relRemainder);

      if (this.#workspaceRoots.isStrictProjectRoots) {
        const staticRoots = this.#workspaceRoots.getStaticPinnedRoots();
        const matched = isPathInsidePinnedRoots(canonicalTarget, staticRoots);
        if (matched === undefined) {
          this.#assertNoSymlinkEscapeFromCandidateRoots(
            resolved,
            staticRoots,
            'Worktree target path'
          );
          throw new CliHttpError(
            403,
            'project_not_authorized',
            'Explicit worktree path is outside strict SIDERA_PROJECT_ROOT sandbox.'
          );
        }
        const userBase = resolveAuthorizedRootBaseInUserPath(
          resolved,
          existingAncestor,
          matched,
          'Worktree target path'
        );
        assertNoSymlinkBetween(userBase, resolved, 'Worktree target path');
        assertNoSymlinkBetween(matched.canonicalPath, canonicalTarget, 'Worktree target path');
      } else if (input.authorizedRoots.hasExplicitProjectRoots) {
        const matched = isPathInsidePinnedRoots(canonicalTarget, input.authorizedRoots.pinnedRoots);
        if (matched === undefined) {
          this.#assertNoSymlinkEscapeFromCandidateRoots(
            resolved,
            input.authorizedRoots.pinnedRoots,
            'Worktree target path'
          );
          throw new CliHttpError(
            403,
            'project_not_authorized',
            'Explicit worktree path is outside authorized project roots.'
          );
        }
        const userBase = resolveAuthorizedRootBaseInUserPath(
          resolved,
          existingAncestor,
          matched,
          'Worktree target path'
        );
        assertNoSymlinkBetween(userBase, resolved, 'Worktree target path');
        assertNoSymlinkBetween(matched.canonicalPath, canonicalTarget, 'Worktree target path');
      } else {
        assertNoSymlinkBetween(existingAncestor, resolved, 'Worktree target path');
      }

      return {
        parentDir: path.dirname(canonicalTarget),
        targetPath: canonicalTarget
      };
    }

    if (this.#workspaceRoots.isStrictProjectRoots) {
      const staticRoots = this.#workspaceRoots.getStaticPinnedRoots();
      const matchedStatic = isPathInsidePinnedRoots(input.repoRoot, staticRoots);
      if (matchedStatic === undefined) {
        throw new CliHttpError(
          403,
          'project_not_authorized',
          'Repository root is outside strict SIDERA_PROJECT_ROOT sandbox.'
        );
      }
      if (input.repoRoot === matchedStatic.canonicalPath) {
        throw new CliHttpError(
          403,
          'worktree_path_outside_sandbox',
          'Repository root matches strict SIDERA_PROJECT_ROOT sandbox; pass --path inside sandbox or set SIDERA_PROJECT_ROOT to the parent directory.'
        );
      }
      const containerDir = path.join(matchedStatic.canonicalPath, '.sidera-worktrees', repoBucket);
      return {
        parentDir: containerDir,
        targetPath: path.join(containerDir, input.slug)
      };
    }

    const containerDir = path.join(this.managedWorktreesRootDir, repoBucket);
    return {
      parentDir: containerDir,
      targetPath: path.join(containerDir, input.slug)
    };
  }

  #assertTargetPathAvailable(targetPath: string): void {
    let st;
    try {
      st = lstatSync(targetPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      throw error;
    }
    if (st.isSymbolicLink()) {
      throw new CliHttpError(
        403,
        'workspace_symlink_refused',
        `Target worktree path '${targetPath}' cannot be a symbolic link.`
      );
    }
    if (!st.isDirectory()) {
      throw new CliHttpError(
        409,
        'worktree_path_exists',
        `Target worktree path '${targetPath}' already exists and is not an empty directory.`
      );
    }
    if (readdirSync(targetPath).length > 0) {
      throw new CliHttpError(
        409,
        'worktree_path_exists',
        `Target worktree directory '${targetPath}' is not empty.`
      );
    }
  }

  async listWorktrees(options: {
    readonly caller: AuthenticatedCliCaller;
    readonly repo?: string;
    readonly fallbackCwd?: string;
  }): Promise<{ readonly repoRoot: string; readonly worktrees: readonly WorktreeInfo[] }> {
    const { repoRoot } = await this.#resolveRepoContext(options);
    const listRes = await runSafeGit(repoRoot, ['worktree', 'list', '--porcelain', '-z']);
    if (listRes.code !== 0) {
      throw new CliHttpError(
        400,
        'worktree_list_failed',
        listRes.stderr.trim() || 'Failed to list Git worktrees.'
      );
    }

    const parsed = parsePorcelainWorktreesZ(listRes.stdout);
    const allChats = await this.#chat.service.list({ includeArchived: false });
    const callerChatId = options.caller.mode === 'agent_session' ? options.caller.chatId : undefined;
    const visibleChats =
      callerChatId === undefined
        ? allChats
        : allChats.filter(
            (c) => c.chatId === callerChatId || c.parentChatId === callerChatId
          );

    const chatsByCanonicalDir = new Map<string, ChatSummary[]>();
    for (const chat of visibleChats) {
      if (!chat.directory) continue;
      let canonicalDir = path.resolve(chat.directory);
      try {
        canonicalDir = realpathSync(canonicalDir);
      } catch {
        // ignore missing directory
      }
      const list = chatsByCanonicalDir.get(canonicalDir) ?? [];
      list.push(chat);
      chatsByCanonicalDir.set(canonicalDir, list);
    }

    const ledger = this.#readManagedLedger();
    const worktrees: WorktreeInfo[] = [];

    for (let i = 0; i < parsed.length; i += 1) {
      const entry = parsed[i]!;
      const isMain = i === 0 || entry.path === repoRoot;
      let dirty = false;
      if (!entry.prunable && !entry.bare && existsSync(entry.path)) {
        const stRes = await runSafeGit(entry.path, ['status', '--porcelain'], 5_000).catch(() => ({
          code: 1,
          stdout: '',
          stderr: ''
        }));
        if (stRes.code === 0 && stRes.stdout.trim() !== '') {
          dirty = true;
        }
      }

      const isManaged = !isMain && this.#isManagedWorktreePath(entry.path, ledger);
      const rawBound = chatsByCanonicalDir.get(entry.path) ?? [];
      const boundChats = await Promise.all(
        rawBound.map(async (c) => ({
          chatId: c.chatId,
          title: c.title,
          ...(c.topic === undefined ? {} : { topic: c.topic }),
          ...(c.subtopic === undefined ? {} : { subtopic: c.subtopic }),
          roleId: c.roleId,
          status: c.status,
          running: !(await this.#isChatFullySettled(c))
        }))
      );

      worktrees.push({
        path: entry.path,
        ...(isManaged ? { slug: path.basename(entry.path) } : {}),
        branch: entry.branch,
        head: entry.head,
        detached: entry.detached,
        isMain,
        isManaged,
        dirty,
        locked: entry.locked,
        prunable: entry.prunable,
        repoRoot,
        chats: boundChats
      });
    }

    return { repoRoot, worktrees };
  }

  async createWorktree(input: WorktreeCreateInput): Promise<WorktreeInfo> {
    const rawSlug =
      input.name?.trim() ||
      (input.branch?.trim() ? deriveWorktreeSlugFromBranch(input.branch) : '');
    if (!rawSlug) {
      throw new CliHttpError(
        400,
        'invalid_request',
        'Worktree creation requires --name <slug> or --branch <branch>.'
      );
    }
    if (!isValidWorktreeSlug(rawSlug)) {
      throw new CliHttpError(
        400,
        'invalid_request',
        `Invalid worktree slug '${rawSlug}'. Allowed: [a-z0-9][a-z0-9._-]{0,63} without '..'.`
      );
    }

    const { repoRoot, authorizedRoots } = await this.#resolveRepoContext({
      caller: input.caller,
      ...(input.repo === undefined ? {} : { repo: input.repo }),
      ...(input.fallbackCwd === undefined ? {} : { fallbackCwd: input.fallbackCwd })
    });

    const prefix = input.defaultBranchPrefix ?? 'worktree';
    const branch = await this.#validateBranchName(repoRoot, input.branch ?? `${prefix}/${rawSlug}`);

    if (input.reuseExistingBranch === true) {
      const ensured = await this.ensureBranchWorktree({
        caller: input.caller,
        branch,
        name: rawSlug,
        ...(input.base === undefined ? {} : { base: input.base }),
        repo: repoRoot,
        ...(input.targetPath === undefined ? {} : { targetPath: input.targetPath }),
        ...(input.fallbackCwd === undefined ? {} : { fallbackCwd: input.fallbackCwd })
      });
      return ensured.worktree;
    }

    const baseRef = input.base?.trim();
    if (baseRef !== undefined) {
      if (baseRef === '' || baseRef.startsWith('-') || /[\0\r\n]/.test(baseRef)) {
        throw new CliHttpError(400, 'invalid_request', `Invalid --base reference '${input.base}'.`);
      }
      const verifyBase = await runSafeGit(repoRoot, [
        'rev-parse',
        '--verify',
        '--end-of-options',
        `${baseRef}^{commit}`
      ]);
      if (verifyBase.code !== 0) {
        throw new CliHttpError(
          400,
          'worktree_invalid_base',
          `Base reference '${baseRef}' does not resolve to a valid commit in '${repoRoot}'.`
        );
      }
    }

    const { parentDir, targetPath } = this.#resolveTargetWorktreePath({
      repoRoot,
      slug: rawSlug,
      ...(input.targetPath === undefined ? {} : { explicitPath: input.targetPath }),
      authorizedRoots
    });
    this.#assertTargetPathAvailable(targetPath);

    // Check active worktrees for branch conflict or target path overlap before writing anything.
    const existingList = await runSafeGit(repoRoot, ['worktree', 'list', '--porcelain', '-z']);
    if (existingList.code !== 0) {
      throw new CliHttpError(400, 'worktree_list_failed', existingList.stderr.trim() || 'Git error.');
    }
    const parsedExisting = parsePorcelainWorktreesZ(existingList.stdout);
    const conflictBranch = parsedExisting.find((w) => w.branch === branch);
    if (conflictBranch !== undefined) {
      throw new CliHttpError(
        409,
        'worktree_branch_conflict',
        `Branch '${branch}' is already checked out at worktree '${conflictBranch.path}'.`
      );
    }
    if (parsedExisting.some((w) => w.path === targetPath)) {
      throw new CliHttpError(
        409,
        'worktree_path_exists',
        `Target path '${targetPath}' is already registered as a Git worktree.`
      );
    }

    const branchExistsRes = await runSafeGit(repoRoot, [
      'show-ref',
      '--verify',
      '--quiet',
      `refs/heads/${branch}`
    ]);
    const branchExists = branchExistsRes.code === 0;
    if (branchExists && baseRef !== undefined) {
      throw new CliHttpError(
        409,
        'worktree_branch_conflict',
        `Branch '${branch}' already exists and cannot be combined with '--base ${baseRef}'.`
      );
    }

    if (!branchExists && baseRef === undefined) {
      const headCheck = await runSafeGit(repoRoot, ['rev-parse', '--verify', 'HEAD^{commit}']);
      if (headCheck.code !== 0) {
        throw new CliHttpError(
          400,
          'worktree_invalid_base',
          'Repository has no HEAD commit yet; create an initial commit before creating worktrees.'
        );
      }
    }

    // Validate managed ledger integrity before touching Git worktree state or disk directories.
    this.#readManagedLedger();

    mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    const addArgs = branchExists
      ? ['worktree', 'add', '--', targetPath, branch]
      : ['worktree', 'add', '-b', branch, targetPath, baseRef ?? 'HEAD'];

    const addRes = await runSafeGit(repoRoot, addArgs);
    if (addRes.code !== 0) {
      throw new CliHttpError(
        409,
        'worktree_create_failed',
        addRes.stderr.trim() || `git worktree add failed for '${targetPath}'.`
      );
    }

    const canonicalCreated = realpathSync(targetPath);
    const creatorChatId = input.caller.mode === 'agent_session' ? input.caller.chatId : undefined;
    const pinned = this.#workspaceRoots.authorizeManagedWorktree(canonicalCreated, creatorChatId);
    if (pinned === undefined) {
      await runSafeGit(repoRoot, ['worktree', 'remove', '--force', canonicalCreated]).catch(
        () => undefined
      );
      await runSafeGit(repoRoot, ['worktree', 'prune']).catch(() => undefined);
      throw new CliHttpError(
        403,
        'project_not_authorized',
        `Created worktree '${canonicalCreated}' could not be authorized under workspace security policy.`
      );
    }
    try {
      this.#recordManagedLedgerEntry(canonicalCreated);
    } catch (ledgerError) {
      this.#workspaceRoots.revokeManagedWorktree(canonicalCreated);
      const rmFailRes = await runSafeGit(repoRoot, [
        'worktree',
        'remove',
        '--force',
        canonicalCreated
      ]).catch(() => undefined);
      if (
        (rmFailRes === undefined || rmFailRes.code !== 0) &&
        pinned !== undefined &&
        isPinnedRootStillValid(pinned)
      ) {
        try {
          rmSync(canonicalCreated, { recursive: true, force: true });
        } catch {
          // ignore fallback cleanup error so worktree prune and original ledgerError still propagate
        }
      }
      await runSafeGit(repoRoot, ['worktree', 'prune']).catch(() => undefined);
      throw ledgerError;
    }

    const headShaRes = await runSafeGit(canonicalCreated, ['rev-parse', 'HEAD']).catch(() => ({
      code: 1,
      stdout: '',
      stderr: ''
    }));
    return {
      path: canonicalCreated,
      slug: rawSlug,
      branch,
      head: headShaRes.code === 0 ? headShaRes.stdout.trim() || null : null,
      detached: false,
      isMain: false,
      isManaged: true,
      dirty: false,
      locked: false,
      prunable: false,
      repoRoot,
      chats: []
    };
  }

  /**
   * Idempotent single-branch worktree resolution (1 Subtopic = 1 Branch Worktree):
   * - Active non-main worktree already on `branch` -> returns it (`created: false, rehydrated: false`).
   * - Existing local `refs/heads/<branch>` not currently checked out -> re-checks out without `-b`,
   *   registers it in workspace roots & managed ledger (`created: false, rehydrated: true`).
   * - Absent branch -> creates a new branch worktree from `base` (`created: true, rehydrated: false`).
   * - Refuses returning the main worktree (`409 worktree_branch_conflict`).
   */
  async ensureBranchWorktree(
    input: WorktreeEnsureBranchInput
  ): Promise<WorktreeEnsureBranchResult> {
    const { repoRoot, authorizedRoots } = await this.#resolveRepoContext({
      caller: input.caller,
      ...(input.repo === undefined ? {} : { repo: input.repo }),
      ...(input.fallbackCwd === undefined ? {} : { fallbackCwd: input.fallbackCwd })
    });
    const branch = await this.#validateBranchName(repoRoot, input.branch);
    const lockKey = `${repoRoot}\0${branch}`;

    return this.#withBranchEnsureLock(lockKey, async () => {
      let listed = await this.listWorktrees({ caller: input.caller, repo: repoRoot });
      let existing = listed.worktrees.find((w) => w.branch === branch);
      if (existing?.prunable === true) {
        await runSafeGit(repoRoot, ['worktree', 'prune']).catch(() => undefined);
        listed = await this.listWorktrees({ caller: input.caller, repo: repoRoot });
        existing = listed.worktrees.find((w) => w.branch === branch);
      }

      if (existing !== undefined) {
        if (existing.isMain) {
          throw new CliHttpError(
            409,
            'worktree_branch_conflict',
            `Branch '${branch}' is already checked out at the main worktree '${existing.path}'.`
          );
        }
        if (this.#removingWorktreePaths.has(existing.path)) {
          throw new CliHttpError(
            409,
            'worktree_removal_in_progress',
            `Worktree '${existing.path}' is currently being removed.`
          );
        }
        if (this.#workspaceRoots.isStrictProjectRoots) {
          const matched = isPathInsidePinnedRoots(
            existing.path,
            this.#workspaceRoots.getStaticPinnedRoots()
          );
          if (matched === undefined) {
            throw new CliHttpError(
              403,
              'project_not_authorized',
              `Existing worktree '${existing.path}' for branch '${branch}' is outside strict SIDERA_PROJECT_ROOT sandbox.`
            );
          }
          assertNoSymlinkBetween(matched.canonicalPath, existing.path, 'Worktree path');
        } else if (existing.isManaged) {
          this.#workspaceRoots.authorizeManagedWorktree(existing.path);
        } else if (authorizedRoots.hasExplicitProjectRoots) {
          const matched = isPathInsidePinnedRoots(existing.path, authorizedRoots.pinnedRoots);
          if (matched === undefined) {
            throw new CliHttpError(
              403,
              'project_not_authorized',
              `Existing worktree '${existing.path}' for branch '${branch}' is outside configured authorized project roots.`
            );
          }
          assertNoSymlinkBetween(matched.canonicalPath, existing.path, 'Worktree path');
        }
        return { worktree: existing, created: false, rehydrated: false };
      }

      const branchExistsRes = await runSafeGit(repoRoot, [
        'show-ref',
        '--verify',
        '--quiet',
        `refs/heads/${branch}`
      ]);
      const branchExists = branchExistsRes.code === 0;
      const worktree = await this.createWorktree({
        caller: input.caller,
        ...(input.name === undefined ? {} : { name: input.name }),
        branch,
        ...(!branchExists && input.base !== undefined ? { base: input.base } : {}),
        repo: repoRoot,
        ...(input.targetPath === undefined ? {} : { targetPath: input.targetPath }),
        ...(input.fallbackCwd === undefined ? {} : { fallbackCwd: input.fallbackCwd }),
        reuseExistingBranch: false
      });
      return {
        worktree,
        created: !branchExists,
        rehydrated: branchExists
      };
    });
  }

  /**
   * Fail-closed disk release of a clean, idle, non-main managed worktree checkout.
   * Never deletes the main repository, unmanaged directories, dirty checkouts, or
   * checkouts with active/running chats. Always preserves `refs/heads/<branch>` and commits.
   */
  async releaseCleanBranchWorktree(
    input: ReleaseCleanBranchWorktreeInput
  ): Promise<ReleaseCleanBranchWorktreeResult> {
    const { repoRoot } = await this.#resolveRepoContext({
      caller: input.caller,
      repo: input.repoRoot
    });
    const branch = await this.#validateBranchName(repoRoot, input.branch);
    const lockKey = `${repoRoot}\0${branch}`;

    return this.#withBranchEnsureLock(lockKey, async () => {
    const listed = await this.listWorktrees({ caller: input.caller, repo: repoRoot });
    const entry = listed.worktrees.find((w) => w.branch === branch);
    if (entry === undefined) {
      return { released: false, reason: 'worktree_not_found', path: null, branch };
    }
    if (entry.isMain) {
      return { released: false, reason: 'worktree_is_main', path: entry.path, branch };
    }
    if (!entry.isManaged) {
      return { released: false, reason: 'worktree_unmanaged', path: entry.path, branch };
    }
    if (this.#removingWorktreePaths.has(entry.path)) {
      return { released: false, reason: 'worktree_removal_in_progress', path: entry.path, branch };
    }

    const matchesEntryPath = (directory: string | undefined): boolean => {
      if (!directory) return false;
      try {
        const canonical = realpathSync(path.resolve(directory));
        return canonical === entry.path || isWithinDirectory(entry.path, canonical);
      } catch {
        const resolved = path.resolve(directory);
        return resolved === entry.path || isWithinDirectory(entry.path, resolved);
      }
    };

    this.#removingWorktreePaths.add(entry.path);
    try {
      const allChats = await this.#chat.service.list({ includeArchived: true });
      const activeChatsAtPath = allChats.filter(
        (c) => c.status === 'active' && matchesEntryPath(c.directory)
      );
      if (input.caller.mode === 'agent_session') {
        const callerChatId = input.caller.chatId;
        const hasUnrelatedActive = activeChatsAtPath.some((c) => c.parentChatId !== callerChatId);
        const hasAnyChild = allChats.some(
          (c) => c.parentChatId === callerChatId && matchesEntryPath(c.directory)
        );
        const hasChildDispatch =
          input.hasDispatchForWorktree?.(callerChatId, entry.path) === true;
        const createdByCaller =
          this.#workspaceRoots.getManagedWorktreeCreator(entry.path) === callerChatId;
        if (hasUnrelatedActive || (!hasAnyChild && !hasChildDispatch && !createdByCaller)) {
          return { released: false, reason: 'worktree_scope_denied', path: entry.path, branch };
        }
      }

      for (const chat of activeChatsAtPath) {
        if (!(await this.#isChatFullySettled(chat))) {
          return { released: false, reason: 'worktree_busy', path: entry.path, branch };
        }
      }

      if (!existsSync(entry.path)) {
        await runSafeGit(repoRoot, ['worktree', 'prune']).catch(() => undefined);
        this.#workspaceRoots.revokeManagedWorktree(entry.path);
        this.#removeManagedLedgerEntry(entry.path);
        return { released: true, removedPath: entry.path, branch };
      }

      const stRes = await runSafeGit(entry.path, ['status', '--porcelain'], 10_000).catch(() => ({
        code: 1,
        stdout: '',
        stderr: 'git status failed'
      }));
      if (stRes.code !== 0) {
        return { released: false, reason: 'worktree_status_unknown', path: entry.path, branch };
      }
      if (stRes.stdout.trim() !== '') {
        return { released: false, reason: 'worktree_dirty', path: entry.path, branch };
      }

      // Secondary settle recheck immediately before `git worktree remove` (no `--force`).
      const recheckActive = (await this.#chat.service.list({ includeArchived: false })).filter((c) =>
        matchesEntryPath(c.directory)
      );
      for (const chat of recheckActive) {
        if (!(await this.#isChatFullySettled(chat))) {
          return { released: false, reason: 'worktree_busy', path: entry.path, branch };
        }
      }

      const rmRes = await runSafeGit(repoRoot, ['worktree', 'remove', entry.path]);
      if (rmRes.code !== 0) {
        return { released: false, reason: 'worktree_remove_failed', path: entry.path, branch };
      }
      await runSafeGit(repoRoot, ['worktree', 'prune']).catch(() => undefined);
      this.#workspaceRoots.revokeManagedWorktree(entry.path);
      this.#removeManagedLedgerEntry(entry.path);
      return { released: true, removedPath: entry.path, branch };
    } finally {
      this.#removingWorktreePaths.delete(entry.path);
    }
    });
  }

  /** Best-effort rollback used when spawn/dispatch fails cleanly after creating a worktree. */
  async rollbackCreatedWorktree(repoRoot: string, worktreePath: string): Promise<void> {
    this.#workspaceRoots.revokeManagedWorktree(worktreePath);
    this.#removeManagedLedgerEntry(worktreePath);
    const rmRes = await runSafeGit(repoRoot, ['worktree', 'remove', '--force', worktreePath]).catch(
      () => undefined
    );
    if (rmRes === undefined || rmRes.code !== 0) {
      rmSync(worktreePath, { recursive: true, force: true });
    }
    await runSafeGit(repoRoot, ['worktree', 'prune']).catch(() => undefined);
  }

  /**
   * Validate an existing worktree/directory path for `dispatch start --worktree <absPath>`.
   */
  async inspectExistingWorkspaceForDispatch(
    rawPath: string
  ): Promise<{
    readonly worktreePath: string;
    readonly repoRoot?: string;
    readonly branch: string | null;
    readonly isManaged: boolean;
  }> {
    const clean = assertValidInputPathString(rawPath, 'worktree');
    const canonicalPath = canonicalizeExistingDirectoryStrict(clean, 'Worktree');
    const authorizedRoots = this.#workspaceRoots.getAuthorizedRoots();
    if (this.#workspaceRoots.isStrictProjectRoots) {
      const matched = isPathInsidePinnedRoots(
        canonicalPath,
        this.#workspaceRoots.getStaticPinnedRoots()
      );
      if (matched === undefined) {
        throw new CliHttpError(
          403,
          'project_not_authorized',
          'Existing worktree path is outside strict SIDERA_PROJECT_ROOT sandbox.'
        );
      }
      assertNoSymlinkBetween(matched.canonicalPath, canonicalPath, 'Worktree path');
    } else if (authorizedRoots.hasExplicitProjectRoots) {
      const matched = isPathInsidePinnedRoots(canonicalPath, authorizedRoots.pinnedRoots);
      if (matched === undefined) {
        throw new CliHttpError(
          403,
          'project_not_authorized',
          'Existing worktree path is outside configured authorized project roots.'
        );
      }
      assertNoSymlinkBetween(matched.canonicalPath, canonicalPath, 'Worktree path');
    }

    const [topRes, commonRes, branchRes] = await Promise.all([
      runSafeGit(canonicalPath, ['rev-parse', '--show-toplevel']).catch(() => ({
        code: 1,
        stdout: '',
        stderr: ''
      })),
      runSafeGit(canonicalPath, ['rev-parse', '--git-common-dir']).catch(() => ({
        code: 1,
        stdout: '',
        stderr: ''
      })),
      runSafeGit(canonicalPath, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => ({
        code: 1,
        stdout: '',
        stderr: ''
      }))
    ]);

    let repoRoot: string | undefined;
    if (topRes.code === 0 && commonRes.code === 0 && topRes.stdout.trim() && commonRes.stdout.trim()) {
      try {
        const top = realpathSync(path.resolve(canonicalPath, topRes.stdout.trim()));
        const common = realpathSync(path.resolve(canonicalPath, commonRes.stdout.trim()));
        repoRoot = path.basename(common) === '.git' ? path.dirname(common) : top;
      } catch {
        repoRoot = undefined;
      }
    }

    return {
      worktreePath: canonicalPath,
      ...(repoRoot === undefined ? {} : { repoRoot }),
      branch: branchRes.code === 0 ? branchRes.stdout.trim() || null : null,
      isManaged: this.#isManagedWorktreePath(canonicalPath)
    };
  }

  async removeWorktree(input: WorktreeRemoveInput): Promise<WorktreeRemoveResult> {
    const rawTarget = input.target.trim();
    if (rawTarget === '') {
      throw new CliHttpError(400, 'invalid_request', 'Target slug, branch, or path is required.');
    }

    const listRes = await this.listWorktrees({
      caller: input.caller,
      ...(input.repo === undefined ? {} : { repo: input.repo }),
      ...(input.fallbackCwd === undefined ? {} : { fallbackCwd: input.fallbackCwd })
    });

    const resolvedTarget = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : undefined;
    let canonicalTarget = resolvedTarget;
    if (resolvedTarget !== undefined) {
      try {
        canonicalTarget = realpathSync(resolvedTarget);
      } catch {
        canonicalTarget = resolvedTarget;
      }
    }

    const matches = listRes.worktrees.filter((entry) => {
      if (canonicalTarget !== undefined && entry.path === canonicalTarget) return true;
      if (entry.branch === rawTarget) return true;
      if (entry.isManaged && entry.slug === rawTarget) return true;
      return false;
    });

    if (matches.length === 0) {
      throw new CliHttpError(404, 'worktree_not_found', `No Git worktree matched '${rawTarget}'.`);
    }
    if (matches.length > 1) {
      throw new CliHttpError(
        409,
        'worktree_ambiguous',
        `Multiple worktrees matched '${rawTarget}'; specify the full path.`
      );
    }

    const entry = matches[0]!;
    if (entry.isMain) {
      throw new CliHttpError(
        400,
        'worktree_cannot_remove_main',
        'Cannot remove the main repository worktree.'
      );
    }

    const filterChatsAtEntryPath = (chats: readonly ChatSummary[]): ChatSummary[] =>
      chats.filter((chat) => {
        if (!chat.directory) return false;
        try {
          return realpathSync(path.resolve(chat.directory)) === entry.path;
        } catch {
          return path.resolve(chat.directory) === entry.path;
        }
      });

    const allActiveChats = await this.#chat.service.list({ includeArchived: false });
    const chatsAtPath = filterChatsAtEntryPath(allActiveChats);

    const removeCallerChatId = input.caller.mode === 'agent_session' ? input.caller.chatId : undefined;
    if (removeCallerChatId !== undefined) {
      const hasUnrelated = chatsAtPath.some((c) => c.parentChatId !== removeCallerChatId);
      const hasChildChat = chatsAtPath.some((c) => c.parentChatId === removeCallerChatId);
      const hasChildDispatch =
        input.hasDispatchForWorktree?.(removeCallerChatId, entry.path) === true;
      const createdByCaller =
        this.#workspaceRoots.getManagedWorktreeCreator(entry.path) === removeCallerChatId;

      if (
        !entry.isManaged ||
        hasUnrelated ||
        (!hasChildChat && !hasChildDispatch && !createdByCaller)
      ) {
        throw new CliHttpError(
          403,
          'cli_caller_scope_denied',
          'agent_session may remove only managed worktrees created by itself for direct child tasks.'
        );
      }
    }

    if (this.#removingWorktreePaths.has(entry.path)) {
      throw new CliHttpError(
        409,
        'worktree_removal_in_progress',
        `Worktree '${entry.path}' is currently being removed.`
      );
    }

    this.#removingWorktreePaths.add(entry.path);
    try {
      const force = input.force === true;
      const dispatchRestores: Array<() => void | Promise<void>> = [];

      try {
        if (!force) {
          if (entry.dirty) {
            throw new CliHttpError(
              409,
              'worktree_dirty',
              `Worktree '${entry.path}' has uncommitted changes; pass --force to remove anyway.`
            );
          }
          for (const chat of chatsAtPath) {
            if (!(await this.#isChatFullySettled(chat))) {
              throw new CliHttpError(
                409,
                'worktree_chat_busy',
                `Chat '${chat.title}' (${chat.chatId}) in worktree '${entry.path}' is still active; pass --force to stop and remove.`
              );
            }
          }
        } else {
          for (const chat of chatsAtPath) {
            const maybeRestore = await input.onBeforeForceStopChat?.(chat.chatId);
            if (typeof maybeRestore === 'function') {
              dispatchRestores.push(maybeRestore);
            }
            if (!(await this.#isChatFullySettled(chat))) {
              try {
                await this.#chat.service.stop(chat.chatId, { operationId: randomUUID() });
              } catch (stopError) {
                const fresh = await this.#chat.service.read(chat.chatId).catch(() => undefined);
                if (
                  fresh === undefined ||
                  fresh.currentInputId !== undefined ||
                  fresh.currentExecutionId !== undefined
                ) {
                  throw stopError;
                }
              }
              const cleared = await this.#waitForChatExecutionCleared(chat.chatId, 5_000);
              if (!cleared) {
                throw new CliHttpError(
                  409,
                  'worktree_chat_stop_timeout',
                  `Chat '${chat.title}' (${chat.chatId}) in worktree '${entry.path}' did not finish stopping within timeout; worktree was preserved.`
                );
              }
            }
          }
        }

        // Secondary real-time settle barrier immediately prior to destructive removal.
        const currentActiveChats = await this.#chat.service.list({ includeArchived: false });
        const recheckChats = filterChatsAtEntryPath(currentActiveChats);
        const recheckById = new Map<string, ChatSummary>();
        for (const c of chatsAtPath) recheckById.set(c.chatId, c);
        for (const c of recheckChats) recheckById.set(c.chatId, c);

        for (const chat of recheckById.values()) {
          let fresh: ChatSummary;
          let settled = false;
          try {
            fresh = await this.#chat.service.read(chat.chatId);
            if (fresh.status === 'archived') {
              continue;
            }
            settled = await this.#isChatFullySettled(fresh);
          } catch {
            throw new CliHttpError(
              409,
              force ? 'worktree_chat_stop_timeout' : 'worktree_chat_busy',
              `Failed to verify settle state for chat '${chat.title}' (${chat.chatId}) before removing worktree '${entry.path}'; worktree was preserved.`
            );
          }
          if (!settled) {
            throw new CliHttpError(
              409,
              force ? 'worktree_chat_stop_timeout' : 'worktree_chat_busy',
              `Chat '${fresh.title}' (${fresh.chatId}) in worktree '${entry.path}' became active again before removal; worktree was preserved.`
            );
          }
        }
      } catch (error) {
        for (const restore of dispatchRestores) {
          await Promise.resolve(restore()).catch(() => undefined);
        }
        throw error;
      }

      const removeArgs = ['worktree', 'remove', ...(force ? ['--force'] : []), entry.path];
      const rmRes = await runSafeGit(entry.repoRoot, removeArgs);
      if (rmRes.code !== 0) {
        throw new CliHttpError(
          409,
          'worktree_remove_failed',
          rmRes.stderr.trim() || `git worktree remove failed for '${entry.path}'.`
        );
      }
      await runSafeGit(entry.repoRoot, ['worktree', 'prune']).catch(() => undefined);

      this.#workspaceRoots.revokeManagedWorktree(entry.path);
      this.#removeManagedLedgerEntry(entry.path);

      const archivedChatIds: string[] = [];
      if (input.archiveChats === true) {
        const targetArchiveChats =
          removeCallerChatId === undefined
            ? chatsAtPath
            : chatsAtPath.filter((c) => c.parentChatId === removeCallerChatId);
        const backoffsMs = [40, 80, 160, 320];
        const failedArchives: Array<{ readonly chatId: string; readonly reason: string }> = [];

        for (const chat of targetArchiveChats) {
          let archivedThisChat = false;
          let lastErrorMessage = 'unknown archive error';
          for (let attempt = 0; attempt < 5; attempt++) {
            try {
              const fresh = await this.#chat.service.read(chat.chatId);
              if (fresh.status === 'archived') {
                archivedChatIds.push(chat.chatId);
                archivedThisChat = true;
                await input.onChatArchived?.(chat.chatId);
                break;
              }
              await this.#chat.service.archive(chat.chatId, {
                expectedRevision: fresh.revision
              });
              archivedChatIds.push(chat.chatId);
              archivedThisChat = true;
              await input.onChatArchived?.(chat.chatId);
              break;
            } catch (error) {
              lastErrorMessage = error instanceof Error ? error.message : String(error);
              const code = (error as { readonly code?: unknown })?.code;
              if (
                (code === 'revision_conflict' || code === 'chat_busy') &&
                attempt < backoffsMs.length
              ) {
                await new Promise((resolve) => setTimeout(resolve, backoffsMs[attempt]!));
                continue;
              }
              break;
            }
          }
          if (!archivedThisChat) {
            failedArchives.push({ chatId: chat.chatId, reason: lastErrorMessage });
          }
        }

        if (failedArchives.length > 0) {
          const failedText = failedArchives.map((f) => `${f.chatId}: ${f.reason}`).join('; ');
          throw new CliHttpError(
            409,
            'worktree_archive_incomplete',
            `Worktree '${entry.path}' was removed, archived [${archivedChatIds.join(', ')}], but failed to archive [${failedText}].`
          );
        }
      }

      return {
        removedPath: entry.path,
        branch: entry.branch,
        archivedChatIds,
        forced: force
      };
    } finally {
      this.#removingWorktreePaths.delete(entry.path);
    }
  }

  /**
   * Read-only lookup resolving all Git worktree directories that share the same
   * repository as `directory` (falls back to `[canonicalDir]` for non-git dirs).
   * Never mutates Git state or physical branches.
   */
  async resolveRepoWorktreeDirectories(directory: string): Promise<readonly string[]> {
    const resolved = path.resolve(directory);
    let canonical = resolved;
    try {
      canonical = realpathSync(resolved);
    } catch {
      return [resolved];
    }
    const [topRes, commonRes] = await Promise.all([
      runSafeGit(canonical, ['rev-parse', '--show-toplevel'], 5_000).catch(() => ({
        code: 1,
        stdout: '',
        stderr: ''
      })),
      runSafeGit(canonical, ['rev-parse', '--git-common-dir'], 5_000).catch(() => ({
        code: 1,
        stdout: '',
        stderr: ''
      }))
    ]);
    if (topRes.code !== 0 || commonRes.code !== 0 || !topRes.stdout.trim() || !commonRes.stdout.trim()) {
      return [canonical];
    }
    let repoRoot = canonical;
    try {
      const top = realpathSync(path.resolve(canonical, topRes.stdout.trim()));
      const common = realpathSync(path.resolve(canonical, commonRes.stdout.trim()));
      repoRoot = path.basename(common) === '.git' ? path.dirname(common) : top;
    } catch {
      return [canonical];
    }
    const listRes = await runSafeGit(repoRoot, ['worktree', 'list', '--porcelain', '-z'], 5_000).catch(
      () => ({ code: 1, stdout: '', stderr: '' })
    );
    const dirs = new Set<string>([canonical, repoRoot]);
    if (listRes.code === 0) {
      for (const entry of parsePorcelainWorktreesZ(listRes.stdout)) {
        dirs.add(entry.path);
      }
    }
    return [...dirs];
  }

  /**
   * Read-only lookup of a directory's current Git branch name (never mutates Git).
   */
  async resolveDirectoryGitBranch(directory: string): Promise<string | null> {
    const resolved = path.resolve(directory);
    let canonical = resolved;
    try {
      canonical = realpathSync(resolved);
    } catch {
      return null;
    }
    const branchRes = await runSafeGit(canonical, ['symbolic-ref', '--quiet', '--short', 'HEAD'], 5_000).catch(
      () => ({ code: 1, stdout: '', stderr: '' })
    );
    if (branchRes.code !== 0) return null;
    const branch = branchRes.stdout.trim();
    return branch === '' ? null : branch;
  }

  async #waitForChatExecutionCleared(chatId: string, timeoutMs: number): Promise<boolean> {
    try {
      const initial = await this.#chat.service.read(chatId);
      if (initial.currentInputId === undefined && initial.currentExecutionId === undefined) {
        return true;
      }
    } catch {
      return false;
    }

    return new Promise<boolean>((resolve) => {
      let settled = false;
      let checking = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let pollTimer: ReturnType<typeof setInterval> | undefined;
      let unsubscribe: (() => void) | undefined;

      const finish = (confirmed: boolean) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        if (pollTimer !== undefined) clearInterval(pollTimer);
        unsubscribe?.();
        resolve(confirmed);
      };

      const checkNow = () => {
        if (settled || checking) return;
        checking = true;
        void this.#chat.service
          .read(chatId)
          .then((summary) => {
            if (summary.currentInputId === undefined && summary.currentExecutionId === undefined) {
              finish(true);
            }
          })
          .catch(() => {
            finish(false);
          })
          .finally(() => {
            checking = false;
          });
      };

      const verifyOrFail = () => {
        if (settled) return;
        void this.#chat.service
          .read(chatId)
          .then((summary) => {
            finish(summary.currentInputId === undefined && summary.currentExecutionId === undefined);
          })
          .catch(() => {
            finish(false);
          });
      };

      try {
        unsubscribe = this.#chat.service.subscribeRecords(
          chatId,
          () => {
            checkNow();
          },
          () => {
            verifyOrFail();
          }
        );
      } catch {
        finish(false);
        return;
      }

      timer = setTimeout(verifyOrFail, timeoutMs);
      timer.unref?.();
      pollTimer = setInterval(checkNow, 25);
      pollTimer.unref?.();
      checkNow();
    });
  }
}

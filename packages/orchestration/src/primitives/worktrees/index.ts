import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  OrchestrationConflictError,
  OrchestrationNotFoundError,
  OrchestrationValidationError,
  OrchestrationWorktreeError,
  type AcquireWorkspaceInput,
  type InspectWorkspacePatchOptions,
  type MergeWorkspaceBranchOptions,
  type OrchestrationStorePort,
  type ReleaseWorkspaceOptions,
  type WorkspaceChangedFile,
  type WorkspaceDiffSummary,
  type WorkspaceLease,
  type WorkspaceManager,
  type WorkspaceMergeResult,
  type WorkspacePatchSummary
} from '../../contracts/index.js';

export interface WorkspaceManagerPersistence {
  load(): Readonly<Record<string, WorkspaceLease>> | Promise<Readonly<Record<string, WorkspaceLease>>>;
  save(leases: Readonly<Record<string, WorkspaceLease>>): void | Promise<void>;
}

export interface WorkspaceManagerOptions {
  readonly worktreesRoot?: string;
  readonly initialState?: Readonly<Record<string, WorkspaceLease>>;
  readonly persistence?: WorkspaceManagerPersistence;
  readonly store?: OrchestrationStorePort;
  readonly runId?: string;
  readonly emitEvent?: (
    kind: string,
    payload: Readonly<Record<string, unknown>>
  ) => void | Promise<void>;
}

export const SAFE_GIT_CONFIG_ARGS = [
  '-c',
  'protocol.allow=never',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'diff.external='
] as const;

const WORKTREE_SLUG_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

export function buildCleanGitEnv(): NodeJS.ProcessEnv {
  return {
    ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}),
    HOME: process.env.HOME ?? os.homedir(),
    ...(process.env.TMPDIR !== undefined ? { TMPDIR: process.env.TMPDIR } : {}),
    ...(process.env.SYSTEMROOT !== undefined ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
    LC_ALL: 'C',
    LANG: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_LAZY_FETCH: '1'
  };
}

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OrchestrationValidationError(`${field} must be a non-empty string`);
  }
  return value;
}

function cloneLease(lease: WorkspaceLease): WorkspaceLease {
  return { ...lease };
}

function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function runGit(cwd: string, args: readonly string[]): string {
  try {
    return execFileSync('git', [...SAFE_GIT_CONFIG_ARGS, '-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildCleanGitEnv()
    });
  } catch (err) {
    const error = err as Error & { stderr?: string | Buffer; stdout?: string | Buffer };
    const stderr =
      typeof error.stderr === 'string'
        ? error.stderr
        : error.stderr
          ? error.stderr.toString('utf8')
          : '';
    const detail = stderr.trim() || error.message;
    throw new OrchestrationWorktreeError(`git ${args.join(' ')} failed: ${detail}`, {
      cause: err
    });
  }
}

function isWorktreeHealthy(dir: string): boolean {
  if (!fs.existsSync(dir)) return false;
  try {
    return runGit(dir, ['rev-parse', '--is-inside-work-tree']).trim() === 'true';
  } catch {
    return false;
  }
}

function branchExists(cwd: string, branchName: string): boolean {
  try {
    runGit(cwd, ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`]);
    return true;
  } catch {
    return false;
  }
}

function validateBranchNameShape(cwd: string, branchName: string): void {
  try {
    runGit(cwd, ['check-ref-format', '--branch', branchName]);
  } catch (err) {
    throw new OrchestrationValidationError(
      `branchName must be a valid Git branch name: ${branchName}`,
      { cause: err }
    );
  }
}

function validateWorktreeSlug(worktreesRoot: string, slug: unknown): string {
  if (typeof slug !== 'string' || slug.length === 0 || !WORKTREE_SLUG_RE.test(slug)) {
    throw new OrchestrationValidationError(
      'worktreeSlug must be a clean relative path using only [A-Za-z0-9._-/]'
    );
  }
  const segments = slug.split('/');
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw new OrchestrationValidationError('worktreeSlug must not contain "." or ".." segments');
  }
  const resolvedRoot = path.resolve(worktreesRoot);
  const target = path.resolve(resolvedRoot, slug);
  if (target === resolvedRoot || !target.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new OrchestrationValidationError(`worktreeSlug escapes worktreesRoot: ${slug}`);
  }
  let current = resolvedRoot;
  for (const segment of segments.slice(0, -1)) {
    current = path.join(current, segment);
    try {
      const lstat = fs.lstatSync(current);
      if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
        throw new OrchestrationValidationError(
          `worktreeSlug parent must be a real directory (no symlink escape): ${slug}`
        );
      }
    } catch (err) {
      if (err instanceof OrchestrationValidationError) throw err;
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
  }
  return target;
}

function ensureWorktreeParentSafe(worktreesRoot: string, targetDir: string): void {
  const resolvedRoot = path.resolve(worktreesRoot);
  fs.mkdirSync(resolvedRoot, { recursive: true, mode: 0o700 });
  const relParent = path.relative(resolvedRoot, path.dirname(targetDir));
  if (relParent === '' || relParent === '.') return;
  if (
    relParent === '..' ||
    relParent.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relParent)
  ) {
    throw new OrchestrationValidationError(
      `worktree directory escapes worktreesRoot: ${targetDir}`
    );
  }
  let current = resolvedRoot;
  for (const segment of relParent.split(path.sep)) {
    current = path.join(current, segment);
    try {
      const lstat = fs.lstatSync(current);
      if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
        throw new OrchestrationValidationError(
          `worktree parent must be a real directory (no symlink escape): ${targetDir}`
        );
      }
    } catch (err) {
      if (err instanceof OrchestrationValidationError) throw err;
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    fs.mkdirSync(current, { recursive: true, mode: 0o700 });
  }
}

function pathEntryExists(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw err;
  }
}

function assertWorktreeParentNoSymlink(worktreesRoot: string, targetDir: string): void {
  const resolvedRoot = path.resolve(worktreesRoot);
  const resolvedTarget = path.resolve(targetDir);
  if (
    resolvedTarget === resolvedRoot ||
    !resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)
  ) {
    throw new OrchestrationValidationError(
      `worktree directory escapes worktreesRoot: ${targetDir}`
    );
  }
  const relParent = path.relative(resolvedRoot, path.dirname(resolvedTarget));
  if (relParent === '' || relParent === '.') return;
  let current = resolvedRoot;
  for (const segment of relParent.split(path.sep)) {
    current = path.join(current, segment);
    try {
      const lstat = fs.lstatSync(current);
      if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
        throw new OrchestrationValidationError(
          `worktree parent must be a real directory (no symlink escape): ${targetDir}`
        );
      }
    } catch (err) {
      if (err instanceof OrchestrationValidationError) throw err;
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') break;
      throw err;
    }
  }
}

function leaseMatchesRepoRoot(lease: WorkspaceLease, repoRoot: string): boolean {
  try {
    return safeRealpath(lease.baseDir) === safeRealpath(repoRoot);
  } catch {
    return false;
  }
}

function defaultStorePersistence(
  store: OrchestrationStorePort,
  runId: string
): WorkspaceManagerPersistence {
  return {
    async load(): Promise<Readonly<Record<string, WorkspaceLease>>> {
      const state = await store.loadRunState(runId);
      if (!state) throw new OrchestrationNotFoundError(`Run not found: ${runId}`);
      return state.workspaceLeases;
    },
    async save(leases: Readonly<Record<string, WorkspaceLease>>): Promise<void> {
      const state = await store.loadRunState(runId);
      if (!state) throw new OrchestrationNotFoundError(`Run not found: ${runId}`);
      await store.saveRunState(runId, {
        ...state,
        workspaceLeases: leases,
        updatedAt: new Date().toISOString()
      });
    }
  };
}

function mapPorcelainStatus(code: string): string {
  if (code === '??') return 'untracked';
  if (code.includes('R')) return 'renamed';
  if (code.includes('C')) return 'copied';
  if (code.includes('A')) return 'added';
  if (code.includes('D')) return 'deleted';
  if (code.includes('M')) return 'modified';
  return code.trim() || 'modified';
}

function mapNameStatus(code: string): string {
  if (code.startsWith('R')) return 'renamed';
  if (code.startsWith('C')) return 'copied';
  if (code.startsWith('A')) return 'added';
  if (code.startsWith('D')) return 'deleted';
  if (code.startsWith('M')) return 'modified';
  if (code.startsWith('T')) return 'modified';
  return code.trim() || 'modified';
}

function countUntrackedTextLines(cwd: string, relativePath: string): number | null {
  try {
    const targetPath = path.resolve(cwd, relativePath);
    const relative = path.relative(cwd, targetPath);
    if (
      relative === '' ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      return null;
    }
    const lstat = fs.lstatSync(targetPath);
    if (!lstat.isFile() || lstat.isSymbolicLink()) return null;
    if (lstat.size >= 1024 * 1024) return null;
    const buffer = fs.readFileSync(targetPath);
    if (buffer.length >= 1024 * 1024) return null;
    if (buffer.includes(0)) return null;
    if (!isUtf8(buffer)) return null;
    const text = buffer.toString('utf8');
    if (text.length === 0) return 0;
    const lines = text.split('\n');
    return lines.length - (text.endsWith('\n') ? 1 : 0);
  } catch {
    return null;
  }
}

function parseDiffSummary(
  lease: WorkspaceLease,
  statusOutput: string,
  numstatOutput: string
): WorkspaceDiffSummary {
  const statusByPath = new Map<string, string>();
  for (const rawLine of statusOutput.split('\n')) {
    if (rawLine.trim().length === 0) continue;
    const code = rawLine.slice(0, 2);
    let filePath = rawLine.slice(3).trim();
    if (filePath.includes(' -> ')) {
      filePath = filePath.split(' -> ').at(-1)?.trim() ?? filePath;
    }
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      filePath = filePath.slice(1, -1);
    }
    if (filePath.length > 0) {
      statusByPath.set(filePath, mapPorcelainStatus(code));
    }
  }
  const numstatByPath = parseNumstat(numstatOutput);
  const paths = [...new Set([...statusByPath.keys(), ...numstatByPath.keys()])].sort();
  const changedFiles: WorkspaceChangedFile[] = paths.map((filePath) => {
    const stats = numstatByPath.get(filePath);
    const status = statusByPath.get(filePath) ?? 'modified';
    let additions = stats?.additions ?? 0;
    if (status === 'untracked' && stats === undefined) {
      const counted = countUntrackedTextLines(lease.cwd, filePath);
      if (counted !== null) additions = counted;
    }
    return {
      path: filePath,
      status,
      additions,
      deletions: stats?.deletions ?? 0
    };
  });
  const totalAdditions = changedFiles.reduce((sum, file) => sum + file.additions, 0);
  const totalDeletions = changedFiles.reduce((sum, file) => sum + file.deletions, 0);
  return {
    leaseId: lease.leaseId,
    cwd: lease.cwd,
    changedFiles,
    totalAdditions,
    totalDeletions,
    clean: changedFiles.length === 0
  };
}

function parseNumstat(
  numstatOutput: string
): Map<string, { readonly additions: number; readonly deletions: number }> {
  const numstatByPath = new Map<string, { readonly additions: number; readonly deletions: number }>();
  for (const rawLine of numstatOutput.split('\n')) {
    if (rawLine.trim().length === 0) continue;
    const parts = rawLine.split('\t');
    if (parts.length < 3) continue;
    const additions = parts[0] === '-' ? 0 : Number.parseInt(parts[0]!, 10);
    const deletions = parts[1] === '-' ? 0 : Number.parseInt(parts[1]!, 10);
    let filePath = parts.slice(2).join('\t').trim();
    if (filePath.includes(' => ')) {
      filePath = filePath.split(' => ').at(-1)?.replace(/[{}]/g, '').trim() ?? filePath;
    }
    if (filePath.length > 0) {
      numstatByPath.set(filePath, {
        additions: Number.isFinite(additions) ? additions : 0,
        deletions: Number.isFinite(deletions) ? deletions : 0
      });
    }
  }
  return numstatByPath;
}

function parseNameStatus(nameStatusOutput: string): Map<string, string> {
  const statusByPath = new Map<string, string>();
  for (const rawLine of nameStatusOutput.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const parts = line.split('\t');
    if (parts.length < 2) continue;
    const code = parts[0]!;
    const filePath = parts.at(-1)?.trim() ?? '';
    if (filePath.length > 0) {
      statusByPath.set(filePath, mapNameStatus(code));
    }
  }
  return statusByPath;
}

function buildPatchDiffSummary(
  lease: WorkspaceLease,
  numstatOutput: string,
  nameStatusOutput: string,
  untrackedPaths: readonly string[]
): WorkspaceDiffSummary {
  const statusByPath = parseNameStatus(nameStatusOutput);
  for (const filePath of untrackedPaths) {
    if (!statusByPath.has(filePath)) statusByPath.set(filePath, 'untracked');
  }
  const numstatByPath = parseNumstat(numstatOutput);
  const paths = [...new Set([...statusByPath.keys(), ...numstatByPath.keys()])].sort();
  const changedFiles: WorkspaceChangedFile[] = paths.map((filePath) => {
    const stats = numstatByPath.get(filePath);
    const status = statusByPath.get(filePath) ?? 'modified';
    let additions = stats?.additions ?? 0;
    if (status === 'untracked' && stats === undefined) {
      const counted = countUntrackedTextLines(lease.cwd, filePath);
      if (counted !== null) additions = counted;
    }
    return {
      path: filePath,
      status,
      additions,
      deletions: stats?.deletions ?? 0
    };
  });
  const totalAdditions = changedFiles.reduce((sum, file) => sum + file.additions, 0);
  const totalDeletions = changedFiles.reduce((sum, file) => sum + file.deletions, 0);
  return {
    leaseId: lease.leaseId,
    cwd: lease.cwd,
    changedFiles,
    totalAdditions,
    totalDeletions,
    clean: changedFiles.length === 0
  };
}

function isSafeRelativePath(cwd: string, relativePath: string): string | null {
  const targetPath = path.resolve(cwd, relativePath);
  const relative = path.relative(cwd, targetPath);
  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return null;
  }
  return targetPath;
}

function buildUntrackedPatch(
  cwd: string,
  untrackedPaths: readonly string[]
): { readonly patch: string; readonly includedPaths: readonly string[] } {
  const chunks: string[] = [];
  const includedPaths: string[] = [];
  for (const relativePath of untrackedPaths) {
    const targetPath = isSafeRelativePath(cwd, relativePath);
    if (!targetPath) continue;
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(targetPath);
    } catch {
      continue;
    }
    if (!lstat.isFile() || lstat.isSymbolicLink()) continue;
    includedPaths.push(relativePath);
    let buffer: Buffer;
    try {
      buffer = fs.readFileSync(targetPath);
    } catch {
      continue;
    }
    const header = [
      `diff --git a/${relativePath} b/${relativePath}`,
      'new file mode 100644',
      '--- /dev/null',
      `+++ b/${relativePath}`
    ].join('\n');
    if (buffer.includes(0) || !isUtf8(buffer)) {
      chunks.push(`${header}\nBinary file not shown\n`);
      continue;
    }
    const text = buffer.toString('utf8');
    const hasTrailingNewline = text.endsWith('\n');
    const bodyText = hasTrailingNewline ? text.slice(0, -1) : text;
    const lines = text.length === 0 ? [] : bodyText.split('\n');
    if (lines.length === 0) {
      chunks.push(`${header}\n`);
      continue;
    }
    const hunkHeader = `@@ -0,0 +1,${lines.length} @@`;
    const addedLines = lines.map((line) => `+${line}`).join('\n');
    const noNewline = hasTrailingNewline ? '' : '\n\\ No newline at end of file';
    chunks.push(`${header}\n${hunkHeader}\n${addedLines}${noNewline}\n`);
  }
  return { patch: chunks.join(''), includedPaths };
}

function truncateUtf8(text: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return { text: bytes.subarray(0, end).toString('utf8'), truncated: true };
}

function cleanActiveLease(lease: WorkspaceLease): WorkspaceLease {
  const cleaned: Record<string, unknown> = { ...lease, status: 'active' };
  delete cleaned.worktreeFate;
  delete cleaned.releasedAt;
  return cleaned as unknown as WorkspaceLease;
}

export function createWorkspaceManager(options: WorkspaceManagerOptions = {}): WorkspaceManager {
  const worktreesRoot = path.resolve(
    options.worktreesRoot ?? path.join(os.tmpdir(), 'sidera-orchestration-worktrees')
  );
  const persistence =
    options.persistence ??
    (options.store && options.runId
      ? defaultStorePersistence(options.store, options.runId)
      : null);

  let localLeases: Record<string, WorkspaceLease> = {
    ...(options.initialState ?? {})
  };

  let lock: Promise<void> = Promise.resolve();
  const withLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const previous = lock;
    let release: () => void = () => {};
    lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const loadLeases = async (): Promise<Record<string, WorkspaceLease>> => {
    if (persistence) {
      return { ...(await persistence.load()) };
    }
    return { ...localLeases };
  };

  const saveLeases = async (leases: Record<string, WorkspaceLease>): Promise<void> => {
    if (persistence) {
      await persistence.save(leases);
    } else {
      localLeases = leases;
    }
  };

  const emit = async (
    kind: string,
    payload: Readonly<Record<string, unknown>>
  ): Promise<void> => {
    if (options.emitEvent) {
      await options.emitEvent(kind, payload);
    }
  };

  return {
    async acquireWorkspace(input: AcquireWorkspaceInput): Promise<WorkspaceLease> {
      return withLock(async () => {
        const rawBaseDir = requireNonEmpty(input.baseDir, 'baseDir');
        const ownerId = requireNonEmpty(input.ownerId, 'ownerId');
        if (input.isolation !== 'shared' && input.isolation !== 'worktree') {
          throw new OrchestrationValidationError(
            `Unsupported isolation: ${String(input.isolation)}`
          );
        }
        if (input.access !== 'read-only' && input.access !== 'full-access') {
          throw new OrchestrationValidationError(`Unsupported access: ${String(input.access)}`);
        }
        let startPoint = 'HEAD';
        if (input.baseBranch !== undefined) {
          if (
            typeof input.baseBranch !== 'string' ||
            input.baseBranch.trim().length === 0 ||
            input.baseBranch.includes('\0') ||
            input.baseBranch.trim().startsWith('-')
          ) {
            throw new OrchestrationValidationError(
              'baseBranch must be a valid non-flag Git revision'
            );
          }
          startPoint = input.baseBranch.trim();
        }
        if (input.branchName !== undefined) {
          if (
            typeof input.branchName !== 'string' ||
            input.branchName.trim().length === 0 ||
            input.branchName.includes('\0') ||
            input.branchName.trim().startsWith('-')
          ) {
            throw new OrchestrationValidationError(
              'branchName must be a valid non-flag Git branch name'
            );
          }
        }
        let slugWorktreeDir: string | undefined;
        if (input.worktreeSlug !== undefined) {
          slugWorktreeDir = validateWorktreeSlug(worktreesRoot, input.worktreeSlug);
        }
        const resolvedBase = path.resolve(rawBaseDir);
        let lstat: fs.Stats;
        try {
          lstat = fs.lstatSync(resolvedBase);
        } catch (err) {
          throw new OrchestrationValidationError(`baseDir does not exist: ${rawBaseDir}`, {
            cause: err
          });
        }
        if (lstat.isSymbolicLink()) {
          throw new OrchestrationValidationError(
            `baseDir must not be a symbolic link: ${rawBaseDir}`
          );
        }
        let stat: fs.Stats;
        try {
          stat = fs.statSync(resolvedBase);
        } catch (err) {
          throw new OrchestrationValidationError(`baseDir does not exist: ${rawBaseDir}`, {
            cause: err
          });
        }
        if (!stat.isDirectory()) {
          throw new OrchestrationValidationError(`baseDir is not a directory: ${rawBaseDir}`);
        }
        let realBase: string;
        try {
          realBase = fs.realpathSync(resolvedBase);
        } catch (err) {
          throw new OrchestrationValidationError(`baseDir cannot be resolved: ${rawBaseDir}`, {
            cause: err
          });
        }
        if (path.dirname(realBase) === realBase) {
          throw new OrchestrationValidationError(
            `baseDir must not be the filesystem root: ${realBase}`
          );
        }

        const leases = await loadLeases();
        if (input.access === 'full-access' && input.isolation === 'shared') {
          const conflict = Object.values(leases).find(
            (lease) =>
              lease.status === 'active' &&
              lease.access === 'full-access' &&
              safeRealpath(lease.cwd) === realBase
          );
          if (conflict) {
            throw new OrchestrationConflictError(
              `Exclusive full-access workspace lease already held for ${realBase} by ${conflict.ownerId} (${conflict.leaseId})`
            );
          }
        }

        const leaseId = `ws-${randomUUID()}`;
        const createdAt = new Date().toISOString();
        let cwd = realBase;
        let worktreeDir: string | undefined;
        let baseCommit: string | undefined;
        if (input.isolation === 'worktree') {
          const isWorkTree = runGit(realBase, ['rev-parse', '--is-inside-work-tree']).trim();
          if (isWorkTree !== 'true') {
            throw new OrchestrationWorktreeError(`baseDir is not a Git repository: ${realBase}`);
          }
          const repoRoot = runGit(realBase, ['rev-parse', '--show-toplevel']).trim();
          if (repoRoot.length === 0) {
            throw new OrchestrationWorktreeError(`Unable to locate Git repository root for ${realBase}`);
          }
          if (input.branchName !== undefined) {
            validateBranchNameShape(repoRoot, input.branchName);
          }
          baseCommit = runGit(repoRoot, [
            'rev-parse',
            '--verify',
            `${startPoint}^{commit}`
          ]).trim();
          fs.mkdirSync(worktreesRoot, { recursive: true, mode: 0o700 });
          worktreeDir = slugWorktreeDir ?? path.join(worktreesRoot, leaseId);

          if (input.reuseExistingBranch === true && input.branchName !== undefined) {
            const matchingLeases = Object.values(leases).filter(
              (lease) =>
                lease.status === 'active' &&
                lease.isolation === 'worktree' &&
                lease.branchName === input.branchName &&
                lease.worktreeDir !== undefined &&
                isWorktreeHealthy(lease.worktreeDir) &&
                leaseMatchesRepoRoot(lease, repoRoot)
            );
            if (matchingLeases.length > 0) {
              if (input.access === 'full-access') {
                const writerConflict = matchingLeases.find(
                  (lease) => lease.access === 'full-access' && lease.ownerId !== ownerId
                );
                if (writerConflict) {
                  throw new OrchestrationConflictError(
                    `Exclusive full-access worktree lease already held for branch ${input.branchName} by ${writerConflict.ownerId} (${writerConflict.leaseId})`
                  );
                }
              }
              const reusedActiveLease = matchingLeases[0]!;
              worktreeDir = reusedActiveLease.worktreeDir!;
              baseCommit = reusedActiveLease.baseCommit ?? baseCommit;
              const lease: WorkspaceLease = {
                leaseId,
                baseDir: realBase,
                cwd: worktreeDir,
                ownerId,
                isolation: input.isolation,
                access: input.access,
                ...(input.branchName !== undefined ? { branchName: input.branchName } : {}),
                ...(reusedActiveLease.baseBranch !== undefined
                  ? { baseBranch: reusedActiveLease.baseBranch }
                  : input.baseBranch !== undefined
                    ? { baseBranch: startPoint }
                    : {}),
                ...(baseCommit !== undefined ? { baseCommit } : {}),
                worktreeDir,
                status: 'active',
                createdAt
              };
              leases[leaseId] = lease;
              await saveLeases(leases);
              await emit('workspace_acquired', { lease });
              return cloneLease(lease);
            }
          }

          const existingBranch =
            input.branchName !== undefined && branchExists(repoRoot, input.branchName);
          if (input.reuseExistingBranch === true && existingBranch) {
            if (pathEntryExists(worktreeDir)) {
              throw new OrchestrationConflictError(
                `Worktree directory already exists: ${worktreeDir}`
              );
            }
            ensureWorktreeParentSafe(worktreesRoot, worktreeDir);
            runGit(repoRoot, ['worktree', 'prune']);
            try {
              runGit(repoRoot, ['worktree', 'add', worktreeDir, input.branchName!]);
            } catch (err) {
              try {
                fs.rmSync(worktreeDir, { recursive: true, force: true });
              } catch {
                // Best-effort cleanup after failed worktree creation.
              }
              if (err instanceof OrchestrationWorktreeError) throw err;
              throw new OrchestrationWorktreeError(
                `Failed to check out existing branch "${input.branchName}" for ${realBase}`,
                { cause: err }
              );
            }
          } else {
            if (pathEntryExists(worktreeDir)) {
              throw new OrchestrationConflictError(
                `Worktree directory already exists: ${worktreeDir}`
              );
            }
            ensureWorktreeParentSafe(worktreesRoot, worktreeDir);
            const args = input.branchName
              ? ['worktree', 'add', '-b', input.branchName, worktreeDir, startPoint]
              : ['worktree', 'add', '--detach', worktreeDir, startPoint];
            try {
              runGit(repoRoot, args);
            } catch (err) {
              try {
                fs.rmSync(worktreeDir, { recursive: true, force: true });
              } catch {
                // Best-effort cleanup after failed worktree creation.
              }
              if (err instanceof OrchestrationWorktreeError) throw err;
              throw new OrchestrationWorktreeError(
                `Failed to create Git worktree for ${realBase}`,
                { cause: err }
              );
            }
          }
          cwd = worktreeDir;
        }

        const lease: WorkspaceLease = {
          leaseId,
          baseDir: realBase,
          cwd,
          ownerId,
          isolation: input.isolation,
          access: input.access,
          ...(input.branchName !== undefined ? { branchName: input.branchName } : {}),
          ...(input.baseBranch !== undefined ? { baseBranch: startPoint } : {}),
          ...(baseCommit !== undefined ? { baseCommit } : {}),
          ...(worktreeDir !== undefined ? { worktreeDir } : {}),
          status: 'active',
          createdAt
        };
        leases[leaseId] = lease;
        await saveLeases(leases);
        await emit('workspace_acquired', { lease });
        return cloneLease(lease);
      });
    },

    async releaseWorkspace(
      leaseId: string,
      releaseOptions?: ReleaseWorkspaceOptions
    ): Promise<WorkspaceLease> {
      return withLock(async () => {
        const leases = await loadLeases();
        const lease = leases[leaseId];
        if (!lease) {
          throw new OrchestrationNotFoundError(`Workspace lease not found: ${leaseId}`);
        }
        const targetResolved = path.resolve(lease.worktreeDir ?? lease.cwd);
        const sharedByOtherActiveLease = Object.values(leases).some(
          (other) =>
            other.leaseId !== leaseId &&
            other.status === 'active' &&
            path.resolve(other.worktreeDir ?? other.cwd) === targetResolved
        );
        const performWorktreeRemoval = (
          force: boolean
        ): WorkspaceLease['worktreeFate'] => {
          const targetDir = lease.worktreeDir ?? lease.cwd;
          if (force) {
            runGit(lease.baseDir, ['worktree', 'remove', '--force', targetDir]);
            return 'removed';
          }
          let known = true;
          let dirty = false;
          try {
            const status = runGit(targetDir, ['status', '--porcelain', '-uall']);
            dirty = status.trim().length > 0;
          } catch {
            known = false;
          }
          if (!known || dirty) return 'kept_dirty';
          runGit(lease.baseDir, ['worktree', 'remove', targetDir]);
          return 'removed';
        };
        if (lease.status === 'released') {
          if (
            lease.isolation === 'worktree' &&
            (lease.worktreeFate === 'kept' || lease.worktreeFate === 'kept_dirty') &&
            releaseOptions?.removeWorktree === true
          ) {
            const worktreeFate = sharedByOtherActiveLease
              ? 'kept'
              : performWorktreeRemoval(releaseOptions.force === true);
            const cleaned: WorkspaceLease = { ...lease, worktreeFate };
            leases[leaseId] = cleaned;
            await saveLeases(leases);
            await emit('workspace_released', { lease: cleaned });
            return cloneLease(cleaned);
          }
          return cloneLease(lease);
        }
        let worktreeFate: WorkspaceLease['worktreeFate'];
        if (lease.isolation === 'worktree') {
          if (releaseOptions?.removeWorktree === false || sharedByOtherActiveLease) {
            worktreeFate = 'kept';
          } else {
            worktreeFate = performWorktreeRemoval(releaseOptions?.force === true);
          }
        }
        const released: WorkspaceLease = {
          ...lease,
          status: 'released',
          ...(worktreeFate !== undefined ? { worktreeFate } : {}),
          releasedAt: new Date().toISOString()
        };
        leases[leaseId] = released;
        await saveLeases(leases);
        await emit('workspace_released', { lease: released });
        return cloneLease(released);
      });
    },

    async inspectWorkspaceDiff(leaseId: string): Promise<WorkspaceDiffSummary> {
      return withLock(async () => {
        const leases = await loadLeases();
        const lease = leases[leaseId];
        if (!lease) {
          throw new OrchestrationNotFoundError(`Workspace lease not found: ${leaseId}`);
        }
        const statusOutput = runGit(lease.cwd, ['status', '--porcelain', '-uall']);
        const numstatOutput = runGit(lease.cwd, ['diff', '--numstat', 'HEAD']);
        return parseDiffSummary(lease, statusOutput, numstatOutput);
      });
    },

    async reattachWorkspace(leaseId: string): Promise<{
      readonly lease: WorkspaceLease;
      readonly recreated: boolean;
    }> {
      return withLock(async () => {
        const leases = await loadLeases();
        const lease = leases[leaseId];
        if (!lease) {
          throw new OrchestrationNotFoundError(`Workspace lease not found: ${leaseId}`);
        }
        if (lease.isolation !== 'worktree' || !lease.branchName) {
          throw new OrchestrationValidationError(
            'reattachWorkspace requires a worktree lease with a branchName'
          );
        }
        const targetDir = lease.worktreeDir ?? lease.cwd;
        assertWorktreeParentNoSymlink(worktreesRoot, targetDir);
        if (isWorktreeHealthy(targetDir)) {
          if (lease.status === 'released' || lease.worktreeFate !== undefined || lease.releasedAt !== undefined) {
            const activeLease = cleanActiveLease(lease);
            leases[leaseId] = activeLease;
            await saveLeases(leases);
            return { lease: cloneLease(activeLease), recreated: false };
          }
          return { lease: cloneLease(lease), recreated: false };
        }
        try {
          if (pathEntryExists(targetDir)) {
            fs.rmSync(targetDir, { recursive: true, force: true });
          }
        } catch (err) {
          throw new OrchestrationWorktreeError(
            `Failed to remove broken worktree directory ${targetDir}`,
            { cause: err }
          );
        }
        runGit(lease.baseDir, ['worktree', 'prune']);
        if (!branchExists(lease.baseDir, lease.branchName)) {
          throw new OrchestrationWorktreeError(
            `Branch "${lease.branchName}" no longer exists in ${lease.baseDir}`
          );
        }
        ensureWorktreeParentSafe(worktreesRoot, targetDir);
        try {
          runGit(lease.baseDir, ['worktree', 'add', targetDir, lease.branchName]);
        } catch (err) {
          throw new OrchestrationWorktreeError(
            `Failed to reattach worktree for branch "${lease.branchName}"`,
            { cause: err }
          );
        }
        const activeLease = cleanActiveLease(lease);
        leases[leaseId] = activeLease;
        await saveLeases(leases);
        await emit('workspace_reattached', { lease: activeLease, recreated: true });
        return { lease: cloneLease(activeLease), recreated: true };
      });
    },

    async inspectWorkspacePatch(
      leaseId: string,
      patchOptions?: InspectWorkspacePatchOptions
    ): Promise<WorkspacePatchSummary> {
      return withLock(async () => {
        const leases = await loadLeases();
        const lease = leases[leaseId];
        if (!lease) {
          throw new OrchestrationNotFoundError(`Workspace lease not found: ${leaseId}`);
        }
        const maxBytes = Math.max(1024, patchOptions?.maxBytes ?? 256 * 1024);
        const worktreeTarget = lease.worktreeDir ?? lease.cwd;
        const worktreeUsable = isWorktreeHealthy(worktreeTarget);

        if (worktreeUsable) {
          const headCommit = runGit(worktreeTarget, ['rev-parse', 'HEAD']).trim();
          let mergeBase: string | null = null;
          let diffBase = 'HEAD';
          if (patchOptions?.includeCommittedBranchChanges !== false) {
            let computedMergeBase: string | undefined;
            if (lease.baseBranch) {
              try {
                const candidate = runGit(worktreeTarget, [
                  'merge-base',
                  'HEAD',
                  lease.baseBranch
                ]).trim();
                if (candidate.length > 0) computedMergeBase = candidate;
              } catch {
                computedMergeBase = undefined;
              }
            }
            if (!computedMergeBase && lease.baseCommit) {
              computedMergeBase = lease.baseCommit;
            }
            if (computedMergeBase) {
              mergeBase = computedMergeBase;
              diffBase = computedMergeBase;
            }
          }
          const trackedPatch = runGit(worktreeTarget, ['diff', '--no-ext-diff', diffBase]);
          const numstatOutput = runGit(worktreeTarget, ['diff', '--numstat', diffBase]);
          const nameStatusOutput = runGit(worktreeTarget, ['diff', '--name-status', diffBase]);
          const untrackedRaw = runGit(worktreeTarget, [
            'ls-files',
            '--others',
            '--exclude-standard',
            '-z'
          ]);
          const untrackedPaths = untrackedRaw.split('\0').filter((entry) => entry.length > 0);
          const untracked = buildUntrackedPatch(worktreeTarget, untrackedPaths);
          const combinedPatch =
            trackedPatch.length > 0 && untracked.patch.length > 0 && !trackedPatch.endsWith('\n')
              ? `${trackedPatch}\n${untracked.patch}`
              : `${trackedPatch}${untracked.patch}`;
          const truncated = truncateUtf8(combinedPatch, maxBytes);
          const diffStat = buildPatchDiffSummary(
            lease,
            numstatOutput,
            nameStatusOutput,
            untracked.includedPaths
          );
          return {
            leaseId,
            cwd: lease.cwd,
            ...(lease.branchName !== undefined ? { branchName: lease.branchName } : {}),
            ...(lease.baseBranch !== undefined ? { baseBranch: lease.baseBranch } : {}),
            baseCommit: lease.baseCommit ?? null,
            headCommit,
            mergeBase,
            diffStat,
            patch: truncated.text,
            patchTruncated: truncated.truncated
          };
        }

        if (lease.branchName && branchExists(lease.baseDir, lease.branchName)) {
          let resolvedBase = lease.baseCommit;
          if (!resolvedBase) {
            try {
              const candidate = runGit(lease.baseDir, [
                'merge-base',
                lease.baseBranch ?? 'HEAD',
                lease.branchName
              ]).trim();
              if (candidate.length > 0) resolvedBase = candidate;
            } catch {
              resolvedBase = undefined;
            }
          }
          const rangeBase = resolvedBase ?? 'HEAD';
          const range = `${rangeBase}...${lease.branchName}`;
          const patch = runGit(lease.baseDir, ['diff', '--no-ext-diff', range]);
          const numstatOutput = runGit(lease.baseDir, ['diff', '--numstat', range]);
          const nameStatusOutput = runGit(lease.baseDir, ['diff', '--name-status', range]);
          const headCommit = runGit(lease.baseDir, [
            'rev-parse',
            '--verify',
            `${lease.branchName}^{commit}`
          ]).trim();
          let mergeBase: string | null = resolvedBase ?? null;
          try {
            const candidate = runGit(lease.baseDir, [
              'merge-base',
              rangeBase,
              lease.branchName
            ]).trim();
            if (candidate.length > 0) mergeBase = candidate;
          } catch {
            // Preserve resolvedBase as mergeBase fallback.
          }
          const truncated = truncateUtf8(patch, maxBytes);
          const diffStat = buildPatchDiffSummary(lease, numstatOutput, nameStatusOutput, []);
          return {
            leaseId,
            cwd: null,
            ...(lease.branchName !== undefined ? { branchName: lease.branchName } : {}),
            ...(lease.baseBranch !== undefined ? { baseBranch: lease.baseBranch } : {}),
            baseCommit: lease.baseCommit ?? null,
            headCommit,
            mergeBase,
            diffStat,
            patch: truncated.text,
            patchTruncated: truncated.truncated
          };
        }

        throw new OrchestrationWorktreeError(
          `Workspace worktree directory is missing for lease ${leaseId} and no branch is available to inspect`
        );
      });
    },

    async mergeWorkspaceBranch(
      leaseId: string,
      mergeOptions?: MergeWorkspaceBranchOptions
    ): Promise<WorkspaceMergeResult> {
      return withLock(async () => {
        const leases = await loadLeases();
        const lease = leases[leaseId];
        if (!lease) {
          throw new OrchestrationNotFoundError(`Workspace lease not found: ${leaseId}`);
        }
        if (lease.isolation !== 'worktree' || !lease.branchName) {
          throw new OrchestrationValidationError(
            'mergeWorkspaceBranch requires a worktree lease with a branchName'
          );
        }
        const targetBranch = (mergeOptions?.targetBranch ?? lease.baseBranch ?? '').trim();
        if (
          targetBranch.length === 0 ||
          targetBranch.includes('\0') ||
          targetBranch.startsWith('-')
        ) {
          throw new OrchestrationValidationError(
            'targetBranch must be a valid non-flag Git branch name'
          );
        }
        validateBranchNameShape(lease.baseDir, targetBranch);
        if (!branchExists(lease.baseDir, lease.branchName)) {
          throw new OrchestrationWorktreeError(
            `Branch "${lease.branchName}" no longer exists in ${lease.baseDir}`
          );
        }
        const worktreeTarget = lease.worktreeDir ?? lease.cwd;
        if (fs.existsSync(worktreeTarget)) {
          const worktreeStatus = runGit(worktreeTarget, ['status', '--porcelain', '-uall']);
          if (worktreeStatus.trim().length > 0) {
            throw new OrchestrationConflictError(
              'Worktree has uncommitted changes; commit or clean before merging'
            );
          }
        }
        const baseStatus = runGit(lease.baseDir, ['status', '--porcelain', '-uall']);
        if (baseStatus.trim().length > 0) {
          throw new OrchestrationConflictError(
            'Base workspace has uncommitted changes; commit or clean before merging'
          );
        }
        const currentBranch = runGit(lease.baseDir, ['branch', '--show-current']).trim();
        if (currentBranch !== targetBranch) {
          runGit(lease.baseDir, ['checkout', targetBranch]);
        }
        const authorName = mergeOptions?.authorName ?? 'Sidera';
        const authorEmail = mergeOptions?.authorEmail ?? 'sidera@local';
        const commitMessage =
          mergeOptions?.commitMessage ??
          `Merge branch '${lease.branchName}' into ${targetBranch}`;
        if (authorName.includes('\0') || authorEmail.includes('\0') || commitMessage.includes('\0')) {
          throw new OrchestrationValidationError('Merge options must not contain NUL bytes');
        }
        try {
          runGit(lease.baseDir, [
            '-c',
            `user.name=${authorName}`,
            '-c',
            `user.email=${authorEmail}`,
            'merge',
            '--no-ff',
            lease.branchName,
            '-m',
            commitMessage
          ]);
        } catch (err) {
          try {
            runGit(lease.baseDir, ['merge', '--abort']);
          } catch {
            // Merge abort is best-effort when merge never entered a conflicted state.
          }
          throw new OrchestrationWorktreeError(
            `Failed to merge branch "${lease.branchName}" into "${targetBranch}"`,
            { cause: err }
          );
        }
        const mergeCommit = runGit(lease.baseDir, ['rev-parse', 'HEAD']).trim();
        const result: WorkspaceMergeResult = {
          leaseId,
          branchName: lease.branchName,
          targetBranch,
          merged: true,
          mergeCommit
        };
        await emit('workspace_merged', { ...result });
        return result;
      });
    },

    async getWorkspaceLease(leaseId: string): Promise<WorkspaceLease | null> {
      return withLock(async () => {
        const leases = await loadLeases();
        const lease = leases[leaseId];
        return lease ? cloneLease(lease) : null;
      });
    },

    async listWorkspaceLeases(): Promise<readonly WorkspaceLease[]> {
      return withLock(async () => {
        const leases = await loadLeases();
        return Object.values(leases).map(cloneLease);
      });
    }
  };
}

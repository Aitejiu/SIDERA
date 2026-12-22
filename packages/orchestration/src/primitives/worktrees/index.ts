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
  type OrchestrationStorePort,
  type ReleaseWorkspaceOptions,
  type WorkspaceChangedFile,
  type WorkspaceDiffSummary,
  type WorkspaceLease,
  type WorkspaceManager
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

function countUntrackedTextLines(cwd: string, relativePath: string): number | null {
  try {
    const targetPath = path.resolve(cwd, relativePath);
    const relative = path.relative(cwd, targetPath);
    if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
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

export function createWorkspaceManager(options: WorkspaceManagerOptions = {}): WorkspaceManager {
  const worktreesRoot =
    options.worktreesRoot ?? path.join(os.tmpdir(), 'sidera-orchestration-worktrees');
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
        if (input.isolation === 'worktree') {
          const isWorkTree = runGit(realBase, ['rev-parse', '--is-inside-work-tree']).trim();
          if (isWorkTree !== 'true') {
            throw new OrchestrationWorktreeError(`baseDir is not a Git repository: ${realBase}`);
          }
          const repoRoot = runGit(realBase, ['rev-parse', '--show-toplevel']).trim();
          if (repoRoot.length === 0) {
            throw new OrchestrationWorktreeError(`Unable to resolve Git repository root for ${realBase}`);
          }
          fs.mkdirSync(worktreesRoot, { recursive: true, mode: 0o700 });
          worktreeDir = path.join(worktreesRoot, leaseId);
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
            const worktreeFate = performWorktreeRemoval(releaseOptions.force === true);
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
          if (releaseOptions?.removeWorktree === false) {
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

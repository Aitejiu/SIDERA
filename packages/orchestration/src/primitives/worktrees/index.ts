import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OrchestrationValidationError(`${field} must be a non-empty string`);
  }
  return value;
}

function cloneLease(lease: WorkspaceLease): WorkspaceLease {
  return { ...lease };
}

function runGit(cwd: string, args: readonly string[]): string {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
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
    return {
      path: filePath,
      status: statusByPath.get(filePath) ?? 'modified',
      additions: stats?.additions ?? 0,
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
        let stat: fs.Stats;
        try {
          stat = fs.statSync(rawBaseDir);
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
          realBase = fs.realpathSync(rawBaseDir);
        } catch (err) {
          throw new OrchestrationValidationError(`baseDir cannot be resolved: ${rawBaseDir}`, {
            cause: err
          });
        }

        const leases = await loadLeases();
        if (input.access === 'full-access' && input.isolation === 'shared') {
          const conflict = Object.values(leases).find(
            (lease) =>
              lease.status === 'active' &&
              lease.isolation === 'shared' &&
              lease.access === 'full-access' &&
              lease.baseDir === realBase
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
            ? ['worktree', 'add', '-b', input.branchName, worktreeDir, 'HEAD']
            : ['worktree', 'add', '--detach', worktreeDir, 'HEAD'];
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
        if (lease.status === 'released') return cloneLease(lease);
        if (lease.isolation === 'worktree' && releaseOptions?.removeWorktree !== false) {
          const targetDir = lease.worktreeDir ?? lease.cwd;
          const args = [
            'worktree',
            'remove',
            ...(releaseOptions?.force ? ['--force'] : []),
            targetDir
          ];
          runGit(lease.baseDir, args);
        }
        const released: WorkspaceLease = {
          ...lease,
          status: 'released',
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
        const statusOutput = runGit(lease.cwd, ['status', '--porcelain']);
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

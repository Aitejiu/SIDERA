import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildCleanGitEnv,
  type WorkspaceChangedFile
} from '@sidera/orchestration';
import { truncateUtf8Bytes } from '../../shared/utf8.js';

const SAFE_GIT_CONFIG_ARGS = [
  '-c',
  'protocol.allow=never',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'gc.auto=0'
] as const;

export interface GitResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export async function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs = 8000
): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      [...SAFE_GIT_CONFIG_ARGS, '-C', cwd, ...args],
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        env: buildCleanGitEnv()
      },
      (error, stdout, stderr) => {
        if (error) {
          const rawCode = (error as NodeJS.ErrnoException & { code?: unknown }).code;
          resolve({
            code: typeof rawCode === 'number' ? rawCode : 1,
            stdout: typeof stdout === 'string' ? stdout : '',
            stderr: typeof stderr === 'string' ? stderr : ''
          });
        } else {
          resolve({
            code: 0,
            stdout: typeof stdout === 'string' ? stdout : '',
            stderr: typeof stderr === 'string' ? stderr : ''
          });
        }
      }
    );
  });
}

export async function resolveGitCommit(
  cwd: string,
  args: readonly string[]
): Promise<string | null> {
  const result = await runGit(cwd, args);
  if (result.code !== 0) return null;
  const trimmed = result.stdout.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export async function isGitRepository(projectPath: string): Promise<boolean> {
  const result = await runGit(projectPath, ['rev-parse', '--is-inside-work-tree']);
  return result.code === 0 && result.stdout.trim() === 'true';
}

export function isValidBranchName(branch: string): boolean {
  if (
    branch.length === 0 ||
    branch.startsWith('-') ||
    branch.includes('..') ||
    branch.includes('~') ||
    branch.includes('^') ||
    branch.includes(':') ||
    branch.includes('?') ||
    branch.includes('*') ||
    branch.includes('[') ||
    branch.includes('\\') ||
    branch.includes(' ') ||
    branch.includes('\0') ||
    branch.includes('\n') ||
    branch.includes('\r') ||
    branch.endsWith('/') ||
    branch.endsWith('.lock') ||
    branch.includes('//')
  ) {
    return false;
  }
  return true;
}

export async function createWorktree(
  projectPath: string,
  worktreePath: string,
  branch: string,
  baseRef: string
): Promise<{ readonly ok: boolean; readonly baseCommit: string | null; readonly error?: string }> {
  if (!isValidBranchName(branch)) {
    return { ok: false, baseCommit: null, error: `Invalid branch name: ${branch}` };
  }
  const check = await runGit(projectPath, ['check-ref-format', '--branch', branch]);
  if (check.code !== 0) {
    return { ok: false, baseCommit: null, error: `Invalid branch name: ${branch}` };
  }
  const baseCommit = await resolveGitCommit(projectPath, ['rev-parse', '--verify', `${baseRef}^{commit}`]);
  if (baseCommit === null) {
    return { ok: false, baseCommit: null, error: `Base ref not found: ${baseRef}` };
  }
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true, mode: 0o700 });
  const add = await runGit(projectPath, ['worktree', 'add', '-b', branch, worktreePath, baseRef], 20_000);
  if (add.code !== 0) {
    return {
      ok: false,
      baseCommit,
      error: `git worktree add failed: ${add.stderr.trim() || add.stdout.trim()}`
    };
  }
  return { ok: true, baseCommit };
}

export async function reattachWorktree(
  projectPath: string,
  worktreePath: string,
  branch: string
): Promise<{ readonly ok: boolean; readonly error?: string; readonly recreated: boolean }> {
  if (fs.existsSync(path.join(worktreePath, '.git'))) {
    const check = await runGit(worktreePath, ['rev-parse', '--is-inside-work-tree']);
    if (check.code === 0 && check.stdout.trim() === 'true') {
      return { ok: true, recreated: false };
    }
  }
  if (fs.existsSync(worktreePath)) {
    try {
      fs.rmSync(worktreePath, { recursive: true, force: true });
    } catch {
      // Best-effort removal of stale worktree path.
    }
  }
  await runGit(projectPath, ['worktree', 'prune']);
  const branchCommit = await resolveGitCommit(projectPath, ['rev-parse', '--verify', `${branch}^{commit}`]);
  if (branchCommit === null) {
    return { ok: false, error: `Branch not found: ${branch}`, recreated: false };
  }
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true, mode: 0o700 });
  const add = await runGit(projectPath, ['worktree', 'add', worktreePath, branch], 20_000);
  if (add.code !== 0) {
    return {
      ok: false,
      error: `git worktree add failed: ${add.stderr.trim() || add.stdout.trim()}`,
      recreated: false
    };
  }
  return { ok: true, recreated: true };
}

export async function removeWorktree(
  projectPath: string,
  worktreePath: string
): Promise<void> {
  try {
    await runGit(projectPath, ['worktree', 'remove', '--force', worktreePath], 15_000);
  } catch {
    // Fall through to directory cleanup.
  }
  try {
    if (fs.existsSync(worktreePath)) {
      fs.rmSync(worktreePath, { recursive: true, force: true });
    }
  } catch {
    // Best-effort cleanup.
  }
  try {
    await runGit(projectPath, ['worktree', 'prune']);
  } catch {
    // Ignore prune failure.
  }
}

export async function mergeBranchIntoBase(options: {
  readonly projectPath: string;
  readonly baseBranch: string;
  readonly branch: string;
  readonly message: string;
}): Promise<{
  readonly ok: boolean;
  readonly mergeCommit: string | null;
  readonly error?: string;
}> {
  const currentBranch = await resolveGitCommit(options.projectPath, [
    'rev-parse',
    '--abbrev-ref',
    'HEAD'
  ]);
  if (currentBranch !== null && currentBranch !== options.baseBranch) {
    const checkout = await runGit(options.projectPath, ['checkout', options.baseBranch]);
    if (checkout.code !== 0) {
      return {
        ok: false,
        mergeCommit: null,
        error: `git checkout ${options.baseBranch} failed: ${checkout.stderr.trim() || checkout.stdout.trim()}`
      };
    }
  }
  const merge = await runGit(
    options.projectPath,
    [
      '-c',
      'user.name=Sidera',
      '-c',
      'user.email=sidera@local',
      'merge',
      '--no-ff',
      options.branch,
      '-m',
      options.message
    ],
    20_000
  );
  if (merge.code !== 0) {
    return {
      ok: false,
      mergeCommit: null,
      error: `git merge failed: ${merge.stderr.trim() || merge.stdout.trim()}`
    };
  }
  return {
    ok: true,
    mergeCommit: await resolveGitCommit(options.projectPath, ['rev-parse', 'HEAD'])
  };
}

function mapGitNameStatus(code: string): string {
  if (code.startsWith('R')) return 'renamed';
  if (code.startsWith('C')) return 'copied';
  if (code.startsWith('A')) return 'added';
  if (code.startsWith('D')) return 'deleted';
  if (code.startsWith('M')) return 'modified';
  return 'modified';
}

function parseNumstat(text: string): Map<string, { additions: number; deletions: number }> {
  const map = new Map<string, { additions: number; deletions: number }>();
  for (const rawLine of text.split(/\r?\n/)) {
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
      map.set(filePath, {
        additions: Number.isFinite(additions) ? additions : 0,
        deletions: Number.isFinite(deletions) ? deletions : 0
      });
    }
  }
  return map;
}

function parseNameStatus(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    if (rawLine.trim().length === 0) continue;
    const parts = rawLine.split('\t');
    if (parts.length < 2) continue;
    const code = parts[0] ?? '';
    const filePath = parts[parts.length - 1]!.trim();
    if (filePath.length > 0) map.set(filePath, mapGitNameStatus(code));
  }
  return map;
}

function appendUntrackedPatch(
  combined: string,
  cwd: string,
  untracked: readonly string[],
  maxBytes: number
): { readonly text: string; readonly truncated: boolean } {
  let output = combined;
  let truncated = false;
  for (const relativePath of untracked) {
    const fullPath = path.join(cwd, relativePath);
    let buffer: Buffer;
    try {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) continue;
      if (stat.size > maxBytes) {
        buffer = Buffer.alloc(0);
        truncated = true;
      } else {
        buffer = fs.readFileSync(fullPath);
      }
    } catch {
      continue;
    }
    if (buffer.includes(0)) {
      output += `diff --git a/${relativePath} b/${relativePath}\nBinary file not shown\n`;
      continue;
    }
    const text = buffer.toString('utf8');
    const lines = text.split(/\r?\n/);
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    const header = `diff --git a/${relativePath} b/${relativePath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relativePath}\n@@ -0,0 +1,${lines.length} @@\n`;
    output += `${header}${lines.map((line) => `+${line}`).join('\n')}${lines.length > 0 ? '\n' : ''}`;
  }
  const capped = truncateUtf8Bytes(output, maxBytes);
  return { text: capped.text, truncated: truncated || capped.truncated };
}

export interface DiffFileStat {
  readonly path: string;
  readonly status: string;
  readonly additions: number;
  readonly deletions: number;
}

export interface SubtopicDiffResult {
  readonly diffStat: {
    readonly leaseId: string | null;
    readonly cwd: string | null;
    readonly changedFiles: readonly DiffFileStat[];
    readonly totalAdditions: number;
    readonly totalDeletions: number;
    readonly clean: boolean;
  };
  readonly patch: string;
  readonly diff: string;
  readonly patchTruncated: boolean;
  readonly baseCommit: string | null;
  readonly headCommit: string | null;
  readonly mergeBase: string | null;
  readonly cwd: string | null;
  readonly branch: string;
}

export async function computeSubtopicDiff(options: {
  readonly projectPath: string;
  readonly baseBranch: string;
  readonly baseCommit: string | null;
  readonly branch: string;
  readonly worktreePath: string;
  readonly subtopicId: string;
  readonly maxBytes: number;
}): Promise<SubtopicDiffResult> {
  const worktreeExists = fs.existsSync(path.join(options.worktreePath, '.git'));
  if (worktreeExists) {
    const headCommit = await resolveGitCommit(options.worktreePath, ['rev-parse', 'HEAD']);
    let mergeBase = await resolveGitCommit(options.worktreePath, [
      'merge-base',
      'HEAD',
      options.baseBranch
    ]);
    if (mergeBase === null) {
      mergeBase =
        options.baseCommit ??
        (await resolveGitCommit(options.projectPath, [
          'merge-base',
          options.branch,
          options.baseBranch
        ]));
    }
    const diffBase = mergeBase ?? 'HEAD';
    const diffResult = await runGit(options.worktreePath, [
      'diff',
      '--no-ext-diff',
      diffBase
    ]);
    const basePatch = diffResult.code === 0 ? diffResult.stdout : '';
    const untrackedResult = await runGit(options.worktreePath, [
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z'
    ]);
    const untracked =
      untrackedResult.code === 0
        ? untrackedResult.stdout.split('\0').filter((entry) => entry.length > 0)
        : [];
    const patched = appendUntrackedPatch(basePatch, options.worktreePath, untracked, options.maxBytes);
    const numstat = await runGit(options.worktreePath, ['diff', '--numstat', diffBase]);
    const nameStatus = await runGit(options.worktreePath, ['diff', '--name-status', diffBase]);
    const statsByPath = numstat.code === 0 ? parseNumstat(numstat.stdout) : new Map();
    const statusByPath = nameStatus.code === 0 ? parseNameStatus(nameStatus.stdout) : new Map();
    const changedMap = new Map<string, DiffFileStat>();
    for (const filePath of new Set([...statusByPath.keys(), ...statsByPath.keys()])) {
      const stats = statsByPath.get(filePath);
      changedMap.set(filePath, {
        path: filePath,
        status: statusByPath.get(filePath) ?? 'modified',
        additions: stats?.additions ?? 0,
        deletions: stats?.deletions ?? 0
      });
    }
    for (const relativePath of untracked) {
      const fullPath = path.join(options.worktreePath, relativePath);
      let additions = 0;
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isFile() && stat.size <= options.maxBytes) {
          const text = fs.readFileSync(fullPath, 'utf8');
          additions = text.length === 0 ? 0 : text.split(/\r?\n/).length;
          if (text.endsWith('\n')) additions -= 1;
        }
      } catch {
        // Ignore unreadable untracked files.
      }
      changedMap.set(relativePath, {
        path: relativePath,
        status: 'untracked',
        additions: Math.max(0, additions),
        deletions: 0
      });
    }
    const changedFiles = [...changedMap.values()].sort((a, b) => a.path.localeCompare(b.path));
    return {
      diffStat: {
        leaseId: options.subtopicId,
        cwd: options.worktreePath,
        changedFiles,
        totalAdditions: changedFiles.reduce((sum, file) => sum + file.additions, 0),
        totalDeletions: changedFiles.reduce((sum, file) => sum + file.deletions, 0),
        clean: changedFiles.length === 0
      },
      patch: patched.text,
      diff: patched.text,
      patchTruncated: patched.truncated,
      baseCommit: mergeBase ?? options.baseCommit,
      headCommit,
      mergeBase,
      cwd: options.worktreePath,
      branch: options.branch
    };
  }

  const headCommit = await resolveGitCommit(options.projectPath, [
    'rev-parse',
    '--verify',
    options.branch
  ]);
  const baseCommit =
    options.baseCommit ??
    (await resolveGitCommit(options.projectPath, [
      'merge-base',
      options.branch,
      options.baseBranch
    ]));
  if (baseCommit === null || headCommit === null) {
    return {
      diffStat: {
        leaseId: options.subtopicId,
        cwd: null,
        changedFiles: [],
        totalAdditions: 0,
        totalDeletions: 0,
        clean: true
      },
      patch: '',
      diff: '',
      patchTruncated: false,
      baseCommit,
      headCommit,
      mergeBase: baseCommit,
      cwd: null,
      branch: options.branch
    };
  }
  const range = `${baseCommit}...${options.branch}`;
  const diffResult = await runGit(options.projectPath, ['diff', '--no-ext-diff', range]);
  const capped = truncateUtf8Bytes(diffResult.code === 0 ? diffResult.stdout : '', options.maxBytes);
  const numstat = await runGit(options.projectPath, ['diff', '--numstat', range]);
  const nameStatus = await runGit(options.projectPath, ['diff', '--name-status', range]);
  const statsByPath = numstat.code === 0 ? parseNumstat(numstat.stdout) : new Map();
  const statusByPath = nameStatus.code === 0 ? parseNameStatus(nameStatus.stdout) : new Map();
  const changedFiles: DiffFileStat[] = [
    ...new Set([...statusByPath.keys(), ...statsByPath.keys()])
  ]
    .map((filePath) => {
      const stats = statsByPath.get(filePath);
      return {
        path: filePath,
        status: statusByPath.get(filePath) ?? 'modified',
        additions: stats?.additions ?? 0,
        deletions: stats?.deletions ?? 0
      };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
  return {
    diffStat: {
      leaseId: options.subtopicId,
      cwd: null,
      changedFiles,
      totalAdditions: changedFiles.reduce((sum, file) => sum + file.additions, 0),
      totalDeletions: changedFiles.reduce((sum, file) => sum + file.deletions, 0),
      clean: changedFiles.length === 0
    },
    patch: capped.text,
    diff: capped.text,
    patchTruncated: capped.truncated,
    baseCommit,
    headCommit,
    mergeBase: baseCommit,
    cwd: null,
    branch: options.branch
  };
}

export async function computeSubtopicDiffStats(options: {
  readonly projectPath: string;
  readonly baseBranch: string;
  readonly baseCommit: string | null;
  readonly branch: string;
  readonly worktreePath: string;
}): Promise<{ readonly commit: string | null; readonly diff: { files: number; additions: number; deletions: number } }> {
  const worktreeExists = fs.existsSync(path.join(options.worktreePath, '.git'));
  if (worktreeExists) {
    const commit = await resolveGitCommit(options.worktreePath, ['rev-parse', 'HEAD']);
    let mergeBase = await resolveGitCommit(options.worktreePath, [
      'merge-base',
      'HEAD',
      options.baseBranch
    ]);
    if (mergeBase === null) mergeBase = options.baseCommit;
    const diffBase = mergeBase ?? 'HEAD';
    const numstat = await runGit(options.worktreePath, ['diff', '--numstat', diffBase]);
    const tracked = numstat.code === 0 ? parseNumstat(numstat.stdout) : new Map();
    let files = tracked.size;
    let additions = [...tracked.values()].reduce((sum, entry) => sum + entry.additions, 0);
    let deletions = [...tracked.values()].reduce((sum, entry) => sum + entry.deletions, 0);
    const untrackedResult = await runGit(options.worktreePath, [
      'ls-files',
      '--others',
      '--exclude-standard'
    ]);
    if (untrackedResult.code === 0) {
      const untracked = untrackedResult.stdout.split(/\r?\n/).filter((line) => line.length > 0);
      for (const relativePath of untracked) {
        files += 1;
        try {
          const stat = fs.statSync(path.join(options.worktreePath, relativePath));
          if (stat.isFile() && stat.size <= 256 * 1024) {
            const text = fs.readFileSync(path.join(options.worktreePath, relativePath), 'utf8');
            additions += text.length === 0 ? 0 : text.split(/\r?\n/).filter((line, i, arr) => i < arr.length - (text.endsWith('\n') ? 1 : 0)).length;
          }
        } catch {
          // Ignore unreadable file.
        }
      }
    }
    return { commit, diff: { files, additions, deletions } };
  }
  const commit = await resolveGitCommit(options.projectPath, [
    'rev-parse',
    '--verify',
    options.branch
  ]);
  const baseCommit =
    options.baseCommit ??
    (await resolveGitCommit(options.projectPath, [
      'merge-base',
      options.branch,
      options.baseBranch
    ]));
  if (baseCommit === null || commit === null) {
    return { commit, diff: { files: 0, additions: 0, deletions: 0 } };
  }
  const range = `${baseCommit}...${options.branch}`;
  const numstat = await runGit(options.projectPath, ['diff', '--numstat', range]);
  const tracked = numstat.code === 0 ? parseNumstat(numstat.stdout) : new Map();
  return {
    commit,
    diff: {
      files: tracked.size,
      additions: [...tracked.values()].reduce((sum, entry) => sum + entry.additions, 0),
      deletions: [...tracked.values()].reduce((sum, entry) => sum + entry.deletions, 0)
    }
  };
}

export type { WorkspaceChangedFile };

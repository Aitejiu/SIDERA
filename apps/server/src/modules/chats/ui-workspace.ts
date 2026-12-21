import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { badRequest, forbidden, notFound } from '../../shared/http-errors.js';

export interface TurnChangeFile {
  readonly file: string;
  readonly path: string;
  readonly status: string;
  readonly additions: number;
  readonly deletions: number;
  readonly patch: string;
}

export interface TurnChangesSummary {
  readonly fileCount: number;
  readonly additions: number;
  readonly deletions: number;
  readonly files: readonly TurnChangeFile[];
}

export interface GitWorkspaceSummary {
  readonly repoRoot: string;
  readonly branch: string | null;
  readonly headShortSha: string | null;
  readonly isWorktree: boolean;
  readonly statusAvailable: boolean;
  readonly dirtySummary: {
    readonly total: number;
    readonly staged: number;
    readonly unstaged: number;
    readonly untracked: number;
  };
  readonly changedFiles: readonly TurnChangeFile[];
}

const HEAVY_ENTRY_NAMES = new Set([
  '.git',
  'node_modules',
  'dist',
  '.next',
  'coverage',
  '.turbo',
  'build',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  '.sidera-uploads'
]);

const SAFE_GIT_ARGS = [
  '-c',
  'protocol.allow=never',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'gc.auto=0'
] as const;

function cleanGitEnv(): NodeJS.ProcessEnv {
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

export function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs = 5000
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      'git',
      [...SAFE_GIT_ARGS, '-C', cwd, ...args],
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        env: cleanGitEnv()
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

function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(`${parent}${path.sep}`);
}

export function resolveWorkspaceRelativePath(
  realRoot: string,
  rawPath: unknown,
  options: { readonly allowEmpty?: boolean; readonly allowRoot?: boolean } = {}
): { readonly absolute: string; readonly relative: string } {
  if (typeof rawPath !== 'string') throw badRequest('path must be a string');
  if (rawPath.includes('\0')) throw badRequest('path must not contain NUL bytes');
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 && !options.allowEmpty) {
    throw badRequest('path must be a non-empty string');
  }
  if (path.isAbsolute(trimmed)) {
    throw forbidden('path must be relative to the workspace', 'path_outside_root');
  }
  const candidate = path.resolve(realRoot, trimmed);
  if (!isInside(candidate, realRoot)) {
    throw forbidden('path escapes the workspace', 'path_outside_root');
  }
  if (candidate === realRoot && !options.allowRoot) {
    throw forbidden('path must point inside the workspace', 'path_outside_root');
  }
  let real: string;
  try {
    real = fs.realpathSync(candidate);
  } catch {
    throw notFound('Path does not exist in the workspace', 'path_not_found');
  }
  if (!isInside(real, realRoot)) {
    throw forbidden('Symlink target escapes the workspace', 'path_outside_root');
  }
  return {
    absolute: real,
    relative: path.relative(realRoot, real).split(path.sep).join('/')
  };
}

export function listWorkspaceTreeEntries(
  realRoot: string,
  relativeDir: string
): Array<{
  readonly name: string;
  readonly path: string;
  readonly kind: 'directory' | 'file';
  readonly expandable: boolean;
  readonly sizeBytes: number;
  readonly ignoredOrHeavy: boolean;
  readonly referenceable: boolean;
}> {
  const candidate = path.resolve(realRoot, relativeDir);
  if (!isInside(candidate, realRoot)) {
    throw forbidden('path escapes the workspace', 'path_outside_root');
  }
  let target: string;
  try {
    target = fs.realpathSync(candidate);
  } catch {
    throw notFound('Path does not exist in the workspace', 'path_not_found');
  }
  if (!isInside(target, realRoot)) {
    throw forbidden('Symlink target escapes the workspace', 'path_outside_root');
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(target);
  } catch {
    throw notFound('Path does not exist in the workspace', 'path_not_found');
  }
  if (!stat.isDirectory()) {
    throw badRequest('path must point to a directory', 'not_a_directory');
  }
  const entries: Array<{
    readonly name: string;
    readonly path: string;
    readonly kind: 'directory' | 'file';
    readonly expandable: boolean;
    readonly sizeBytes: number;
    readonly ignoredOrHeavy: boolean;
    readonly referenceable: boolean;
  }> = [];
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    const fullPath = path.join(target, entry.name);
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(fullPath);
    } catch {
      continue;
    }
    if (lstat.isSymbolicLink()) continue;
    const isDir = lstat.isDirectory();
    const ignoredOrHeavy = HEAVY_ENTRY_NAMES.has(entry.name) || entry.name.startsWith('.');
    entries.push({
      name: entry.name,
      path: path.relative(realRoot, fullPath).split(path.sep).join('/'),
      kind: isDir ? 'directory' : 'file',
      expandable: isDir,
      sizeBytes: lstat.isFile() ? lstat.size : 0,
      ignoredOrHeavy,
      referenceable: !isDir && !ignoredOrHeavy
    });
  }
  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return entries;
}

function parseNumstat(text: string): Map<string, { additions: number; deletions: number }> {
  const result = new Map<string, { additions: number; deletions: number }>();
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const additions = parts[0] === '-' ? 0 : Number(parts[0]) || 0;
    const deletions = parts[1] === '-' ? 0 : Number(parts[1]) || 0;
    const filePath = parts.slice(2).join('\t').trim();
    if (filePath.length > 0) result.set(filePath, { additions, deletions });
  }
  return result;
}

function parsePorcelainStatus(status: string): {
  readonly staged: boolean;
  readonly unstaged: boolean;
  readonly untracked: boolean;
} {
  if (status === '??') return { staged: false, unstaged: false, untracked: true };
  const x = status[0] ?? ' ';
  const y = status[1] ?? ' ';
  return {
    staged: x !== ' ' && x !== '?',
    unstaged: y !== ' ' && y !== '?',
    untracked: false
  };
}

export async function getGitWorkspaceSummary(
  directory: string
): Promise<GitWorkspaceSummary | null> {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(directory);
  } catch {
    return null;
  }
  if (!stat.isDirectory()) return null;
  const top = await runGit(directory, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0 || top.stdout.trim().length === 0) return null;
  const repoRoot = fs.existsSync(top.stdout.trim())
    ? fs.realpathSync(top.stdout.trim())
    : path.resolve(top.stdout.trim());
  const [branchRes, shaRes, statusRes, diffNumstat, stagedNumstat] = await Promise.all([
    runGit(directory, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(directory, ['rev-parse', '--short', 'HEAD']),
    runGit(directory, ['status', '--porcelain=v1', '-uall']),
    runGit(directory, ['diff', '--numstat']),
    runGit(directory, ['diff', '--cached', '--numstat'])
  ]);
  const branch = branchRes.code === 0 ? branchRes.stdout.trim() || null : null;
  const headShortSha = shaRes.code === 0 ? shaRes.stdout.trim() || null : null;
  const gitDirRes = await runGit(directory, ['rev-parse', '--git-dir']);
  const commonDirRes = await runGit(directory, ['rev-parse', '--git-common-dir']);
  const isWorktree =
    gitDirRes.code === 0 &&
    commonDirRes.code === 0 &&
    path.resolve(directory, gitDirRes.stdout.trim()) !==
      path.resolve(directory, commonDirRes.stdout.trim());
  const changedFiles: TurnChangeFile[] = [];
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  if (statusRes.code === 0) {
    for (const line of statusRes.stdout.split(/\r?\n/)) {
      if (line.length < 4) continue;
      const code = line.slice(0, 2);
      let rawPath = line.slice(3).trim();
      if (rawPath.startsWith('"') && rawPath.endsWith('"')) rawPath = rawPath.slice(1, -1);
      const arrow = rawPath.lastIndexOf(' -> ');
      const filePath = arrow >= 0 ? rawPath.slice(arrow + 4).trim() : rawPath;
      if (filePath.length === 0) continue;
      const flags = parsePorcelainStatus(code);
      if (flags.staged) staged += 1;
      if (flags.unstaged) unstaged += 1;
      if (flags.untracked) untracked += 1;
      changedFiles.push({
        file: filePath,
        path: filePath,
        status: code.trim() || code,
        additions: 0,
        deletions: 0,
        patch: ''
      });
    }
  }
  const numstats = new Map<string, { additions: number; deletions: number }>();
  if (diffNumstat.code === 0) {
    for (const [key, value] of parseNumstat(diffNumstat.stdout)) numstats.set(key, value);
  }
  if (stagedNumstat.code === 0) {
    for (const [key, value] of parseNumstat(stagedNumstat.stdout)) {
      const existing = numstats.get(key) ?? { additions: 0, deletions: 0 };
      numstats.set(key, {
        additions: existing.additions + value.additions,
        deletions: existing.deletions + value.deletions
      });
    }
  }
  for (const file of changedFiles) {
    const nums = numstats.get(file.file);
    let additions = nums?.additions ?? 0;
    let deletions = nums?.deletions ?? 0;
    let patch = '';
    if (file.status === '??') {
      try {
        const fullPath = path.join(repoRoot, file.file);
        const fileStat = fs.statSync(fullPath);
        if (fileStat.isFile()) {
          const buffer = fs.readFileSync(fullPath);
          const text = buffer.includes(0) ? 'Binary file' : buffer.toString('utf8');
          const lines = text.split(/\r?\n/);
          if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
          additions = lines.length;
          deletions = 0;
          patch = `diff --git a/${file.file} b/${file.file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file.file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join('\n')}\n`;
        }
      } catch {
        // Best-effort patch synthesis for untracked files.
      }
    } else {
      const diff = await runGit(directory, ['diff', '--no-ext-diff', 'HEAD', '--', file.file]);
      if (diff.code === 0) patch = diff.stdout;
    }
    const index = changedFiles.indexOf(file);
    if (index >= 0) {
      changedFiles[index] = { ...file, additions, deletions, patch };
    }
  }
  const additions = changedFiles.reduce((sum, file) => sum + file.additions, 0);
  const deletions = changedFiles.reduce((sum, file) => sum + file.deletions, 0);
  return {
    repoRoot,
    branch,
    headShortSha,
    isWorktree,
    statusAvailable: true,
    dirtySummary: {
      total: changedFiles.length,
      staged,
      unstaged,
      untracked
    },
    changedFiles: changedFiles.map((file) => ({ ...file }))
  };
}

export async function captureGitBaseline(directory: string): Promise<GitWorkspaceSummary | null> {
  try {
    return await getGitWorkspaceSummary(directory);
  } catch {
    return null;
  }
}

export function diffTurnChanges(
  before: GitWorkspaceSummary | null,
  after: GitWorkspaceSummary | null
): TurnChangesSummary | null {
  if (!after) return null;
  const beforeMap = new Map((before?.changedFiles ?? []).map((file) => [file.path, file]));
  const files = after.changedFiles.filter((file) => {
    const previous = beforeMap.get(file.path);
    if (!previous) return true;
    return (
      previous.status !== file.status ||
      previous.patch !== file.patch ||
      previous.additions !== file.additions ||
      previous.deletions !== file.deletions
    );
  });
  if (files.length === 0) return null;
  return {
    fileCount: files.length,
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
    files
  };
}

export function imageMimeTypeForPath(filePath: string): string | null {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.svg') return 'image/svg+xml';
  if (ext === '.ico') return 'image/x-icon';
  if (ext === '.bmp') return 'image/bmp';
  return null;
}

export function mimeTypeForPath(filePath: string): string {
  const image = imageMimeTypeForPath(filePath);
  if (image) return image;
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.md' || ext === '.markdown') return 'text/markdown; charset=utf-8';
  if (ext === '.txt' || ext === '.log') return 'text/plain; charset=utf-8';
  if (ext === '.json') return 'application/json; charset=utf-8';
  if (ext === '.ts' || ext === '.tsx' || ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') {
    return 'text/javascript; charset=utf-8';
  }
  if (ext === '.css') return 'text/css; charset=utf-8';
  if (ext === '.html' || ext === '.htm') return 'text/html; charset=utf-8';
  if (ext === '.svg') return 'image/svg+xml';
  if (ext === '.pdf') return 'application/pdf';
  return 'application/octet-stream';
}

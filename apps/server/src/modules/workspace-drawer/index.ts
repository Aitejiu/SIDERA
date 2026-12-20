import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AllowedWorkspaceRootsPort } from '../../shared/allowed-roots.js';
import {
  HttpError,
  badRequest,
  forbidden,
  notFound,
  optionalRecord
} from '../../shared/http-errors.js';
import { trimIncompleteUtf8Tail, truncateUtf8Bytes } from '../../shared/utf8.js';

export interface WorkspaceDrawerModuleOptions {
  readonly allowedRoots: AllowedWorkspaceRootsPort;
}

export interface WorkspaceDrawerModule {
  readonly name: 'workspace-drawer';
  register(app: FastifyInstance): void;
  dispose(): void;
}

const MAX_PREVIEW_BYTES = 256 * 1024;
const HEAVY_ENTRY_NAMES = new Set([
  '.git',
  'node_modules',
  'dist',
  '.next',
  'coverage',
  '.turbo'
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

function buildCleanGitEnv(): NodeJS.ProcessEnv {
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

function runGit(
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
        maxBuffer: 4 * 1024 * 1024,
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

function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(`${parent}${path.sep}`);
}

function capText(text: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  return truncateUtf8Bytes(text, maxBytes);
}

function readPrefix(
  filePath: string,
  maxBytes: number
): { readonly buffer: Buffer; readonly truncated: boolean } {
  const stat = fs.statSync(filePath);
  const truncated = stat.size > maxBytes;
  const length = Math.min(stat.size, maxBytes);
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(filePath, 'r');
  try {
    let offset = 0;
    while (offset < length) {
      const read = fs.readSync(fd, buffer, offset, length - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    const raw = offset === length ? buffer : buffer.subarray(0, offset);
    return {
      buffer: truncated ? trimIncompleteUtf8Tail(raw) : raw,
      truncated
    };
  } finally {
    fs.closeSync(fd);
  }
}

function parseBranchHeader(header: string): string | null {
  const trimmed = header.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.startsWith('HEAD (no branch)')) return 'HEAD';
  if (trimmed.startsWith('No commits yet on ')) {
    return trimmed.slice('No commits yet on '.length).trim() || null;
  }
  if (trimmed.startsWith('Initial commit on ')) {
    return trimmed.slice('Initial commit on '.length).trim() || null;
  }
  const beforeTracking = trimmed.split('...')[0]?.split(' [')[0]?.trim() ?? '';
  return beforeTracking.length > 0 ? beforeTracking : null;
}

export function createWorkspaceDrawerModule(
  options: WorkspaceDrawerModuleOptions
): WorkspaceDrawerModule {
  const { allowedRoots } = options;

  const resolveRoot = (rawRoot: unknown): { readonly rootAbs: string; readonly realRoot: string } => {
    if (typeof rawRoot !== 'string' || rawRoot.trim().length === 0) {
      throw badRequest('root query parameter is required');
    }
    if (rawRoot.includes('\0')) throw badRequest('root must not contain NUL bytes');
    const rootAbs = path.resolve(rawRoot.trim());
    if (!allowedRoots.isAllowedRoot(rootAbs)) {
      throw forbidden('Workspace root is not allowed', 'root_not_allowed');
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(rootAbs);
    } catch {
      throw notFound('Workspace root does not exist', 'root_not_found');
    }
    if (!stat.isDirectory()) {
      throw badRequest('Workspace root must be a directory');
    }
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(rootAbs);
    } catch {
      throw notFound('Workspace root cannot be resolved', 'root_not_found');
    }
    const realRootAllowed = allowedRoots.listRoots().some((registered) => {
      let realRegistered: string;
      try {
        realRegistered = fs.realpathSync(registered);
      } catch {
        realRegistered = path.resolve(registered);
      }
      return isInside(realRoot, realRegistered);
    });
    if (!realRootAllowed) {
      throw forbidden('Workspace root resolves outside allowed roots', 'root_not_allowed');
    }
    return { rootAbs, realRoot };
  };

  const resolveExistingInside = (realRoot: string, relPath: string): string => {
    if (relPath.includes('\0')) throw badRequest('path must not contain NUL bytes');
    if (path.isAbsolute(relPath)) {
      throw forbidden('Path must be relative to the workspace root', 'path_outside_root');
    }
    const candidate = path.resolve(realRoot, relPath);
    if (!isInside(candidate, realRoot)) {
      throw forbidden('Path escapes the workspace root', 'path_outside_root');
    }
    try {
      const realTarget = fs.realpathSync(candidate);
      if (!isInside(realTarget, realRoot)) {
        throw forbidden('Symlink target escapes the workspace root', 'path_outside_root');
      }
      return realTarget;
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      let ancestor = path.dirname(candidate);
      while (isInside(ancestor, realRoot)) {
        try {
          const realAncestor = fs.realpathSync(ancestor);
          if (!isInside(realAncestor, realRoot)) {
            throw forbidden('Symlink target escapes the workspace root', 'path_outside_root');
          }
          break;
        } catch (ancestorErr) {
          if (ancestorErr instanceof HttpError) throw ancestorErr;
          if (ancestor === realRoot) break;
          ancestor = path.dirname(ancestor);
        }
      }
      throw notFound('Path does not exist in the workspace', 'path_not_found');
    }
  };

  const relPosix = (realRoot: string, target: string): string =>
    path.relative(realRoot, target).split(path.sep).join('/');

  return {
    name: 'workspace-drawer',

    register(app: FastifyInstance): void {
      app.get('/api/workspace/tree', async (request) => {
        const query = optionalRecord(request.query, 'Query parameters');
        const { realRoot } = resolveRoot(query.root);
        const relQuery = typeof query.path === 'string' ? query.path : '';
        const target = resolveExistingInside(realRoot, relQuery);
        const stat = fs.statSync(target);
        if (!stat.isDirectory()) {
          throw badRequest('path must point to a directory');
        }
        const rawEntries = fs.readdirSync(target, { withFileTypes: true });
        const entries: Array<{
          name: string;
          path: string;
          kind: 'file' | 'dir';
          size: number;
          ignoredOrHeavy: boolean;
        }> = [];
        for (const entry of rawEntries) {
          const fullPath = path.join(target, entry.name);
          let lstat: fs.Stats;
          try {
            lstat = fs.lstatSync(fullPath);
          } catch {
            continue;
          }
          let effective = lstat;
          if (lstat.isSymbolicLink()) {
            try {
              effective = fs.statSync(fullPath);
            } catch {
              effective = lstat;
            }
          }
          const isDir = effective.isDirectory();
          entries.push({
            name: entry.name,
            path: relPosix(realRoot, fullPath),
            kind: isDir ? 'dir' : 'file',
            size: effective.isFile() ? effective.size : 0,
            ignoredOrHeavy: HEAVY_ENTRY_NAMES.has(entry.name)
          });
        }
        entries.sort((a, b) => {
          if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        return {
          root: realRoot,
          path: relPosix(realRoot, target),
          entries
        };
      });

      app.get('/api/workspace/file', async (request) => {
        const query = optionalRecord(request.query, 'Query parameters');
        const { realRoot } = resolveRoot(query.root);
        if (typeof query.path !== 'string' || query.path.trim().length === 0) {
          throw badRequest('path query parameter is required');
        }
        const target = resolveExistingInside(realRoot, query.path);
        const stat = fs.statSync(target);
        if (!stat.isFile()) throw badRequest('path must point to a file');
        const { buffer, truncated } = readPrefix(target, MAX_PREVIEW_BYTES);
        const binary = buffer.includes(0);
        return {
          root: realRoot,
          path: relPosix(realRoot, target),
          size: stat.size,
          truncated,
          binary,
          content: binary ? '' : buffer.toString('utf8')
        };
      });

      app.get('/api/workspace/git-status', async (request) => {
        const query = optionalRecord(request.query, 'Query parameters');
        const { realRoot } = resolveRoot(query.root);
        const result = await runGit(realRoot, ['status', '--porcelain=v1', '-b', '-uall']);
        if (result.code !== 0) {
          const combined = `${result.stderr}\n${result.stdout}`.toLowerCase();
          if (combined.includes('not a git repository') || result.code === 128) {
            return { isGitRepo: false, branch: null, files: [] };
          }
          throw new Error(`git status failed: ${result.stderr.trim() || result.stdout.trim()}`);
        }
        let branch: string | null = null;
        const files: Array<{ path: string; status: string }> = [];
        for (const line of result.stdout.split(/\r?\n/)) {
          if (line.length === 0) continue;
          if (line.startsWith('## ')) {
            branch = parseBranchHeader(line.slice(3));
            continue;
          }
          if (line.length < 4) continue;
          const statusRaw = line.slice(0, 2);
          const rest = line.slice(3).trim();
          if (rest.length === 0) continue;
          const arrowIndex = rest.lastIndexOf(' -> ');
          const rawPath = arrowIndex >= 0 ? rest.slice(arrowIndex + 4).trim() : rest;
          const cleanPath =
            rawPath.startsWith('"') && rawPath.endsWith('"') ? rawPath.slice(1, -1) : rawPath;
          const status = statusRaw === '??' ? '?' : statusRaw.trim() || statusRaw;
          files.push({ path: cleanPath, status });
        }
        return { isGitRepo: true, branch, files };
      });

      app.get('/api/workspace/git-diff', async (request) => {
        const query = optionalRecord(request.query, 'Query parameters');
        const { realRoot } = resolveRoot(query.root);
        let pathRel: string | null = null;
        let target: string | null = null;
        if (query.path !== undefined) {
          if (typeof query.path !== 'string' || query.path.trim().length === 0) {
            throw badRequest('path must be a non-empty string');
          }
          target = resolveExistingInside(realRoot, query.path);
          const stat = fs.statSync(target);
          if (!stat.isFile()) throw badRequest('path must point to a file');
          pathRel = relPosix(realRoot, target);
        }
        const args =
          pathRel !== null
            ? ['diff', '--no-ext-diff', 'HEAD', '--', pathRel]
            : ['diff', '--no-ext-diff', 'HEAD'];
        const diffResult = await runGit(realRoot, args);
        if (diffResult.code !== 0) {
          const combined = `${diffResult.stderr}\n${diffResult.stdout}`.toLowerCase();
          if (combined.includes('not a git repository') || diffResult.code === 128) {
            return { isGitRepo: false, path: pathRel, diff: '', truncated: false };
          }
          if (combined.includes('unknown revision') || combined.includes('bad revision')) {
            return { isGitRepo: true, path: pathRel, diff: '', truncated: false };
          }
          throw new Error(`git diff failed: ${diffResult.stderr.trim() || diffResult.stdout.trim()}`);
        }
        let diff = diffResult.stdout;
        let truncated = false;
        let untracked = false;
        if (pathRel !== null && target !== null && diff.trim().length === 0) {
          const lsResult = await runGit(realRoot, ['ls-files', '--error-unmatch', '--', pathRel]);
          if (lsResult.code !== 0) {
            const statusResult = await runGit(realRoot, ['status', '--porcelain', '--', pathRel]);
            if (statusResult.code === 0 && statusResult.stdout.startsWith('??')) {
              untracked = true;
              const prefix = readPrefix(target, MAX_PREVIEW_BYTES);
              truncated = prefix.truncated;
              if (prefix.buffer.includes(0)) {
                diff = `diff --git a/${pathRel} b/${pathRel}\nBinary file not shown\n`;
              } else {
                const text = prefix.buffer.toString('utf8');
                const lines = text.split(/\r?\n/);
                if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
                diff = `diff --git a/${pathRel} b/${pathRel}\nnew file mode 100644\n--- /dev/null\n+++ b/${pathRel}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join('\n')}\n`;
              }
            }
          }
        }
        if (!untracked) {
          const capped = capText(diff, MAX_PREVIEW_BYTES);
          diff = capped.text;
          truncated = capped.truncated;
        }
        return {
          isGitRepo: true,
          path: pathRel,
          diff,
          truncated,
          ...(untracked ? { untracked: true } : {})
        };
      });
    },

    dispose(): void {
      // No long-lived resources to dispose.
    }
  };
}

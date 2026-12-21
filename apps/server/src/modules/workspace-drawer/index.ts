import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AllowedWorkspaceRootsPort } from '../../shared/allowed-roots.js';
import {
  HttpError,
  badRequest,
  conflict,
  forbidden,
  notFound,
  optionalRecord
} from '../../shared/http-errors.js';
import type {
  LocalAppDescriptor,
  LocalAppLauncherPort,
  LocalAppsProviderPort,
  SystemPathPickerPort
} from '../../shared/system-ports.js';
import { trimIncompleteUtf8Tail, truncateUtf8Bytes } from '../../shared/utf8.js';
import { isUiClientRequest, wrapUiData } from '../../shared/ui-events.js';
import {
  createLocalAppLauncher,
  createLocalAppsProvider,
  createSystemPathPicker
} from './system-adapter.js';

export interface WorkspaceDrawerModuleOptions {
  readonly allowedRoots: AllowedWorkspaceRootsPort;
  readonly systemPathPicker?: SystemPathPickerPort;
  readonly localAppLauncher?: LocalAppLauncherPort;
  readonly localAppsProvider?: LocalAppsProviderPort;
}

export interface WorkspaceDrawerModule {
  readonly name: 'workspace-drawer';
  register(app: FastifyInstance): void;
  dispose(): void;
}

const MAX_PREVIEW_BYTES = 256 * 1024;
const MAX_FILE_INDEX_ENTRIES = 5000;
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
const SKIPPED_DIRECTORY_NAMES = new Set([
  'node_modules',
  '__MACOSX',
  '$RECYCLE.BIN',
  'System Volume Information',
  'lost+found',
  '.Trash'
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

function expandHomeDirectory(rawPath: string, homeDirectory = os.homedir()): string {
  if (rawPath === '~') return homeDirectory;
  if (rawPath.startsWith('~/')) return path.join(homeDirectory, rawPath.slice(2));
  return rawPath;
}

function readGitMetadataSync(directory: string): {
  readonly isGitRepo: boolean;
  readonly gitBranch: string | null;
} {
  const dotGit = path.join(directory, '.git');
  let gitDir: string | null = null;
  try {
    const stat = fs.statSync(dotGit);
    if (stat.isDirectory()) {
      gitDir = dotGit;
    } else if (stat.isFile()) {
      const raw = fs.readFileSync(dotGit, 'utf8').trim();
      const match = /^gitdir:\s*(.+)$/m.exec(raw);
      if (match?.[1]) {
        gitDir = path.resolve(directory, match[1].trim());
      }
    }
  } catch {
    return { isGitRepo: false, gitBranch: null };
  }
  if (gitDir === null) return { isGitRepo: false, gitBranch: null };
  let branch: string | null = null;
  try {
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    if (refMatch?.[1]) branch = refMatch[1].trim();
    else if (/^[0-9a-f]{7,64}$/i.test(head)) branch = 'HEAD';
  } catch {
    branch = null;
  }
  return { isGitRepo: true, gitBranch: branch };
}

function collectFileIndex(
  realRoot: string
): { readonly files: readonly string[]; readonly truncated: boolean } {
  const files: string[] = [];
  let truncated = false;
  const walk = (currentDir: string): void => {
    if (files.length >= MAX_FILE_INDEX_ENTRIES) {
      truncated = true;
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= MAX_FILE_INDEX_ENTRIES) {
        truncated = true;
        return;
      }
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || HEAVY_ENTRY_NAMES.has(entry.name)) continue;
        walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      if (entry.name === '.DS_Store') continue;
      files.push(path.relative(realRoot, fullPath).split(path.sep).join('/'));
    }
  };
  walk(realRoot);
  files.sort((a, b) => a.localeCompare(b));
  return { files, truncated };
}

export function createWorkspaceDrawerModule(
  options: WorkspaceDrawerModuleOptions
): WorkspaceDrawerModule {
  const { allowedRoots } = options;
  const systemPathPicker = options.systemPathPicker ?? createSystemPathPicker();
  const localAppLauncher = options.localAppLauncher ?? createLocalAppLauncher();
  const localAppsProvider = options.localAppsProvider ?? createLocalAppsProvider();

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

      app.get('/api/workspace-directories', async (request) => {
        const respond = (payload: Record<string, unknown>) =>
          isUiClientRequest(request) ? wrapUiData(payload) : payload;
        const query = optionalRecord(request.query, 'Query parameters');
        if (query.path !== undefined && typeof query.path !== 'string') {
          throw badRequest('path must be a string');
        }
        const listChildDirectories = (targetPath: string) => {
          let entries: fs.Dirent[];
          try {
            entries = fs.readdirSync(targetPath, { withFileTypes: true });
          } catch {
            throw forbidden('Directory is not readable', 'directory_not_readable');
          }
          const directories: Array<{
            name: string;
            path: string;
            gitBranch: string | null;
            isGitRepo: boolean;
          }> = [];
          for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            if (entry.name.startsWith('.')) continue;
            if (SKIPPED_DIRECTORY_NAMES.has(entry.name)) continue;
            const fullPath = path.join(targetPath, entry.name);
            const git = readGitMetadataSync(fullPath);
            directories.push({
              name: entry.name,
              path: fullPath,
              gitBranch: git.gitBranch,
              isGitRepo: git.isGitRepo
            });
          }
          directories.sort((a, b) => a.name.localeCompare(b.name));
          return directories;
        };
        const isLocalLoopback = request.accessContext?.authMode === 'local_loopback';
        const requestedPath =
          typeof query.path === 'string' && query.path.trim().length > 0
            ? query.path.trim()
            : null;
        if (!isLocalLoopback) {
          const registeredRoots = allowedRoots.listRoots();
          const realRoots = registeredRoots.map((root) => {
            try {
              return fs.realpathSync(root);
            } catch {
              return path.resolve(root);
            }
          });
          if (requestedPath === null) {
            const seen = new Set<string>();
            const directories: Array<{
              name: string;
              path: string;
              gitBranch: string | null;
              isGitRepo: boolean;
            }> = [];
            for (const root of registeredRoots) {
              const resolved = path.resolve(root);
              if (seen.has(resolved)) continue;
              seen.add(resolved);
              const git = readGitMetadataSync(resolved);
              directories.push({
                name: path.basename(resolved) || resolved,
                path: resolved,
                gitBranch: git.gitBranch,
                isGitRepo: git.isGitRepo
              });
            }
            directories.sort((a, b) => a.name.localeCompare(b.name));
            return respond({
              homeDirectory: null,
              currentPath: null,
              parentPath: null,
              directories
            });
          }
          if (requestedPath.includes('\0')) {
            throw badRequest('path must not contain NUL bytes');
          }
          const candidate = path.resolve(expandHomeDirectory(requestedPath, os.homedir()));
          const lexicalAllowed = allowedRoots.isAllowedRoot(candidate);
          let realCandidate: string | null = null;
          try {
            realCandidate = fs.realpathSync(candidate);
          } catch {
            realCandidate = null;
          }
          const realAllowed =
            realCandidate !== null &&
            realRoots.some((rootReal) => isInside(realCandidate!, rootReal));
          if (!lexicalAllowed && !realAllowed) {
            throw forbidden('Directory is outside allowed workspace roots', 'root_not_allowed');
          }
          let stat: fs.Stats;
          try {
            stat = fs.statSync(candidate);
          } catch {
            throw notFound('Directory does not exist', 'directory_not_found');
          }
          if (!stat.isDirectory()) {
            throw badRequest('path must point to a directory', 'not_a_directory');
          }
          let realCurrent: string;
          try {
            realCurrent = fs.realpathSync(candidate);
          } catch {
            throw notFound('Directory does not exist', 'directory_not_found');
          }
          if (!realRoots.some((rootReal) => isInside(realCurrent, rootReal))) {
            throw forbidden('Directory resolves outside allowed workspace roots', 'root_not_allowed');
          }
          const parentRaw = path.dirname(candidate);
          let parentPath: string | null = null;
          if (parentRaw !== candidate && allowedRoots.isAllowedRoot(parentRaw)) {
            try {
              const realParent = fs.realpathSync(parentRaw);
              if (realRoots.some((rootReal) => isInside(realParent, rootReal))) {
                parentPath = parentRaw;
              }
            } catch {
              parentPath = null;
            }
          }
          return respond({
            homeDirectory: null,
            currentPath: candidate,
            parentPath,
            directories: listChildDirectories(candidate)
          });
        }

        const homeDirectory = os.homedir();
        const rawPath = requestedPath ?? '~';
        if (rawPath.includes('\0')) throw badRequest('path must not contain NUL bytes');
        const currentPath = path.resolve(expandHomeDirectory(rawPath, homeDirectory));
        let stat: fs.Stats;
        try {
          stat = fs.statSync(currentPath);
        } catch {
          throw notFound('Directory does not exist', 'directory_not_found');
        }
        if (!stat.isDirectory()) {
          throw badRequest('path must point to a directory', 'not_a_directory');
        }
        const directories = listChildDirectories(currentPath);
        const parentRaw = path.dirname(currentPath);
        return respond({
          homeDirectory,
          currentPath,
          parentPath: parentRaw === currentPath ? null : parentRaw,
          directories
        });
      });

      app.post('/api/system/pick-path', async (request) => {
        if (request.accessContext?.authMode !== 'local_loopback') {
          throw forbidden(
            'Picking a local path requires local loopback access',
            'local_owner_required'
          );
        }
        const body = optionalRecord(request.body);
        if (
          body.mode !== undefined &&
          body.mode !== 'directory' &&
          body.mode !== 'file' &&
          body.mode !== 'all'
        ) {
          throw badRequest('mode must be directory, file, or all');
        }
        if (body.title !== undefined && typeof body.title !== 'string') {
          throw badRequest('title must be a string');
        }
        if (body.prompt !== undefined && typeof body.prompt !== 'string') {
          throw badRequest('prompt must be a string');
        }
        if (body.initialPath !== undefined && typeof body.initialPath !== 'string') {
          throw badRequest('initialPath must be a string');
        }
        if (body.defaultPath !== undefined && typeof body.defaultPath !== 'string') {
          throw badRequest('defaultPath must be a string');
        }
        const title = typeof body.title === 'string' ? body.title : body.prompt;
        const initialPath =
          typeof body.initialPath === 'string' ? body.initialPath : body.defaultPath;
        const selected = await systemPathPicker.pickPath({
          ...(body.mode !== undefined ? { mode: body.mode } : {}),
          ...(typeof title === 'string' ? { title } : {}),
          ...(typeof initialPath === 'string' ? { initialPath } : {})
        });
        if (selected.cancelled || !selected.path) {
          const cancelled = { cancelled: true, path: null, registeredRoot: null };
          return isUiClientRequest(request) ? wrapUiData(cancelled) : cancelled;
        }
        if (selected.path.includes('\0')) {
          throw badRequest('picked path must not contain NUL bytes');
        }
        const resolvedPath = path.resolve(expandHomeDirectory(selected.path));
        let stat: fs.Stats;
        try {
          stat = fs.statSync(resolvedPath);
        } catch {
          throw notFound('Picked path does not exist', 'picked_path_not_found');
        }
        const registeredRoot = stat.isDirectory() ? resolvedPath : path.dirname(resolvedPath);
        allowedRoots.registerRoot(registeredRoot);
        const payload = {
          cancelled: false,
          path: resolvedPath,
          registeredRoot,
          isDirectory: stat.isDirectory()
        };
        return isUiClientRequest(request) ? wrapUiData(payload) : payload;
      });

      app.get('/api/local-apps', async (request) => {
        const rawApps = localAppsProvider.list();
        const apps = rawApps.map((app) => ({ ...app, available: app.installed }));
        const payload = {
          apps,
          availableApps: apps.filter((app) => app.installed),
          editors: apps.filter((app) => app.kind === 'editor'),
          terminals: apps.filter((app) => app.kind === 'terminal'),
          system: apps.filter((app) => app.kind === 'system'),
          installedIds: apps.filter((app) => app.installed).map((app) => app.id),
          platform: process.platform
        };
        return isUiClientRequest(request) ? wrapUiData(payload) : payload;
      });

      app.get('/api/workspace-tree', async (request) => {
        const query = optionalRecord(request.query, 'Query parameters');
        if (typeof query.directory !== 'string' || query.directory.trim().length === 0) {
          throw badRequest('directory query parameter is required');
        }
        if (query.directory.includes('\0')) {
          throw badRequest('directory must not contain NUL bytes');
        }
        const directoryAbs = path.resolve(expandHomeDirectory(query.directory.trim()));
        let dirStat: fs.Stats;
        try {
          dirStat = fs.statSync(directoryAbs);
        } catch {
          throw notFound('Directory does not exist', 'directory_not_found');
        }
        if (!dirStat.isDirectory()) {
          throw badRequest('directory must point to a directory', 'not_a_directory');
        }
        const realRoot = fs.realpathSync(directoryAbs);
        let allowed = allowedRoots.isPathAllowed
          ? allowedRoots.isPathAllowed(realRoot)
          : allowedRoots.isAllowedRoot(realRoot);
        if (!allowed && request.accessContext?.authMode === 'local_loopback') {
          try {
            allowedRoots.registerRoot(directoryAbs);
          } catch {
            // Ignore registration failure; local loopback may still browse the directory.
          }
          allowed = true;
        }
        if (!allowed) {
          throw forbidden('Directory is outside allowed workspace roots', 'root_not_allowed');
        }
        const rawRel = typeof query.path === 'string' ? query.path : '';
        if (rawRel.includes('\0')) throw badRequest('path must not contain NUL bytes');
        if (path.isAbsolute(rawRel)) {
          throw forbidden('path must be relative to the directory', 'path_outside_root');
        }
        const candidate = path.resolve(realRoot, rawRel);
        if (!isInside(candidate, realRoot)) {
          throw forbidden('path escapes the directory', 'path_outside_root');
        }
        let target: string;
        try {
          target = fs.realpathSync(candidate);
        } catch {
          throw notFound('Path does not exist', 'path_not_found');
        }
        if (!isInside(target, realRoot)) {
          throw forbidden('path resolves outside the directory', 'path_outside_root');
        }
        let targetStat: fs.Stats;
        try {
          targetStat = fs.statSync(target);
        } catch {
          throw notFound('Path does not exist', 'path_not_found');
        }
        if (!targetStat.isDirectory()) {
          throw badRequest('path must point to a directory', 'not_a_directory');
        }
        const rawEntries = fs.readdirSync(target, { withFileTypes: true });
        const entries: Array<{
          readonly name: string;
          readonly path: string;
          readonly kind: 'directory' | 'file';
          readonly expandable: boolean;
          readonly sizeBytes: number;
          readonly ignoredOrHeavy: boolean;
          readonly referenceable: boolean;
        }> = [];
        for (const entry of rawEntries) {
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
            path: relPosix(realRoot, fullPath),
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
        return wrapUiData({ entries });
      });

      app.post('/api/workspace/open-local', async (request) => {
        if (request.accessContext?.authMode !== 'local_loopback') {
          throw forbidden(
            'Opening a local application requires local loopback access',
            'local_owner_required'
          );
        }
        const body = optionalRecord(request.body);
        const rawAppId =
          typeof body.appId === 'string'
            ? body.appId.trim()
            : typeof body.app === 'string'
              ? body.app.trim()
              : '';
        if (rawAppId.length === 0) {
          throw badRequest('app or appId must be a non-empty string');
        }
        const directories = localAppsProvider.list();
        const app = directories.find((entry) => entry.id === rawAppId);
        if (!app) {
          throw notFound(`Unknown local application: ${rawAppId}`, 'local_app_not_found');
        }
        if (!app.installed) {
          throw conflict(
            `Local application is not installed: ${app.id}`,
            'local_app_not_installed'
          );
        }
        const rawDirectory = body.directory ?? body.cwd ?? body.path;
        if (typeof rawDirectory !== 'string' || rawDirectory.trim().length === 0) {
          throw badRequest('directory must be a non-empty string');
        }
        if (rawDirectory.includes('\0')) {
          throw badRequest('directory must not contain NUL bytes');
        }
        const resolvedDirectory = path.resolve(expandHomeDirectory(rawDirectory.trim()));
        if (!allowedRoots.isAllowedRoot(resolvedDirectory)) {
          throw forbidden('Workspace directory is not allowed', 'root_not_allowed');
        }
        let dirStat: fs.Stats;
        try {
          dirStat = fs.statSync(resolvedDirectory);
        } catch {
          throw notFound('Workspace directory does not exist', 'root_not_found');
        }
        if (!dirStat.isDirectory()) {
          throw badRequest('directory must point to a directory');
        }
        const realDirectory = fs.realpathSync(resolvedDirectory);
        const dirAllowed = allowedRoots.listRoots().some((registered) => {
          try {
            return isInside(realDirectory, fs.realpathSync(registered));
          } catch {
            return isInside(realDirectory, path.resolve(registered));
          }
        });
        if (!dirAllowed) {
          throw forbidden('Workspace directory resolves outside allowed roots', 'root_not_allowed');
        }

        let fileRel: string | null = null;
        let lineNumber: number | null = null;
        if (body.file !== undefined && body.file !== null) {
          if (typeof body.file !== 'string' || body.file.trim().length === 0) {
            throw badRequest('file must be a non-empty string');
          }
          let rawFile = body.file.trim();
          const colonMatch = /^(.*):(\d+)$/.exec(rawFile);
          if (colonMatch?.[1] && body.line === undefined) {
            rawFile = colonMatch[1];
            const parsedLine = Number(colonMatch[2]);
            if (Number.isInteger(parsedLine) && parsedLine > 0) lineNumber = parsedLine;
          }
          if (rawFile.includes('\0')) throw badRequest('file must not contain NUL bytes');
          const candidate = path.isAbsolute(rawFile)
            ? path.resolve(rawFile)
            : path.resolve(realDirectory, rawFile);
          if (!isInside(candidate, realDirectory)) {
            throw forbidden('file escapes the workspace directory', 'path_outside_root');
          }
          let realFile: string;
          try {
            realFile = fs.realpathSync(candidate);
          } catch {
            throw notFound('File does not exist in the workspace directory', 'path_not_found');
          }
          if (!isInside(realFile, realDirectory)) {
            throw forbidden('file resolves outside the workspace directory', 'path_outside_root');
          }
          let fileStat: fs.Stats;
          try {
            fileStat = fs.statSync(realFile);
          } catch {
            throw notFound('File does not exist in the workspace directory', 'path_not_found');
          }
          if (!fileStat.isFile()) throw badRequest('file must point to a regular file');
          fileRel = relPosix(realDirectory, realFile);
        }
        if (body.line !== undefined && body.line !== null) {
          if (
            typeof body.line !== 'number' ||
            !Number.isInteger(body.line) ||
            body.line <= 0
          ) {
            throw badRequest('line must be a positive integer');
          }
          lineNumber = body.line;
        }
        await localAppLauncher.launch({
          app,
          directory: resolvedDirectory,
          file: fileRel,
          line: lineNumber
        });
        return {
          opened: true,
          appId: app.id,
          app,
          directory: resolvedDirectory,
          file: fileRel,
          line: lineNumber
        };
      });

      app.get('/api/workspace/file-index', async (request) => {
        const query = optionalRecord(request.query, 'Query parameters');
        const { realRoot } = resolveRoot(query.root);
        const snapshot = collectFileIndex(realRoot);
        return {
          root: realRoot,
          files: snapshot.files,
          paths: snapshot.files,
          entries: snapshot.files,
          total: snapshot.files.length,
          limit: MAX_FILE_INDEX_ENTRIES,
          truncated: snapshot.truncated
        };
      });
    },

    dispose(): void {
      // No long-lived resources to dispose.
    }
  };
}

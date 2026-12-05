import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type {
  ExecutionTurnChangesSummary,
  ExecutionTurnSnapshotFile,
  ExecutionTurnSnapshotFileStatus
} from './contracts.js';

export const TURN_SNAPSHOT_COMMAND_TIMEOUT_MS = 5_000;
export const TURN_SNAPSHOT_MAX_FILES = 100;
export const TURN_SNAPSHOT_MAX_PATCH_BYTES = 16 * 1024;
export const TURN_SNAPSHOT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const MIN_GIT_MAJOR = 2;
const MIN_GIT_MINOR = 38;

const SAFE_GIT_ENV_KEYS = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SYSTEMROOT',
  'WINDIR'
] as const;

const SAFE_GIT_CONFIG_ARGS = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'diff.external=',
  '-c',
  'protocol.allow=never'
] as const;

export interface ObservedToolFileChange {
  readonly path: string;
  readonly kind: 'added' | 'modified' | 'deleted' | 'unknown';
  readonly moveTo?: string;
}

export interface CapturedTurnSnapshotResult {
  readonly status: 'ready' | 'unavailable';
  readonly reasonCode?: 'directory_changed' | 'native_unavailable' | 'native_response_too_large';
  readonly files: readonly ExecutionTurnSnapshotFile[];
  readonly more: boolean;
  readonly truncated: boolean;
  readonly summary?: ExecutionTurnChangesSummary;
}

export interface TurnSnapshotSession {
  readonly isGit: boolean;
  finalize(collectedFileChanges: readonly ObservedToolFileChange[]): Promise<CapturedTurnSnapshotResult>;
  cleanup(): void;
}

function toPosixPath(value: string): string {
  return value.split(path.sep).join('/');
}

/**
 * Validates that a candidate snapshot path is a safe non-empty relative POSIX path
 * without traversal segments, backslashes, or control characters.
 */
export function isSafeSnapshotRelativePath(candidate: string): boolean {
  if (typeof candidate !== 'string' || candidate.length === 0) return false;
  if (candidate.startsWith('/') || candidate.includes('\\')) return false;
  for (let i = 0; i < candidate.length; i += 1) {
    const code = candidate.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  const segments = candidate.split('/');
  return segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function normalizeContainedRelativePath(
  rawPath: string,
  realWorkspaceDir: string
): string | undefined {
  if (typeof rawPath !== 'string' || rawPath.trim() === '' || rawPath.includes('\0')) {
    return undefined;
  }
  const candidateAbs = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(realWorkspaceDir, rawPath);
  const lexicalRel = path.relative(realWorkspaceDir, candidateAbs);
  if (
    lexicalRel === '' ||
    lexicalRel === '..' ||
    lexicalRel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(lexicalRel)
  ) {
    return undefined;
  }
  try {
    const resolvedReal = realpathSync(candidateAbs);
    const realRel = path.relative(realWorkspaceDir, resolvedReal);
    if (
      realRel === '' ||
      realRel === '..' ||
      realRel.startsWith(`..${path.sep}`) ||
      path.isAbsolute(realRel)
    ) {
      return undefined;
    }
    const posix = toPosixPath(realRel);
    return isSafeSnapshotRelativePath(posix) ? posix : undefined;
  } catch {
    // Deleted or not-yet-materialized target inside workspace: verify existing ancestor
    // realpath stays inside `realWorkspaceDir` to block symlink parent escape.
    let probe = path.dirname(candidateAbs);
    while (probe !== realWorkspaceDir && probe !== path.dirname(probe)) {
      try {
        const probeReal = realpathSync(probe);
        const rel = path.relative(realWorkspaceDir, probeReal);
        if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
          return undefined;
        }
        break;
      } catch {
        probe = path.dirname(probe);
      }
    }
    const posix = toPosixPath(lexicalRel);
    return isSafeSnapshotRelativePath(posix) ? posix : undefined;
  }
}

export function buildTurnChangesSummary(
  files: readonly ExecutionTurnSnapshotFile[],
  more: boolean,
  truncated: boolean
): ExecutionTurnChangesSummary | undefined {
  if (files.length === 0) return undefined;
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return {
    fileCount: files.length,
    additions,
    deletions,
    more,
    truncated,
    files: files.slice(0, 20).map((file) => ({
      file: file.file,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions
    }))
  };
}

export function snapshotFromCollectedFileChanges(
  workspaceDirectory: string,
  collectedFileChanges: readonly ObservedToolFileChange[]
): CapturedTurnSnapshotResult {
  let realWorkspace: string;
  try {
    realWorkspace = realpathSync(workspaceDirectory);
    if (!statSync(realWorkspace).isDirectory()) {
      return { status: 'ready', files: [], more: false, truncated: false };
    }
  } catch {
    return { status: 'ready', files: [], more: false, truncated: false };
  }

  const byFile = new Map<string, ExecutionTurnSnapshotFileStatus>();
  for (const item of collectedFileChanges) {
    const rawTarget = item.moveTo ?? item.path;
    const rel = normalizeContainedRelativePath(rawTarget, realWorkspace);
    if (rel === undefined) continue;
    const mappedStatus: ExecutionTurnSnapshotFileStatus =
      item.moveTo !== undefined
        ? 'modified'
        : item.kind === 'added' || item.kind === 'deleted' || item.kind === 'modified'
          ? item.kind
          : 'modified';
    const previous = byFile.get(rel);
    if (previous === undefined) {
      byFile.set(rel, mappedStatus);
    } else if (previous === 'added' && mappedStatus === 'modified') {
      byFile.set(rel, 'added');
    } else {
      byFile.set(rel, mappedStatus);
    }
  }

  const allFiles: ExecutionTurnSnapshotFile[] = [...byFile.entries()].map(([file, status]) => ({
    file,
    status,
    additions: 0,
    deletions: 0,
    patchStatus: 'omitted' as const,
    more: false
  }));
  const more = allFiles.length > TURN_SNAPSHOT_MAX_FILES;
  const files = more ? allFiles.slice(0, TURN_SNAPSHOT_MAX_FILES) : allFiles;
  const summary = buildTurnChangesSummary(files, more, false);
  return {
    status: 'ready',
    files,
    more,
    truncated: false,
    ...(summary === undefined ? {} : { summary })
  };
}

function runGit(
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
    readonly maxBuffer?: number;
  }
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [...SAFE_GIT_CONFIG_ARGS, ...args],
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeoutMs,
        maxBuffer: options.maxBuffer ?? TURN_SNAPSHOT_MAX_BUFFER_BYTES,
        encoding: 'utf8',
        windowsHide: true,
        ...(options.signal === undefined ? {} : { signal: options.signal })
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({ stdout, stderr });
      }
    );
  });
}

function buildSanitizedBaseGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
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
  return env;
}

const MAX_GIT_CONFIG_BYTES = 512 * 1024;
const MAX_GIT_HEAD_BYTES = 4 * 1024;
const MAX_GIT_COMMONDIR_BYTES = 4 * 1024;
const MAX_GIT_DOTGIT_FILE_BYTES = 64 * 1024;
const MAX_GIT_EXCLUDE_BYTES = 256 * 1024;
const MAX_GIT_PACKED_REFS_BYTES = 16 * 1024 * 1024;
const MAX_GIT_INDEX_BYTES = 64 * 1024 * 1024;

function readBoundedRegularFileNoFollow(
  filePath: string,
  maxBytes: number
):
  | { readonly status: 'ok'; readonly buffer: Buffer }
  | { readonly status: 'missing' }
  | { readonly status: 'invalid' } {
  let fd: number | undefined;
  try {
    const flags =
      fsConstants.O_RDONLY |
      (typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0) |
      (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
    fd = openSync(filePath, flags);
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile() || fdStat.size > maxBytes) {
      return { status: 'invalid' };
    }
    const preLstat = lstatSync(filePath);
    if (
      preLstat.isSymbolicLink() ||
      !preLstat.isFile() ||
      preLstat.dev !== fdStat.dev ||
      preLstat.ino !== fdStat.ino
    ) {
      return { status: 'invalid' };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1024, maxBytes + 1)));
    while (true) {
      const bytesRead = readSync(fd, chunkBuf, 0, chunkBuf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        return { status: 'invalid' };
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    }
    const postLstat = lstatSync(filePath);
    if (
      postLstat.isSymbolicLink() ||
      !postLstat.isFile() ||
      postLstat.dev !== fdStat.dev ||
      postLstat.ino !== fdStat.ino
    ) {
      return { status: 'invalid' };
    }
    return { status: 'ok', buffer: Buffer.concat(chunks, total) };
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null ? (error as { code?: string }).code : undefined;
    if (code === 'ENOENT') {
      return { status: 'missing' };
    }
    return { status: 'invalid' };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort close.
      }
    }
  }
}

function isNonSymlinkDirectory(dirPath: string): boolean | 'missing' {
  try {
    const ls = lstatSync(dirPath);
    if (ls.isSymbolicLink() || !ls.isDirectory()) return false;
    return statSync(dirPath).isDirectory();
  } catch (error) {
    if (typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ENOENT') {
      return 'missing';
    }
    return false;
  }
}

interface ParsedGitConfigEntry {
  readonly keyLower: string;
  readonly value: string;
}

function parseGitConfigText(text: string): readonly ParsedGitConfigEntry[] | null {
  // Collapse escaped newlines (`\<LF>` / `\<CRLF>`) cleanly outside EOF checks.
  const entries: ParsedGitConfigEntry[] = [];
  let sectionLower = '';
  let subsection = '';
  let hasSubsection = false;

  let i = 0;
  const len = text.length;
  const skipWs = () => {
    while (i < len && (text[i] === ' ' || text[i] === '\t')) i += 1;
  };
  const skipToEol = () => {
    while (i < len && text[i] !== '\n') i += 1;
  };

  while (i < len) {
    skipWs();
    if (i >= len) break;
    const ch = text[i]!;
    if (ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '#' || ch === ';') {
      skipToEol();
      continue;
    }
    if (ch === '[') {
      i += 1;
      let sec = '';
      while (i < len && text[i] !== ']' && text[i] !== ' ' && text[i] !== '\t' && text[i] !== '\n' && text[i] !== '\r' && text[i] !== '"') {
        sec += text[i]!;
        i += 1;
      }
      if (sec === '') return null;
      skipWs();
      hasSubsection = false;
      subsection = '';
      if (text[i] === '"') {
        hasSubsection = true;
        i += 1;
        while (i < len && text[i] !== '"') {
          if (text[i] === '\n' || text[i] === '\r') return null;
          if (text[i] === '\\' && i + 1 < len) {
            i += 1;
          }
          subsection += text[i]!;
          i += 1;
        }
        if (text[i] !== '"') return null;
        i += 1;
        skipWs();
      } else {
        const dotIdx = sec.indexOf('.');
        if (dotIdx > 0) {
          hasSubsection = true;
          subsection = sec.slice(dotIdx + 1);
          sec = sec.slice(0, dotIdx);
        }
      }
      if (text[i] !== ']') return null;
      i += 1;
      sectionLower = sec.toLowerCase();
      continue;
    }

    if (sectionLower === '') return null;
    let keyName = '';
    while (
      i < len &&
      text[i] !== '=' &&
      text[i] !== ' ' &&
      text[i] !== '\t' &&
      text[i] !== '\r' &&
      text[i] !== '\n' &&
      text[i] !== '#' &&
      text[i] !== ';'
    ) {
      keyName += text[i]!;
      i += 1;
    }
    if (keyName === '') return null;
    skipWs();
    let value = '';
    if (text[i] === '=') {
      i += 1;
      skipWs();
      let inQuotes = false;
      while (i < len) {
        const cur = text[i]!;
        if (cur === '\\' && i + 1 < len) {
          const next = text[i + 1]!;
          if (next === '\n') {
            i += 2;
            continue;
          }
          if (next === '\r' && text[i + 2] === '\n') {
            i += 3;
            continue;
          }
          if (next === 'n') {
            value += '\n';
          } else if (next === 't') {
            value += '\t';
          } else if (next === 'b') {
            value += '\b';
          } else {
            value += next;
          }
          i += 2;
          continue;
        }
        if (cur === '"') {
          inQuotes = !inQuotes;
          i += 1;
          continue;
        }
        if (!inQuotes && (cur === '#' || cur === ';')) {
          skipToEol();
          break;
        }
        if (cur === '\r' || cur === '\n') {
          if (inQuotes) return null;
          break;
        }
        value += cur;
        i += 1;
      }
      value = value.trimEnd();
    } else {
      // Bare key without `=` represents boolean true in git config.
      value = 'true';
      if (text[i] === '#' || text[i] === ';') {
        skipToEol();
      }
    }

    const fullKey = hasSubsection
      ? `${sectionLower}.${subsection.toLowerCase()}.${keyName.toLowerCase()}`
      : `${sectionLower}.${keyName.toLowerCase()}`;
    entries.push({ keyLower: fullKey, value });
  }
  return entries;
}

function parseGitBooleanValue(raw: string): boolean | undefined {
  const lower = raw.trim().toLowerCase();
  if (lower === 'true' || lower === 'yes' || lower === 'on' || lower === '1') return true;
  if (lower === 'false' || lower === 'no' || lower === 'off' || lower === '0') return false;
  return undefined;
}

interface ValidatedRepoGitConfig {
  readonly safe: true;
  readonly ignoreCase?: boolean;
  readonly precomposeUnicode?: boolean;
}

function validateGitConfigEntries(
  entries: readonly ParsedGitConfigEntry[]
): ValidatedRepoGitConfig | { readonly safe: false } {
  let ignoreCase: boolean | undefined;
  let precomposeUnicode: boolean | undefined;

  for (const entry of entries) {
    const { keyLower, value } = entry;
    const trimmedLower = value.trim().toLowerCase();

    if (
      keyLower === 'include.path' ||
      keyLower.startsWith('include.') ||
      keyLower.startsWith('includeif.') ||
      keyLower.startsWith('fsmonitor.') ||
      keyLower.startsWith('alias.')
    ) {
      return { safe: false };
    }
    if (keyLower === 'core.repositoryformatversion') {
      const trimmed = value.trim();
      if (trimmed !== '0' && trimmed !== '1') return { safe: false };
      continue;
    }
    if (keyLower === 'core.bare') {
      const bare = parseGitBooleanValue(value);
      if (bare !== false) return { safe: false };
      continue;
    }
    if (keyLower.startsWith('extensions.')) {
      const extName = keyLower.slice('extensions.'.length);
      if (extName === 'objectformat') {
        if (trimmedLower !== 'sha1') return { safe: false };
        continue;
      }
      if (extName === 'refstorage') {
        if (trimmedLower !== 'files') return { safe: false };
        continue;
      }
      if (extName === 'worktreeconfig') {
        if (parseGitBooleanValue(value) === undefined) return { safe: false };
        continue;
      }
      return { safe: false };
    }
    if (keyLower === 'core.fsmonitor') {
      if (trimmedLower !== '' && parseGitBooleanValue(value) !== false) {
        return { safe: false };
      }
      continue;
    }
    if (
      keyLower === 'core.sshcommand' ||
      keyLower === 'core.pager' ||
      keyLower === 'core.editor' ||
      keyLower === 'core.hookspath' ||
      keyLower === 'core.askpass' ||
      keyLower === 'diff.external' ||
      keyLower === 'credential.helper' ||
      keyLower === 'uploadpack.packobjectshook' ||
      keyLower === 'gpg.program' ||
      keyLower === 'sequence.editor' ||
      /^gpg\..+\.program$/u.test(keyLower) ||
      /^(diff|filter)\..+\.(command|textconv|clean|smudge|process)$/u.test(keyLower) ||
      (keyLower.startsWith('filter.') && keyLower.endsWith('.required'))
    ) {
      if (trimmedLower !== '') return { safe: false };
      continue;
    }
    if (keyLower === 'core.ignorecase') {
      const parsed = parseGitBooleanValue(value);
      if (parsed === undefined) return { safe: false };
      ignoreCase = parsed;
      continue;
    }
    if (keyLower === 'core.precomposeunicode') {
      const parsed = parseGitBooleanValue(value);
      if (parsed === undefined) return { safe: false };
      precomposeUnicode = parsed;
      continue;
    }
  }

  return {
    safe: true,
    ...(ignoreCase === undefined ? {} : { ignoreCase }),
    ...(precomposeUnicode === undefined ? {} : { precomposeUnicode })
  };
}

function readAndValidateRepoGitConfigSync(
  realGitDir: string,
  realCommonDir: string
): ValidatedRepoGitConfig | null {
  const candidates: string[] = [path.join(realCommonDir, 'config')];
  const localConfigPath = path.join(realGitDir, 'config');
  if (localConfigPath !== candidates[0]) {
    const localKind = readBoundedRegularFileNoFollow(localConfigPath, MAX_GIT_CONFIG_BYTES);
    if (localKind.status === 'invalid') return null;
    if (localKind.status === 'ok') {
      candidates.push(localConfigPath);
    }
  }
  const worktreeConfigPath = path.join(realGitDir, 'config.worktree');
  const worktreeRead = readBoundedRegularFileNoFollow(worktreeConfigPath, MAX_GIT_CONFIG_BYTES);
  if (worktreeRead.status === 'invalid') return null;

  const mainRead = readBoundedRegularFileNoFollow(candidates[0]!, MAX_GIT_CONFIG_BYTES);
  if (mainRead.status !== 'ok') return null;

  let ignoreCase: boolean | undefined;
  let precomposeUnicode: boolean | undefined;

  const inspectBuffer = (buf: Buffer): boolean => {
    const parsed = parseGitConfigText(buf.toString('utf8'));
    if (parsed === null) return false;
    const validated = validateGitConfigEntries(parsed);
    if (!validated.safe) return false;
    if (validated.ignoreCase !== undefined) ignoreCase = validated.ignoreCase;
    if (validated.precomposeUnicode !== undefined) {
      precomposeUnicode = validated.precomposeUnicode;
    }
    return true;
  };

  if (!inspectBuffer(mainRead.buffer)) return null;
  if (candidates.length > 1) {
    const localRead = readBoundedRegularFileNoFollow(candidates[1]!, MAX_GIT_CONFIG_BYTES);
    if (localRead.status !== 'ok' || !inspectBuffer(localRead.buffer)) return null;
  }
  if (worktreeRead.status === 'ok') {
    if (!inspectBuffer(worktreeRead.buffer)) return null;
  }

  return {
    safe: true,
    ...(ignoreCase === undefined ? {} : { ignoreCase }),
    ...(precomposeUnicode === undefined ? {} : { precomposeUnicode })
  };
}

interface RealGitLocations {
  readonly realTopLevel: string;
  readonly realGitDir: string;
  readonly realCommonDir: string;
  readonly commonObjectsDir: string;
}

function isContainedDirOrSame(parentDir: string, childPath: string): boolean {
  const rel = path.relative(parentDir, childPath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function resolveRealGitLocationsSync(realWorkspace: string): RealGitLocations | undefined {
  let cursor = realWorkspace;
  while (true) {
    const dotGitPath = path.join(cursor, '.git');
    let ls;
    try {
      ls = lstatSync(dotGitPath);
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null ? (error as { code?: string }).code : undefined;
      if (code === 'ENOENT') {
        const parent = path.dirname(cursor);
        if (parent === cursor) return undefined;
        cursor = parent;
        continue;
      }
      return undefined;
    }

    if (ls.isSymbolicLink()) return undefined;
    let topStat;
    try {
      topStat = lstatSync(cursor);
    } catch {
      return undefined;
    }
    if (topStat.isSymbolicLink() || !statSync(cursor).isDirectory()) return undefined;
    const realTopLevel = realpathSync(cursor);
    if (!isContainedDirOrSame(realTopLevel, realWorkspace)) return undefined;

    let realGitDir: string;
    if (ls.isDirectory()) {
      realGitDir = realpathSync(dotGitPath);
    } else if (ls.isFile()) {
      const dotGitRead = readBoundedRegularFileNoFollow(dotGitPath, MAX_GIT_DOTGIT_FILE_BYTES);
      if (dotGitRead.status !== 'ok') return undefined;
      const match = /^gitdir:[ \t]*(.+?)[ \t]*$/im.exec(dotGitRead.buffer.toString('utf8'));
      const rawTarget = match?.[1]?.trim();
      if (!rawTarget) return undefined;
      const candidateGitDir = path.resolve(realTopLevel, rawTarget);
      if (isNonSymlinkDirectory(candidateGitDir) !== true) return undefined;
      realGitDir = realpathSync(candidateGitDir);
    } else {
      return undefined;
    }

    let realCommonDir = realGitDir;
    const commonDirRead = readBoundedRegularFileNoFollow(
      path.join(realGitDir, 'commondir'),
      MAX_GIT_COMMONDIR_BYTES
    );
    if (commonDirRead.status === 'invalid') return undefined;
    if (commonDirRead.status === 'ok') {
      const relCommon = commonDirRead.buffer.toString('utf8').trim();
      if (!relCommon) return undefined;
      const candidateCommon = path.resolve(realGitDir, relCommon);
      if (isNonSymlinkDirectory(candidateCommon) !== true) return undefined;
      realCommonDir = realpathSync(candidateCommon);
    }

    const objectsCandidate = path.join(realCommonDir, 'objects');
    if (isNonSymlinkDirectory(objectsCandidate) !== true) return undefined;
    const refsCandidate = path.join(realCommonDir, 'refs');
    if (isNonSymlinkDirectory(refsCandidate) === false) return undefined;

    return {
      realTopLevel,
      realGitDir,
      realCommonDir,
      commonObjectsDir: realpathSync(objectsCandidate)
    };
  }
}

interface ResolvedHeadState {
  readonly headText: string;
  readonly headOid?: string;
}

function resolveHeadStateSync(realGitDir: string, realCommonDir: string): ResolvedHeadState | null {
  const headRead = readBoundedRegularFileNoFollow(path.join(realGitDir, 'HEAD'), MAX_GIT_HEAD_BYTES);
  if (headRead.status !== 'ok') return null;
  const rawHead = headRead.buffer.toString('utf8').trim();
  if (/^[0-9a-f]{40}$/iu.test(rawHead)) {
    const oid = rawHead.toLowerCase();
    return { headText: `${oid}\n`, headOid: oid };
  }
  if (!rawHead.startsWith('ref:')) {
    return null;
  }
  const refName = rawHead.slice(4).trim();
  if (
    !/^refs\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u.test(refName) ||
    refName.includes('..')
  ) {
    return null;
  }

  const looseRefPath = path.join(realCommonDir, refName);
  const refsRoot = path.join(realCommonDir, 'refs');
  if (!isContainedDirOrSame(refsRoot, looseRefPath)) return null;
  const looseRead = readBoundedRegularFileNoFollow(looseRefPath, MAX_GIT_HEAD_BYTES);
  if (looseRead.status === 'invalid') return null;
  if (looseRead.status === 'ok') {
    const oid = looseRead.buffer.toString('utf8').trim();
    if (/^[0-9a-f]{40}$/iu.test(oid)) {
      const normalized = oid.toLowerCase();
      return { headText: `${normalized}\n`, headOid: normalized };
    }
    return null;
  }

  const packedRefsRead = readBoundedRegularFileNoFollow(
    path.join(realCommonDir, 'packed-refs'),
    MAX_GIT_PACKED_REFS_BYTES
  );
  if (packedRefsRead.status === 'invalid') return null;
  if (packedRefsRead.status === 'ok') {
    for (const line of packedRefsRead.buffer.toString('utf8').split(/\r?\n/u)) {
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const match = /^([0-9a-f]{40})\s+(\S+)$/iu.exec(line);
      if (match && match[2] === refName) {
        const oid = match[1]!.toLowerCase();
        return { headText: `${oid}\n`, headOid: oid };
      }
    }
  }

  // Valid unborn HEAD.
  return { headText: 'ref: refs/heads/__wb_empty__\n' };
}

function buildSyntheticConfigText(validated: ValidatedRepoGitConfig): string {
  const lines = [
    '[core]',
    '\trepositoryformatversion = 0',
    '\tbare = false',
    '\tlogallrefupdates = false',
    '\tfsmonitor = false',
    '\thooksPath = /dev/null'
  ];
  if (validated.ignoreCase !== undefined) {
    lines.push(`\tignorecase = ${validated.ignoreCase ? 'true' : 'false'}`);
  }
  if (validated.precomposeUnicode !== undefined) {
    lines.push(`\tprecomposeunicode = ${validated.precomposeUnicode ? 'true' : 'false'}`);
  }
  return `${lines.join('\n')}\n`;
}

function parseGitVersionOk(versionOutput: string): boolean {
  const match = /\bgit\s+version\s+(\d+)\.(\d+)/iu.exec(versionOutput);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > MIN_GIT_MAJOR || (major === MIN_GIT_MAJOR && minor >= MIN_GIT_MINOR);
}

interface ParsedNameStatusEntry {
  readonly file: string;
  readonly oldFile?: string;
  readonly status: ExecutionTurnSnapshotFileStatus;
}

function parseNameStatusZ(raw: string): readonly ParsedNameStatusEntry[] {
  const tokens = raw.split('\0');
  const result: ParsedNameStatusEntry[] = [];
  let index = 0;
  while (index < tokens.length) {
    const code = tokens[index] ?? '';
    index += 1;
    if (code === '') continue;
    if (code.startsWith('R') || code.startsWith('C')) {
      const oldPath = tokens[index] ?? '';
      const newPath = tokens[index + 1] ?? '';
      index += 2;
      if (newPath !== '') {
        result.push({
          file: newPath,
          ...(code.startsWith('R') ? { oldFile: oldPath } : {}),
          status: code.startsWith('R') ? 'modified' : 'added'
        });
      }
      continue;
    }
    const targetPath = tokens[index] ?? '';
    index += 1;
    if (targetPath === '') continue;
    const status: ExecutionTurnSnapshotFileStatus =
      code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified';
    result.push({ file: targetPath, status });
  }
  return result;
}

interface ParsedNumstatEntry {
  readonly file: string;
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
}

function parseNumstatZ(raw: string): readonly ParsedNumstatEntry[] {
  const tokens = raw.split('\0');
  const result: ParsedNumstatEntry[] = [];
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index] ?? '';
    index += 1;
    if (token === '') continue;
    const firstTab = token.indexOf('\t');
    const secondTab = firstTab === -1 ? -1 : token.indexOf('\t', firstTab + 1);
    if (firstTab === -1 || secondTab === -1) continue;
    const rawAdd = token.slice(0, firstTab);
    const rawDel = token.slice(firstTab + 1, secondTab);
    const tailPath = token.slice(secondTab + 1);
    let filePath = tailPath;
    if (tailPath === '') {
      // Rename/copy entry in `--numstat -z`: `\t\0<oldPath>\0<newPath>\0`
      const _oldPath = tokens[index] ?? '';
      const newPath = tokens[index + 1] ?? '';
      index += 2;
      filePath = newPath;
    }
    if (filePath === '') continue;
    const binary = rawAdd === '-' || rawDel === '-';
    result.push({
      file: filePath,
      additions: binary ? 0 : Math.max(0, Number.parseInt(rawAdd, 10) || 0),
      deletions: binary ? 0 : Math.max(0, Number.parseInt(rawDel, 10) || 0),
      binary
    });
  }
  return result;
}

function unquoteGitPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) {
    return raw;
  }
  const inner = raw.slice(1, -1);
  const chunks: Buffer[] = [];
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i]!;
    if (ch !== '\\') {
      chunks.push(Buffer.from(ch, 'utf8'));
      i += 1;
      continue;
    }
    const next = inner[i + 1];
    if (next === undefined) {
      chunks.push(Buffer.from('\\', 'utf8'));
      break;
    }
    if (next >= '0' && next <= '7') {
      let octal = next;
      let j = i + 2;
      while (j < inner.length && octal.length < 3 && inner[j]! >= '0' && inner[j]! <= '7') {
        octal += inner[j]!;
        j += 1;
      }
      if (octal.length === 3) {
        chunks.push(Buffer.from([Number.parseInt(octal, 8)]));
        i = j;
        continue;
      }
    }
    const simpleEscapes: Record<string, number> = {
      a: 0x07,
      b: 0x08,
      t: 0x09,
      n: 0x0a,
      v: 0x0b,
      f: 0x0c,
      r: 0x0d,
      '"': 0x22,
      '\\': 0x5c
    };
    const mapped = simpleEscapes[next];
    if (mapped !== undefined) {
      chunks.push(Buffer.from([mapped]));
    } else {
      chunks.push(Buffer.from(next, 'utf8'));
    }
    i += 2;
  }
  return Buffer.concat(chunks).toString('utf8');
}

function stripDiffSidePrefix(unquoted: string, prefix: 'a/' | 'b/'): string {
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
}

function parseDiffGitHeaderTargetPath(line: string): string | undefined {
  const rest = line.slice('diff --git '.length);
  if (rest.length === 0) return undefined;
  let pos = 0;
  const parseToken = (): string | undefined => {
    if (pos >= rest.length) return undefined;
    if (rest[pos] === '"') {
      let end = pos + 1;
      while (end < rest.length) {
        if (rest[end] === '\\') {
          end += 2;
          continue;
        }
        if (rest[end] === '"') {
          const token = rest.slice(pos, end + 1);
          pos = end + 1;
          return unquoteGitPath(token);
        }
        end += 1;
      }
      return undefined;
    }
    const spaceIdx = rest.indexOf(' ', pos);
    if (spaceIdx === -1) {
      const token = rest.slice(pos);
      pos = rest.length;
      return token;
    }
    const token = rest.slice(pos, spaceIdx);
    pos = spaceIdx;
    return token;
  };

  if (rest.startsWith('"')) {
    const first = parseToken();
    if (first === undefined || rest[pos] !== ' ') return undefined;
    pos += 1;
    const second = parseToken();
    return second === undefined ? undefined : stripDiffSidePrefix(second, 'b/');
  }

  // When first path is unquoted but might contain spaces and second token may be quoted:
  const lastQuotedIdx = rest.lastIndexOf(' "b/');
  if (lastQuotedIdx > 0 && rest.endsWith('"')) {
    return stripDiffSidePrefix(unquoteGitPath(rest.slice(lastQuotedIdx + 1)), 'b/');
  }
  const marker = ' b/';
  const idx = rest.lastIndexOf(marker);
  if (idx > 1) {
    return rest.slice(idx + marker.length);
  }
  return undefined;
}

function parseDiffHeaderPathValue(raw: string): string {
  if (raw.startsWith('"')) {
    let i = 1;
    while (i < raw.length) {
      if (raw[i] === '\\') {
        i += 2;
        continue;
      }
      if (raw[i] === '"') {
        return unquoteGitPath(raw.slice(0, i + 1));
      }
      i += 1;
    }
    return unquoteGitPath(raw);
  }
  return unquoteGitPath(raw.endsWith('\t') ? raw.slice(0, -1) : raw);
}

function parseDiffChunkTargetPath(chunk: string): string | undefined {
  const lines = chunk.split('\n');
  let plusPath: string | undefined;
  let minusPath: string | undefined;
  let headerPath: string | undefined;
  for (const line of lines) {
    if (line.startsWith('@@ ')) break;
    if (line.startsWith('rename to ')) {
      return parseDiffHeaderPathValue(line.slice('rename to '.length));
    }
    if (line.startsWith('copy to ')) {
      return parseDiffHeaderPathValue(line.slice('copy to '.length));
    }
    if (line.startsWith('+++ ')) {
      const raw = line.slice('+++ '.length);
      if (raw !== '/dev/null') {
        plusPath = stripDiffSidePrefix(parseDiffHeaderPathValue(raw), 'b/');
      }
    } else if (line.startsWith('--- ')) {
      const raw = line.slice('--- '.length);
      if (raw !== '/dev/null') {
        minusPath = stripDiffSidePrefix(parseDiffHeaderPathValue(raw), 'a/');
      }
    } else if (line.startsWith('diff --git ')) {
      headerPath = parseDiffGitHeaderTargetPath(line);
    }
  }
  return plusPath ?? minusPath ?? headerPath;
}

function splitUnifiedPatchesByPath(rawPatch: string): ReadonlyMap<string, string> {
  const byPath = new Map<string, string>();
  if (rawPatch.trim() === '') return byPath;
  const chunks: string[] = [];
  const lines = rawPatch.split('\n');
  let current: string[] | null = null;
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (current !== null) chunks.push(current.join('\n').trimEnd());
      current = [line];
    } else if (current !== null) {
      current.push(line);
    }
  }
  if (current !== null) chunks.push(current.join('\n').trimEnd());
  for (const chunk of chunks) {
    const target = parseDiffChunkTargetPath(chunk);
    if (target !== undefined && !byPath.has(target)) {
      byPath.set(target, chunk);
    }
  }
  return byPath;
}

function truncatePatchUtf8(
  patch: string,
  maxBytes: number
): { readonly text: string; readonly truncated: boolean } {
  const bytes = Buffer.from(patch, 'utf8');
  if (bytes.byteLength <= maxBytes) {
    return { text: patch, truncated: false };
  }
  // Decode bounded slice via UTF-8 TextDecoder to avoid splitting multi-byte codepoints.
  const sliced = bytes.subarray(0, maxBytes);
  let text = sliced.toString('utf8');
  // Trim trailing Unicode replacement char if a multi-byte char was split right at limit.
  while (text.endsWith('\uFFFD') && text.length > 0) {
    text = text.slice(0, -1);
  }
  const lastNewline = text.lastIndexOf('\n');
  if (lastNewline > Math.floor(text.length / 2)) {
    text = text.slice(0, lastNewline);
  }
  return { text, truncated: true };
}

function isBinaryPatchChunk(patchChunk: string): boolean {
  return (
    patchChunk.includes('\nGIT binary patch\n') ||
    patchChunk.endsWith('\nGIT binary patch') ||
    /^Binary files .+ differ$/mu.test(patchChunk)
  );
}

interface GitSnapshotEnv {
  readonly realWorkspace: string;
  readonly realTopLevel: string;
  readonly realGitDir: string;
  readonly realCommonDir: string;
  readonly commonObjectsDir: string;
  readonly syntheticGitDir: string;
  readonly headOid?: string;
  readonly relativePrefix: string;
  readonly tmpRoot: string;
  readonly indexFile: string;
  readonly objectsDir: string;
  readonly beforeTreeSha: string;
}

function buildIsolatedGitEnv(
  info: Pick<GitSnapshotEnv, 'realTopLevel' | 'syntheticGitDir' | 'commonObjectsDir' | 'indexFile' | 'objectsDir'>
): NodeJS.ProcessEnv {
  return {
    ...buildSanitizedBaseGitEnv(),
    GIT_INDEX_FILE: info.indexFile,
    GIT_OBJECT_DIRECTORY: info.objectsDir,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: info.commonObjectsDir,
    GIT_WORK_TREE: info.realTopLevel,
    GIT_DIR: info.syntheticGitDir
  };
}

async function seedSnapshotIndex(
  realGitDir: string,
  headOid: string | undefined,
  indexFile: string,
  cwd: string,
  isolatedEnv: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<boolean> {
  rmSync(indexFile, { force: true });
  const realIndexPath = path.join(realGitDir, 'index');
  const realIndexRead = readBoundedRegularFileNoFollow(realIndexPath, MAX_GIT_INDEX_BYTES);
  if (realIndexRead.status === 'invalid') {
    return false;
  }
  if (realIndexRead.status === 'ok') {
    writeFileSync(indexFile, realIndexRead.buffer, { mode: 0o600 });
    return true;
  }
  if (headOid !== undefined) {
    await runGit(['read-tree', headOid], {
      cwd,
      env: isolatedEnv,
      timeoutMs,
      signal
    });
  }
  return true;
}

function cleanupTmpDir(tmpRoot: string): void {
  try {
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    // Best-effort recursive removal on shutdown/cleanup.
  }
}

/**
 * Captures the pre-turn workspace tree into an isolated `0o700` temp object/index directory
 * backed by a controlled synthetic `GIT_DIR` (`<tmpRoot>/gitdir`). Never invokes `git`
 * subprocesses against the repository's mutable `.git/config`, and never mutates `.git/index`,
 * `.git/objects`, refs, or the working tree.
 */
export async function prepareTurnSnapshot(options: {
  readonly workspaceDirectory: string;
  readonly signal?: AbortSignal;
  readonly commandTimeoutMs?: number;
}): Promise<TurnSnapshotSession> {
  const timeoutMs = options.commandTimeoutMs ?? TURN_SNAPSHOT_COMMAND_TIMEOUT_MS;
  let realWorkspace: string;
  try {
    realWorkspace = realpathSync(options.workspaceDirectory);
    if (!statSync(realWorkspace).isDirectory()) {
      return createFallbackSession(options.workspaceDirectory);
    }
  } catch {
    return createFallbackSession(options.workspaceDirectory);
  }

  let tmpRoot: string | undefined;
  try {
    const baseProbeEnv = buildSanitizedBaseGitEnv();
    const versionRes = await runGit(['--version'], {
      cwd: os.tmpdir(),
      env: baseProbeEnv,
      timeoutMs,
      signal: options.signal
    });
    if (!parseGitVersionOk(versionRes.stdout)) {
      return createFallbackSession(realWorkspace);
    }

    const locations = resolveRealGitLocationsSync(realWorkspace);
    if (locations === undefined) {
      return createFallbackSession(realWorkspace);
    }
    const { realTopLevel, realGitDir, realCommonDir, commonObjectsDir } = locations;

    const validatedConfig = readAndValidateRepoGitConfigSync(realGitDir, realCommonDir);
    if (validatedConfig === null) {
      return createFallbackSession(realWorkspace);
    }

    const headState = resolveHeadStateSync(realGitDir, realCommonDir);
    if (headState === null) {
      return createFallbackSession(realWorkspace);
    }

    const excludeRead = readBoundedRegularFileNoFollow(
      path.join(realCommonDir, 'info', 'exclude'),
      MAX_GIT_EXCLUDE_BYTES
    );
    if (excludeRead.status === 'invalid') {
      return createFallbackSession(realWorkspace);
    }

    const workspaceRelToTop = path.relative(realTopLevel, realWorkspace);
    if (
      workspaceRelToTop === '..' ||
      workspaceRelToTop.startsWith(`..${path.sep}`) ||
      path.isAbsolute(workspaceRelToTop)
    ) {
      return createFallbackSession(realWorkspace);
    }
    const relativePrefix = toPosixPath(workspaceRelToTop);

    tmpRoot = path.join(os.tmpdir(), `wb-turn-snap-${randomUUID()}`);
    const syntheticGitDir = path.join(tmpRoot, 'gitdir');
    const objectsDir = path.join(syntheticGitDir, 'objects');
    const refsDir = path.join(syntheticGitDir, 'refs');
    const infoDir = path.join(syntheticGitDir, 'info');
    const indexFile = path.join(tmpRoot, 'index');
    mkdirSync(tmpRoot, { recursive: true, mode: 0o700 });
    chmodSync(tmpRoot, 0o700);
    mkdirSync(syntheticGitDir, { recursive: true, mode: 0o700 });
    chmodSync(syntheticGitDir, 0o700);
    mkdirSync(objectsDir, { recursive: true, mode: 0o700 });
    chmodSync(objectsDir, 0o700);
    mkdirSync(refsDir, { recursive: true, mode: 0o700 });
    chmodSync(refsDir, 0o700);
    mkdirSync(infoDir, { recursive: true, mode: 0o700 });
    chmodSync(infoDir, 0o700);

    writeFileSync(
      path.join(syntheticGitDir, 'config'),
      buildSyntheticConfigText(validatedConfig),
      { mode: 0o600 }
    );
    writeFileSync(path.join(syntheticGitDir, 'HEAD'), headState.headText, { mode: 0o600 });
    if (excludeRead.status === 'ok') {
      writeFileSync(path.join(infoDir, 'exclude'), excludeRead.buffer, { mode: 0o600 });
    }

    const isolatedEnv = buildIsolatedGitEnv({
      realTopLevel,
      syntheticGitDir,
      commonObjectsDir,
      indexFile,
      objectsDir
    });

    const beforeSeeded = await seedSnapshotIndex(
      realGitDir,
      headState.headOid,
      indexFile,
      realWorkspace,
      isolatedEnv,
      timeoutMs,
      options.signal
    );
    if (!beforeSeeded) {
      cleanupTmpDir(tmpRoot);
      return createFallbackSession(realWorkspace);
    }

    await runGit(
      [
        '-c',
        'gc.auto=0',
        '-c',
        'maintenance.auto=0',
        '-c',
        'advice.addEmbeddedRepo=false',
        'add',
        '-A',
        '--',
        '.'
      ],
      {
        cwd: realWorkspace,
        env: isolatedEnv,
        timeoutMs,
        signal: options.signal
      }
    );

    const beforeWrite = await runGit(['write-tree'], {
      cwd: realWorkspace,
      env: isolatedEnv,
      timeoutMs,
      signal: options.signal
    });
    const beforeTreeSha = beforeWrite.stdout.trim();
    if (!/^[0-9a-f]{40,64}$/iu.test(beforeTreeSha)) {
      cleanupTmpDir(tmpRoot);
      return createFallbackSession(realWorkspace);
    }

    const snapshotEnv: GitSnapshotEnv = {
      realWorkspace,
      realTopLevel,
      realGitDir,
      realCommonDir,
      commonObjectsDir,
      syntheticGitDir,
      ...(headState.headOid === undefined ? {} : { headOid: headState.headOid }),
      relativePrefix,
      tmpRoot,
      indexFile,
      objectsDir,
      beforeTreeSha
    };

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      cleanupTmpDir(snapshotEnv.tmpRoot);
    };

    return {
      isGit: true,
      cleanup,
      finalize: async (collectedFileChanges) => {
        try {
          if (cleaned) {
            return snapshotFromCollectedFileChanges(realWorkspace, collectedFileChanges);
          }
          // Verify workspace still exists & matches original identity before after-capture.
          let currentRealWorkspace: string;
          try {
            currentRealWorkspace = realpathSync(options.workspaceDirectory);
            if (currentRealWorkspace !== snapshotEnv.realWorkspace) {
              return {
                status: 'unavailable',
                reasonCode: 'directory_changed',
                files: [],
                more: false,
                truncated: false
              };
            }
          } catch {
            return {
              status: 'unavailable',
              reasonCode: 'directory_changed',
              files: [],
              more: false,
              truncated: false
            };
          }

          // After-capture runs exclusively against our controlled synthetic `GIT_DIR` (`tmpRoot/gitdir`),
          // never re-reading mutable repository `.git/config` even if modified during the turn.
          const env = buildIsolatedGitEnv(snapshotEnv);
          const afterSeeded = await seedSnapshotIndex(
            snapshotEnv.realGitDir,
            snapshotEnv.headOid,
            snapshotEnv.indexFile,
            snapshotEnv.realWorkspace,
            env,
            timeoutMs,
            options.signal
          );
          if (!afterSeeded) {
            return snapshotFromCollectedFileChanges(realWorkspace, collectedFileChanges);
          }
          await runGit(
            [
              '-c',
              'gc.auto=0',
              '-c',
              'maintenance.auto=0',
              '-c',
              'advice.addEmbeddedRepo=false',
              'add',
              '-A',
              '--',
              '.'
            ],
            {
              cwd: snapshotEnv.realWorkspace,
              env,
              timeoutMs,
              signal: options.signal
            }
          );
          const afterWrite = await runGit(['write-tree'], {
            cwd: snapshotEnv.realWorkspace,
            env,
            timeoutMs,
            signal: options.signal
          });
          const afterTreeSha = afterWrite.stdout.trim();
          if (!/^[0-9a-f]{40,64}$/iu.test(afterTreeSha)) {
            return snapshotFromCollectedFileChanges(realWorkspace, collectedFileChanges);
          }
          if (afterTreeSha === snapshotEnv.beforeTreeSha) {
            return { status: 'ready', files: [], more: false, truncated: false };
          }

          const relativeFlag =
            snapshotEnv.relativePrefix === ''
              ? []
              : [`--relative=${snapshotEnv.relativePrefix}`];

          const [nameStatusRes, numstatRes] = await Promise.all([
            runGit(
              [
                '-c',
                'core.quotePath=false',
                'diff-tree',
                '-r',
                '-M',
                '--name-status',
                '-z',
                ...relativeFlag,
                snapshotEnv.beforeTreeSha,
                afterTreeSha
              ],
              { cwd: snapshotEnv.realWorkspace, env, timeoutMs, signal: options.signal }
            ),
            runGit(
              [
                '-c',
                'core.quotePath=false',
                'diff-tree',
                '-r',
                '-M',
                '--numstat',
                '-z',
                ...relativeFlag,
                snapshotEnv.beforeTreeSha,
                afterTreeSha
              ],
              { cwd: snapshotEnv.realWorkspace, env, timeoutMs, signal: options.signal }
            )
          ]);

          const nameEntries = parseNameStatusZ(nameStatusRes.stdout);
          const numstatEntries = parseNumstatZ(numstatRes.stdout);
          const numstatByFile = new Map<string, ParsedNumstatEntry>();
          for (const entry of numstatEntries) {
            numstatByFile.set(entry.file, entry);
          }

          let patchByPath: ReadonlyMap<string, string> = new Map();
          let patchOutputTruncated = false;
          try {
            const patchRes = await runGit(
              [
                '-c',
                'core.quotePath=false',
                'diff-tree',
                '-p',
                '-M',
                '-U3',
                '--no-ext-diff',
                '--no-textconv',
                ...relativeFlag,
                snapshotEnv.beforeTreeSha,
                afterTreeSha
              ],
              {
                cwd: snapshotEnv.realWorkspace,
                env,
                timeoutMs,
                signal: options.signal,
                maxBuffer: TURN_SNAPSHOT_MAX_BUFFER_BYTES
              }
            );
            patchByPath = splitUnifiedPatchesByPath(patchRes.stdout);
          } catch {
            // If unified patch generation exceeds buffer or times out, numstat still preserves counts.
            patchByPath = new Map();
            patchOutputTruncated = true;
          }

          const safeEntries = nameEntries.filter(
            (entry) =>
              isSafeSnapshotRelativePath(entry.file) &&
              (entry.oldFile === undefined || isSafeSnapshotRelativePath(entry.oldFile))
          );
          const more = safeEntries.length > TURN_SNAPSHOT_MAX_FILES;
          const visibleEntries = more
            ? safeEntries.slice(0, TURN_SNAPSHOT_MAX_FILES)
            : safeEntries;

          const boundedFiles: ExecutionTurnSnapshotFile[] = [];
          let anyPatchTruncated = patchOutputTruncated;

          for (const entry of visibleEntries) {
            const stat = numstatByFile.get(entry.file);
            const rawChunk = patchByPath.get(entry.file);
            const binary = stat?.binary === true || (rawChunk !== undefined && isBinaryPatchChunk(rawChunk));
            if (binary || rawChunk === undefined || rawChunk === '') {
              boundedFiles.push({
                file: entry.file,
                status: entry.status,
                additions: binary ? 0 : (stat?.additions ?? 0),
                deletions: binary ? 0 : (stat?.deletions ?? 0),
                patchStatus: 'omitted',
                more: false
              });
              continue;
            }

            const { text, truncated } = truncatePatchUtf8(rawChunk, TURN_SNAPSHOT_MAX_PATCH_BYTES);
            if (truncated) anyPatchTruncated = true;
            boundedFiles.push({
              file: entry.file,
              status: entry.status,
              additions: stat?.additions ?? 0,
              deletions: stat?.deletions ?? 0,
              patchStatus: truncated ? 'truncated' : 'available',
              patch: text,
              more: truncated
            });
          }

          const summary = buildTurnChangesSummary(boundedFiles, more, anyPatchTruncated);
          return {
            status: 'ready',
            files: boundedFiles,
            more,
            truncated: anyPatchTruncated,
            ...(summary === undefined ? {} : { summary })
          };
        } catch {
          return snapshotFromCollectedFileChanges(realWorkspace, collectedFileChanges);
        } finally {
          cleanup();
        }
      }
    };
  } catch {
    if (tmpRoot !== undefined) cleanupTmpDir(tmpRoot);
    return createFallbackSession(realWorkspace);
  }
}

function createFallbackSession(workspaceDirectory: string): TurnSnapshotSession {
  return {
    isGit: false,
    cleanup() {},
    async finalize(collectedFileChanges) {
      return snapshotFromCollectedFileChanges(workspaceDirectory, collectedFileChanges);
    }
  };
}

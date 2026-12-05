import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, realpathSync, rmSync, statSync } from 'node:fs';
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

function isNonSymlinkRegularFile(filePath: string): boolean | 'missing' {
  try {
    const ls = lstatSync(filePath);
    if (ls.isSymbolicLink() || !ls.isFile()) return false;
    return statSync(filePath).isFile();
  } catch (error) {
    if (typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ENOENT') {
      return 'missing';
    }
    return false;
  }
}

function isSafeGitConfigListStdout(stdout: string): boolean {
  for (const entry of stdout.split('\0')) {
    if (entry.length === 0) continue;
    const newlineIndex = entry.indexOf('\n');
    if (newlineIndex < 0) continue;
    const keyLower = entry.slice(0, newlineIndex).toLowerCase();
    const value = entry.slice(newlineIndex + 1);
    const trimmedLower = value.trim().toLowerCase();

    if (keyLower === 'include.path' || keyLower.startsWith('includeif.')) {
      return false;
    }
    if (keyLower === 'core.repositoryformatversion') {
      const trimmed = value.trim();
      if (trimmed !== '0' && trimmed !== '1') return false;
      continue;
    }
    if (keyLower.startsWith('extensions.')) {
      const extName = keyLower.slice('extensions.'.length);
      if (extName === 'objectformat') {
        if (trimmedLower !== 'sha1' && trimmedLower !== 'sha256') return false;
        continue;
      }
      if (extName === 'refstorage') {
        if (trimmedLower !== 'files') return false;
        continue;
      }
      if (extName === 'worktreeconfig') {
        continue;
      }
      return false;
    }
    if (keyLower === 'core.fsmonitor') {
      if (
        trimmedLower !== '' &&
        trimmedLower !== 'false' &&
        trimmedLower !== '0' &&
        trimmedLower !== 'no' &&
        trimmedLower !== 'off'
      ) {
        return false;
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
      if (trimmedLower !== '') return false;
    }
  }
  return true;
}

async function isRepoGitConfigSafe(
  realGitDir: string,
  realGitCommonDir: string,
  baseEnv: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<boolean> {
  const candidates = [path.join(realGitCommonDir, 'config')];
  const worktreeConfigPath = path.join(realGitDir, 'config.worktree');
  const worktreeKind = isNonSymlinkRegularFile(worktreeConfigPath);
  if (worktreeKind === false) return false;
  if (worktreeKind === true) {
    candidates.push(worktreeConfigPath);
  }

  const mainKind = isNonSymlinkRegularFile(candidates[0]!);
  if (mainKind !== true) return false;

  for (const configPath of candidates) {
    try {
      const res = await runGit(
        ['config', '--file', configPath, '--no-includes', '--list', '-z'],
        {
          cwd: path.dirname(configPath),
          env: baseEnv,
          timeoutMs,
          signal
        }
      );
      if (!isSafeGitConfigListStdout(res.stdout)) return false;
    } catch {
      return false;
    }
  }
  return true;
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
  readonly relativePrefix: string;
  readonly tmpRoot: string;
  readonly indexFile: string;
  readonly objectsDir: string;
  readonly beforeTreeSha: string;
}

function buildIsolatedGitEnv(
  info: Pick<GitSnapshotEnv, 'realTopLevel' | 'realGitDir' | 'commonObjectsDir' | 'indexFile' | 'objectsDir'>
): NodeJS.ProcessEnv {
  return {
    ...buildSanitizedBaseGitEnv(),
    GIT_INDEX_FILE: info.indexFile,
    GIT_OBJECT_DIRECTORY: info.objectsDir,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: info.commonObjectsDir,
    GIT_WORK_TREE: info.realTopLevel,
    GIT_DIR: info.realGitDir
  };
}

async function seedSnapshotIndex(
  realGitDir: string,
  indexFile: string,
  cwd: string,
  isolatedEnv: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<void> {
  rmSync(indexFile, { force: true });
  const realIndexPath = path.join(realGitDir, 'index');
  if (isNonSymlinkRegularFile(realIndexPath) === true) {
    copyFileSync(realIndexPath, indexFile);
    return;
  }
  try {
    await runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], {
      cwd,
      env: isolatedEnv,
      timeoutMs,
      signal
    });
    await runGit(['read-tree', 'HEAD'], {
      cwd,
      env: isolatedEnv,
      timeoutMs,
      signal
    });
  } catch {
    // Unborn HEAD with no existing index cleanly starts from an empty index.
  }
}

function cleanupTmpDir(tmpRoot: string): void {
  try {
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    // Best-effort recursive removal on shutdown/cleanup.
  }
}

/**
 * Captures the pre-turn workspace tree into an isolated `0o700` temp object/index directory.
 * Never mutates the repository's `.git/index`, `.git/objects`, refs, or working tree.
 * Falls back cleanly to OAR `tool.result` `fileChanges` if not in a valid Git worktree or if
 * Git safety checks fail.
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

    const revParse = await runGit(
      [
        'rev-parse',
        '--is-inside-work-tree',
        '--show-toplevel',
        '--git-dir',
        '--git-common-dir'
      ],
      {
        cwd: realWorkspace,
        env: baseProbeEnv,
        timeoutMs,
        signal: options.signal
      }
    );
    const lines = revParse.stdout.trim().split(/\r?\n/u);
    if (lines.length < 4 || lines[0]?.trim() !== 'true') {
      return createFallbackSession(realWorkspace);
    }
    const rawTopLevel = lines[1]?.trim() ?? '';
    const rawGitDir = lines[2]?.trim() ?? '';
    const rawCommonDir = lines[3]?.trim() ?? '';
    if (!rawTopLevel || !rawGitDir || !rawCommonDir) {
      return createFallbackSession(realWorkspace);
    }

    const realTopLevel = realpathSync(path.resolve(realWorkspace, rawTopLevel));
    const realGitDir = realpathSync(path.resolve(realWorkspace, rawGitDir));
    const realCommonDir = realpathSync(path.resolve(realWorkspace, rawCommonDir));
    const commonObjectsDir = path.join(realCommonDir, 'objects');
    if (!statSync(commonObjectsDir).isDirectory()) {
      return createFallbackSession(realWorkspace);
    }

    const configSafe = await isRepoGitConfigSafe(
      realGitDir,
      realCommonDir,
      baseProbeEnv,
      timeoutMs,
      options.signal
    );
    if (!configSafe) {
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
    const objectsDir = path.join(tmpRoot, 'objects');
    const indexFile = path.join(tmpRoot, 'index');
    mkdirSync(tmpRoot, { recursive: true, mode: 0o700 });
    chmodSync(tmpRoot, 0o700);
    mkdirSync(objectsDir, { recursive: true, mode: 0o700 });
    chmodSync(objectsDir, 0o700);

    const isolatedEnv = buildIsolatedGitEnv({
      realTopLevel,
      realGitDir,
      commonObjectsDir,
      indexFile,
      objectsDir
    });

    await seedSnapshotIndex(
      realGitDir,
      indexFile,
      realWorkspace,
      isolatedEnv,
      timeoutMs,
      options.signal
    );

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

          const afterSafe = await isRepoGitConfigSafe(
            snapshotEnv.realGitDir,
            snapshotEnv.realCommonDir,
            buildSanitizedBaseGitEnv(),
            timeoutMs,
            options.signal
          );
          if (!afterSafe) {
            return snapshotFromCollectedFileChanges(realWorkspace, collectedFileChanges);
          }

          const env = buildIsolatedGitEnv(snapshotEnv);
          await seedSnapshotIndex(
            snapshotEnv.realGitDir,
            snapshotEnv.indexFile,
            snapshotEnv.realWorkspace,
            env,
            timeoutMs,
            options.signal
          );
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

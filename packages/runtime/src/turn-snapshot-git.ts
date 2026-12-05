import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, realpathSync, rmSync, statSync } from 'node:fs';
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
const MIN_GIT_MINOR = 20;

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
      [...args],
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeoutMs,
        maxBuffer: options.maxBuffer ?? TURN_SNAPSHOT_MAX_BUFFER_BYTES,
        encoding: 'utf8',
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

function parseDiffChunkTargetPath(chunk: string): string | undefined {
  const lines = chunk.split('\n');
  let plusPath: string | undefined;
  let minusPath: string | undefined;
  let headerPath: string | undefined;
  for (const line of lines) {
    if (line.startsWith('@@ ')) break;
    if (line.startsWith('rename to ')) {
      return line.slice('rename to '.length);
    }
    if (line.startsWith('copy to ')) {
      return line.slice('copy to '.length);
    }
    if (line.startsWith('+++ b/')) {
      plusPath = line.slice('+++ b/'.length);
    } else if (line.startsWith('--- a/')) {
      minusPath = line.slice('--- a/'.length);
    } else if (line.startsWith('diff --git a/')) {
      const marker = ' b/';
      const idx = line.lastIndexOf(marker);
      if (idx > 'diff --git a/'.length) {
        headerPath = line.slice(idx + marker.length);
      }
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
    ...process.env,
    GIT_INDEX_FILE: info.indexFile,
    GIT_OBJECT_DIRECTORY: info.objectsDir,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: info.commonObjectsDir,
    GIT_WORK_TREE: info.realTopLevel,
    GIT_DIR: info.realGitDir,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM ?? '1'
  };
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
    const baseProbeEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0'
    };
    const versionRes = await runGit(['--version'], {
      cwd: realWorkspace,
      env: baseProbeEnv,
      timeoutMs,
      signal: options.signal
    });
    if (!parseGitVersionOk(versionRes.stdout)) {
      return createFallbackSession(realWorkspace);
    }

    const revParse = await runGit(
      [
        '-c',
        'core.fsmonitor=false',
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

    await runGit(
      [
        '-c',
        'core.fsmonitor=false',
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

    const beforeWrite = await runGit(['-c', 'core.fsmonitor=false', 'write-tree'], {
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

          rmSync(snapshotEnv.indexFile, { force: true });
          const env = buildIsolatedGitEnv(snapshotEnv);
          await runGit(
            [
              '-c',
              'core.fsmonitor=false',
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
          const afterWrite = await runGit(['-c', 'core.fsmonitor=false', 'write-tree'], {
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

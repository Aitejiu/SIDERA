import { createHash } from 'node:crypto';
import { constants, realpathSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { isUtf8 } from 'node:buffer';

import { ChatModuleError, type ChatProjectRefRequest } from './contracts.js';
import type { ChatProjectRefRow } from './store.js';

export const MAX_PROJECT_REFS = 20;
export const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
export const MAX_SELECTED_BYTES = 256 * 1024;
export const MAX_PROMPT_UNITS = 100_000;

const MAX_RELATIVE_PATH = 1024;

/** Darwin's O_NOFOLLOW_ANY; Node does not export a named constant for it. */
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;

interface ProjectSelection {
  readonly relativePath: string;
  readonly lineStart?: number;
  readonly lineEnd?: number;
}

function reject(reasonCode: string, message: string): never {
  throw new ChatModuleError('invalid_request', message, reasonCode);
}

function relativePath(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_RELATIVE_PATH) {
    reject('project_ref_invalid', "'projectRefs.relativePath' must be a non-empty relative path.");
  }
  if (value.includes('\0') || value.includes('\\') || path.posix.isAbsolute(value)) {
    reject('project_ref_invalid', "'projectRefs.relativePath' must be a relative POSIX path.");
  }
  if (
    value === '.' ||
    value === '..' ||
    value !== path.posix.normalize(value) ||
    value.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    reject('project_ref_invalid', "'projectRefs.relativePath' must stay below the project root.");
  }
  return value;
}

function lineNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    reject('project_ref_invalid', `'projectRefs.${field}' must be a positive integer.`);
  }
  return value;
}

/**
 * Validate only the caller-provided ordered selection. This runs before any
 * duplicate lookup or file read, so a malformed or over-limit list never
 * touches the filesystem.
 */
export function normalizeProjectRefs(value: unknown): readonly ProjectSelection[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    reject('project_ref_invalid', "'projectRefs' must be an array.");
  }
  if (value.length > MAX_PROJECT_REFS) {
    reject(
      'project_ref_invalid',
      `'projectRefs' must contain at most ${MAX_PROJECT_REFS} entries.`
    );
  }
  return value.map((entry) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      reject('project_ref_invalid', 'Each project reference must be an object.');
    }
    const raw = entry as Record<string, unknown>;
    for (const key of Object.keys(raw)) {
      if (key !== 'relativePath' && key !== 'lineStart' && key !== 'lineEnd') {
        reject('project_ref_invalid', `Unknown project reference field '${key}'.`);
      }
    }
    const selectedPath = relativePath(raw.relativePath);
    const hasStart = raw.lineStart !== undefined;
    const hasEnd = raw.lineEnd !== undefined;
    if (hasStart !== hasEnd) {
      reject(
        'project_ref_invalid',
        "'projectRefs.lineStart' and 'lineEnd' must be provided together."
      );
    }
    if (!hasStart) return { relativePath: selectedPath };
    const lineStart = lineNumber(raw.lineStart, 'lineStart');
    const lineEnd = lineNumber(raw.lineEnd, 'lineEnd');
    if (lineStart > lineEnd) {
      reject('project_ref_invalid', "'projectRefs.lineStart' must not exceed 'lineEnd'.");
    }
    return { relativePath: selectedPath, lineStart, lineEnd };
  });
}

function isWithin(root: string, child: string): boolean {
  const relative = path.relative(root, child);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function canonicalDirectory(value: string): string | undefined {
  try {
    const resolved = realpathSync(value);
    return statSync(resolved).isDirectory() ? resolved : undefined;
  } catch {
    return undefined;
  }
}

export interface AuthorizedProjectDirectory {
  readonly directory: string;
  readonly rootDirectory: string;
}

/**
 * The chat directory only narrows an explicitly authorized root. A chat that
 * was merely created with an arbitrary absolute directory does not gain read
 * access, and an unreadable or removed directory never becomes a root.
 */
export function authorizedProjectDirectory(
  chatDirectory: string | undefined,
  defaultWorkspaceDirectory: string,
  projectRoots: readonly string[]
): AuthorizedProjectDirectory | undefined {
  const effective = chatDirectory ?? defaultWorkspaceDirectory;
  const directory = canonicalDirectory(effective);
  if (directory === undefined) return undefined;
  for (const candidate of [defaultWorkspaceDirectory, ...projectRoots]) {
    const root = canonicalDirectory(candidate);
    if (root !== undefined && isWithin(root, directory)) {
      return { directory, rootDirectory: root };
    }
  }
  return undefined;
}

interface FileContent {
  readonly bytes: Buffer;
  readonly lineSpans: readonly { readonly start: number; readonly end: number }[];
}

function lineSpans(bytes: Buffer): readonly { readonly start: number; readonly end: number }[] {
  const spans: { start: number; end: number }[] = [];
  let start = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] === 0x0a) {
      spans.push({ start, end: index + 1 });
      start = index + 1;
    }
  }
  if (start < bytes.length) spans.push({ start, end: bytes.length });
  return spans;
}

async function readProjectFile(directory: string, relative: string): Promise<FileContent> {
  const target = path.join(directory, relative);
  if (!isWithin(directory, target)) {
    reject('project_ref_invalid', "'projectRefs.relativePath' must stay below the project root.");
  }
  const darwin = process.platform === 'darwin';
  let nativePath = target;
  if (!darwin) {
    // Conservative portability fallback: resolve the target and verify the
    // canonical location before opening the final component without following
    // a link. Darwin uses O_NOFOLLOW_ANY below, which rejects every component.
    try {
      nativePath = realpathSync(target);
    } catch {
      reject('project_ref_unavailable', 'The selected project file is not readable.');
    }
    if (!isWithin(directory, nativePath)) {
      reject('project_ref_unavailable', 'The selected project file is not readable.');
    }
  }
  let handle;
  try {
    // O_NONBLOCK keeps a FIFO or another non-regular entry from blocking this
    // single open; fstat below still decides regular-file eligibility on the
    // same descriptor before any read.
    handle = await open(
      nativePath,
      constants.O_RDONLY |
        constants.O_NONBLOCK |
        (darwin ? DARWIN_O_NOFOLLOW_ANY : constants.O_NOFOLLOW)
    );
  } catch {
    reject('project_ref_unavailable', 'The selected project file is not readable.');
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      reject('project_ref_unavailable', 'The selected project entry is not a regular file.');
    }
    if (stat.size > MAX_SOURCE_BYTES) {
      reject(
        'project_ref_too_large',
        `Each project file must be at most ${MAX_SOURCE_BYTES} bytes.`
      );
    }
    const buffer = Buffer.alloc(stat.size + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > stat.size) {
      reject('project_ref_changed', 'The selected project file changed while it was read.');
    }
    const bytes = buffer.subarray(0, total);
    if (bytes.includes(0) || !isUtf8(bytes)) {
      reject('project_ref_binary', 'The selected project file is not UTF-8 text.');
    }
    return { bytes, lineSpans: lineSpans(bytes) };
  } finally {
    await handle.close();
  }
}

function selectBytes(content: FileContent, selection: ProjectSelection): Buffer {
  if (selection.lineStart === undefined) return content.bytes;
  if (selection.lineEnd! > content.lineSpans.length) {
    reject('project_ref_line_out_of_range', 'The selected line range is outside the file.');
  }
  const start = content.lineSpans[selection.lineStart - 1]!.start;
  const end = content.lineSpans[selection.lineEnd! - 1]!.end;
  return content.bytes.subarray(start, end);
}

/**
 * Read each selection as UTF-8 text. Every selected source file is read once,
 * and the exact selected byte slice is stored with its digest. No truncation:
 * over-limit or non-text input rejects the whole request before persistence.
 */
export async function resolveProjectRefs(
  directory: string,
  rootDirectory: string,
  selections: readonly ProjectSelection[],
  observedAt: string
): Promise<readonly ChatProjectRefRow[]> {
  const refs: ChatProjectRefRow[] = [];
  let total = 0;
  for (const selection of selections) {
    const content = await readProjectFile(directory, selection.relativePath);
    const selected = selectBytes(content, selection);
    total += selected.length;
    if (total > MAX_SELECTED_BYTES) {
      reject(
        'project_ref_total_too_large',
        `Selected project text must total at most ${MAX_SELECTED_BYTES} bytes.`
      );
    }
    refs.push({
      relativePath: selection.relativePath,
      ...(selection.lineStart === undefined
        ? {}
        : { lineStart: selection.lineStart, lineEnd: selection.lineEnd }),
      rootDirectory,
      snapshotText: selected.toString('utf8'),
      snapshotBytes: selected.length,
      snapshotSha256: createHash('sha256').update(selected).digest('hex'),
      observedAt
    });
  }
  return refs;
}

function refBlock(ref: ChatProjectRefRow): string {
  const lines =
    ref.lineStart === undefined ? 'all' : `${ref.lineStart}-${ref.lineEnd}`;
  const header = `[project-ref path=${JSON.stringify(ref.relativePath)} lines="${lines}" sha256="${ref.snapshotSha256}" snapshot="submit-time"]`;
  return `${header}\n${ref.snapshotText}${ref.snapshotText.endsWith('\n') ? '' : '\n'}[/project-ref]`;
}

/**
 * Assemble the exact text handed to the Runtime. The user's message stays a
 * separate field in storage/UI; selected project text is clearly marked as the
 * snapshot taken at submit time.
 */
export function composePrompt(text: string, refs: readonly ChatProjectRefRow[]): string {
  if (refs.length === 0) return text;
  const blocks = refs.map(refBlock).join('\n\n');
  return text.trim() === '' ? blocks : `${text}\n\n${blocks}`;
}

/** Runtime accepts at most 100000 UTF-16 code units; never truncate. */
export function assertPromptBudget(text: string, refs: readonly ChatProjectRefRow[]): void {
  if (refs.length === 0) return;
  if (composePrompt(text, refs).length > MAX_PROMPT_UNITS) {
    reject(
      'prompt_too_large',
      `The message plus selected project text must be at most ${MAX_PROMPT_UNITS} UTF-16 code units.`
    );
  }
}

export function selectionOf(ref: ChatProjectRefRow): ProjectSelection {
  return {
    relativePath: ref.relativePath,
    ...(ref.lineStart === undefined ? {} : { lineStart: ref.lineStart, lineEnd: ref.lineEnd })
  };
}

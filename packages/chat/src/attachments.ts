import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, rm, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { isUtf8 } from 'node:buffer';

import { ChatModuleError } from './contracts.js';
import { composePrompt } from './projectRefs.js';
import type {
  ChatAttachmentRow,
  ChatInputAttachmentRow,
  ChatProjectRefRow
} from './store.js';

export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
export const MAX_INPUT_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_TEXT_BYTES = 256 * 1024;
export const MAX_INPUT_IMAGE_BYTES = 8 * 1024 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MIME = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?:\s*;\s*charset=utf-8)?$/i;

export function normalizeAttachmentIds(value: unknown): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new ChatModuleError('invalid_request', "'attachmentIds' must be an array.", 'attachment_invalid');
  }
  if (value.length > MAX_INPUT_ATTACHMENTS) {
    throw new ChatModuleError(
      'invalid_request',
      `An input may reference at most ${MAX_INPUT_ATTACHMENTS} attachments.`,
      'attachment_too_many'
    );
  }
  const seen = new Set<string>();
  return value.map((entry) => {
    if (typeof entry !== 'string' || !UUID.test(entry)) {
      throw new ChatModuleError(
        'invalid_request',
        "'attachmentIds' must contain UUIDs.",
        'attachment_invalid'
      );
    }
    if (seen.has(entry)) {
      throw new ChatModuleError(
        'invalid_request',
        "'attachmentIds' must not repeat an attachment.",
        'attachment_invalid'
      );
    }
    seen.add(entry);
    return entry;
  });
}

export function attachmentFilename(value: string): string {
  const filename = value.trim();
  if (
    filename === '' ||
    filename.length > 255 ||
    filename.includes('\0') ||
    filename.includes('/') ||
    filename.includes('\\')
  ) {
    throw new ChatModuleError(
      'invalid_request',
      "'X-Filename' must be a plain display filename.",
      'attachment_filename_invalid'
    );
  }
  return filename;
}

export function attachmentContentType(value: string): string {
  if (value.length > 128 || !MIME.test(value)) {
    throw new ChatModuleError(
      'invalid_request',
      'Attachment content type is not supported.',
      'attachment_type_invalid'
    );
  }
  return value;
}

export function textAttachmentContentType(filename: string): string | undefined {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.txt')) return 'text/plain; charset=utf-8';
  if (lower.endsWith('.md')) return 'text/markdown; charset=utf-8';
  return undefined;
}

export function contentTypeForFilename(filename: string): string {
  const text = textAttachmentContentType(filename);
  if (text !== undefined) return text;
  return filename.toLowerCase().endsWith('.png') ? 'image/png' : 'application/octet-stream';
}

export function isTextAttachment(row: ChatAttachmentRow): boolean {
  const expected = textAttachmentContentType(row.filename);
  return expected !== undefined && row.contentType === expected;
}

export function isImageAttachment(row: ChatAttachmentRow): boolean {
  return row.contentType === 'image/png' && row.filename.toLowerCase().endsWith('.png');
}

export function attachmentPath(root: string, chatId: string, attachmentId: string): string {
  return path.join(root, chatId, attachmentId);
}

export interface ReceivedAttachment {
  readonly tempPath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

/**
 * Stream one upload into an owned temporary file while counting and hashing.
 * The temporary file is never publishable; callers rename it only after the
 * complete digest and size are known.
 */
export async function receiveAttachment(
  root: string,
  body: AsyncIterable<Uint8Array>
): Promise<ReceivedAttachment> {
  const tempDirectory = path.join(root, 'tmp');
  await mkdir(tempDirectory, { recursive: true, mode: 0o700 });
  const tempPath = path.join(tempDirectory, `${randomUUID()}.part`);
  const handle = await open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  const hash = createHash('sha256');
  let sizeBytes = 0;
  try {
    for await (const chunk of body) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      sizeBytes += bytes.length;
      if (sizeBytes > MAX_ATTACHMENT_BYTES) {
        throw new ChatModuleError(
          'invalid_request',
          `An attachment must be at most ${MAX_ATTACHMENT_BYTES} bytes.`,
          'attachment_too_large'
        );
      }
      hash.update(bytes);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset);
        if (bytesWritten <= 0) {
          throw new ChatModuleError(
            'invalid_request',
            'The attachment stream ended unexpectedly.',
            'attachment_unavailable'
          );
        }
        offset += bytesWritten;
      }
    }
    await handle.sync();
    return { tempPath, sizeBytes, sha256: hash.digest('hex') };
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(tempPath).catch(() => undefined);
    throw error;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function publishAttachment(
  root: string,
  chatId: string,
  attachmentId: string,
  tempPath: string
): Promise<void> {
  const directory = path.join(root, chatId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const finalPath = attachmentPath(root, chatId, attachmentId);
  try {
    await stat(finalPath);
    throw new ChatModuleError(
      'input_conflict',
      'The attachment id already exists.',
      'attachment_conflict'
    );
  } catch (error) {
    if (error instanceof ChatModuleError) throw error;
  }
  await rename(tempPath, finalPath);
}

export async function removeAttachmentFile(
  root: string,
  chatId: string,
  attachmentId: string
): Promise<void> {
  await unlink(attachmentPath(root, chatId, attachmentId)).catch(() => undefined);
}

/** Best-effort removal of one chat's own attachment directory after deletion. */
export async function removeAttachmentDirectory(root: string, chatId: string): Promise<void> {
  await rm(path.join(root, chatId), { recursive: true, force: true }).catch(() => undefined);
}

export async function removeTempFile(tempPath: string): Promise<void> {
  await unlink(tempPath).catch(() => undefined);
}

/**
 * Read one immutable attachment through a single regular-file descriptor,
 * verifying the metadata size and SHA before any content is accepted. The
 * caller supplies the already-authorized total budget for this read.
 */
async function readAttachmentBytes(
  root: string,
  attachment: ChatAttachmentRow,
  maxBytes: number,
  tooLargeReason: string
): Promise<Buffer> {
  if (attachment.sizeBytes > maxBytes) {
    throw new ChatModuleError(
      'invalid_request',
      'Selected attachment content exceeds its dispatch budget.',
      tooLargeReason
    );
  }
  const filePath = attachmentPath(root, attachment.chatId, attachment.attachmentId);
  let handle;
  try {
    handle = await open(
      filePath,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW
    );
  } catch {
    throw new ChatModuleError(
      'invalid_request',
      `Attachment '${attachment.filename}' is no longer available.`,
      'attachment_unavailable'
    );
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size !== attachment.sizeBytes) {
      throw new ChatModuleError(
        'invalid_request',
        `Attachment '${attachment.filename}' changed after upload.`,
        'attachment_unavailable'
      );
    }
    const buffer = Buffer.alloc(stats.size + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total !== stats.size) {
      throw new ChatModuleError(
        'invalid_request',
        `Attachment '${attachment.filename}' changed after upload.`,
        'attachment_unavailable'
      );
    }
    const bytes = buffer.subarray(0, total);
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== attachment.sha256) {
      throw new ChatModuleError(
        'invalid_request',
        `Attachment '${attachment.filename}' changed after upload.`,
        'attachment_unavailable'
      );
    }
    return bytes;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Read the exact full text, rejecting binary or over-budget content. */
export async function readAttachmentText(
  root: string,
  attachment: ChatAttachmentRow,
  remainingBytes: number
): Promise<ChatInputAttachmentRow> {
  if (!isTextAttachment(attachment)) {
    throw new ChatModuleError(
      'invalid_request',
      `Attachment '${attachment.filename}' is not a supported UTF-8 text file.`,
      'attachment_unsupported'
    );
  }
  const bytes = await readAttachmentBytes(
    root,
    attachment,
    remainingBytes,
    'attachment_total_too_large'
  );
  if (bytes.includes(0) || !isUtf8(bytes)) {
    throw new ChatModuleError(
      'invalid_request',
      `Attachment '${attachment.filename}' is not valid UTF-8 text.`,
      'attachment_unsupported'
    );
  }
  return { ...attachment, snapshotText: bytes.toString('utf8') };
}

export async function readAttachmentImage(
  root: string,
  attachment: ChatAttachmentRow,
  remainingBytes: number
): Promise<Buffer> {
  if (!isImageAttachment(attachment)) {
    throw new ChatModuleError(
      'invalid_request',
      `Attachment '${attachment.filename}' is not a supported PNG image.`,
      'attachment_unsupported'
    );
  }
  const bytes = await readAttachmentBytes(
    root,
    attachment,
    Math.min(remainingBytes, MAX_INPUT_IMAGE_BYTES),
    'attachment_image_too_large'
  );
  if (
    bytes.length < 8 ||
    !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
  ) {
    throw new ChatModuleError(
      'invalid_request',
      `Attachment '${attachment.filename}' is not a PNG image.`,
      'attachment_unsupported'
    );
  }
  return bytes;
}

export function attachmentBlock(attachment: ChatInputAttachmentRow): string {
  const header = `[attachment id=${JSON.stringify(attachment.attachmentId)} filename=${JSON.stringify(attachment.filename)} contentType=${JSON.stringify(attachment.contentType)} sha256="${attachment.sha256}" bytes="${attachment.sizeBytes}" snapshot="submit-time"]`;
  return `${header}\n${attachment.snapshotText}${attachment.snapshotText.endsWith('\n') ? '' : '\n'}[/attachment]`;
}

export function composeInputPrompt(
  text: string,
  refs: readonly ChatProjectRefRow[],
  attachments: readonly ChatInputAttachmentRow[]
): string {
  if (attachments.length === 0) return composePrompt(text, refs);
  const project = composePrompt(text, refs);
  const blocks = attachments
    .filter((attachment) => isTextAttachment(attachment))
    .map(attachmentBlock)
    .join('\n\n');
  if (blocks === '') return project;
  return project.trim() === '' ? blocks : `${project}\n\n${blocks}`;
}

export function assertInputBudgets(
  text: string,
  refs: readonly ChatProjectRefRow[],
  attachments: readonly ChatInputAttachmentRow[]
): void {
  const selectedBytes =
    refs.reduce((total, ref) => total + ref.snapshotBytes, 0) +
    attachments.reduce(
      (total, attachment) => total + Buffer.byteLength(attachment.snapshotText, 'utf8'),
      0
    );
  if (selectedBytes > MAX_ATTACHMENT_TEXT_BYTES) {
    throw new ChatModuleError(
      'invalid_request',
      'Selected project and attachment text exceeds the 256 KiB limit.',
      'attachment_total_too_large'
    );
  }
  if (composeInputPrompt(text, refs, attachments).length > 100_000) {
    throw new ChatModuleError(
      'invalid_request',
      'The message plus selected content must be at most 100000 UTF-16 code units.',
      'prompt_too_large'
    );
  }
}

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isUtf8 } from 'node:buffer';
import {
  AgentValidationError,
  type AgentPlugin,
  type PromptEnvelope
} from '../../contracts/index.js';

export interface AttachmentsPluginOptions {
  readonly parseInlineRefs?: boolean;
  readonly maxImageBytes?: number;
  readonly maxTextBytes?: number;
  readonly maxTotalTextBytes?: number;
}

const DEFAULT_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_TEXT_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_TEXT_BYTES = 256 * 1024;
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

function safeOpenFlags(): number {
  const noFollow =
    process.platform === 'darwin'
      ? DARWIN_O_NOFOLLOW_ANY
      : (fs.constants.O_NOFOLLOW ?? 0);
  return fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | noFollow;
}

function readRegularFileSafe(
  targetPath: string,
  maxBytes: number,
  label: string
): Buffer {
  let fd: number;
  try {
    fd = fs.openSync(targetPath, safeOpenFlags());
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new AgentValidationError(
      `Cannot open ${label} "${targetPath}" safely${code ? ` (${code})` : ''}`,
      { cause: err }
    );
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new AgentValidationError(`${label} must be a regular file: ${targetPath}`);
    }
    if (stat.size > maxBytes) {
      throw new AgentValidationError(`${label} exceeds ${maxBytes} bytes: ${targetPath}`);
    }
    const buffer = fs.readFileSync(fd);
    if (buffer.length > maxBytes) {
      throw new AgentValidationError(`${label} exceeds ${maxBytes} bytes: ${targetPath}`);
    }
    return buffer;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close errors.
    }
  }
}

function detectImageMediaType(buffer: Buffer): string | null {
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return 'image/png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (buffer.length >= 6) {
    const signature = buffer.subarray(0, 6).toString('ascii');
    if (signature === 'GIF87a' || signature === 'GIF89a') {
      return 'image/gif';
    }
  }
  return null;
}

function parseLineRange(
  linesSpec: string | undefined,
  lineCount: number
): { readonly start: number; readonly end: number; readonly label: string } {
  if (linesSpec === undefined) {
    return { start: 1, end: lineCount, label: `1-${lineCount}` };
  }
  const trimmed = linesSpec.trim();
  const match = /^L?(\d+)(?:\s*-\s*L?(\d+))?$/i.exec(trimmed);
  if (!match?.[1]) {
    throw new AgentValidationError(`Invalid line range: ${JSON.stringify(linesSpec)}`);
  }
  const start = Number.parseInt(match[1], 10);
  const end = match[2] ? Number.parseInt(match[2], 10) : start;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
    throw new AgentValidationError(`Invalid line range: ${JSON.stringify(linesSpec)}`);
  }
  return { start, end, label: match[2] ? `${start}-${end}` : String(start) };
}

function isWithinDirectory(realCwd: string, targetPath: string): boolean {
  const relative = path.relative(realCwd, targetPath);
  return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function resolveSafeTargetPath(rawPath: string, realCwd: string): string {
  const resolved = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(realCwd, rawPath);
  try {
    const parentReal = fs.realpathSync(path.dirname(resolved));
    return path.join(parentReal, path.basename(resolved));
  } catch (err) {
    throw new AgentValidationError(`Cannot resolve path "${rawPath}"`, { cause: err });
  }
}

function buildProjectRefBlock(
  targetPath: string,
  realCwd: string,
  linesSpec: string | undefined,
  maxTextBytes: number,
  maxTotalTextBytes: number,
  budget: { total: number }
): string {
  if (!isWithinDirectory(realCwd, targetPath)) {
    throw new AgentValidationError(
      `Project file reference escapes session cwd: ${JSON.stringify(targetPath)}`
    );
  }
  const buffer = readRegularFileSafe(targetPath, maxTextBytes, 'Project file');
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(targetPath);
  } catch (err) {
    throw new AgentValidationError(`Project file could not be resolved: ${targetPath}`, {
      cause: err
    });
  }
  if (!isWithinDirectory(realCwd, realTarget)) {
    throw new AgentValidationError(
      `Project file reference resolves outside session cwd: ${JSON.stringify(targetPath)}`
    );
  }
  if (!isUtf8(buffer)) {
    throw new AgentValidationError(`Project file is not valid UTF-8: ${targetPath}`);
  }
  const text = buffer.toString('utf8');
  if (text.includes('\0')) {
    throw new AgentValidationError(`Project file contains NUL bytes: ${targetPath}`);
  }
  const allLines = text.split(/\r?\n/);
  const range = parseLineRange(linesSpec, allLines.length);
  const slice = allLines.slice(range.start - 1, range.end).join('\n');
  const sliceBytes = Buffer.byteLength(slice, 'utf8');
  budget.total += sliceBytes;
  if (budget.total > maxTotalTextBytes) {
    throw new AgentValidationError(
      `Attachment text slice budget exceeded (${maxTotalTextBytes} bytes)`
    );
  }
  const sha256 = createHash('sha256').update(slice, 'utf8').digest('hex');
  const relativePosix = path.relative(realCwd, targetPath).split(path.sep).join('/');
  return `[project-ref path=${JSON.stringify(relativePosix)} lines="${range.label}" sha256="${sha256}" snapshot="submit-time"]\n${slice}\n[/project-ref]`;
}

export function createAttachmentsPlugin(
  options: AttachmentsPluginOptions = {}
): AgentPlugin {
  const maxImageBytes = options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const maxTextBytes = options.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES;
  const maxTotalTextBytes = options.maxTotalTextBytes ?? DEFAULT_MAX_TOTAL_TEXT_BYTES;

  return {
    id: 'attachments',

    onBeforePrompt(ctx): PromptEnvelope | void {
      let realCwd: string;
      try {
        realCwd = fs.realpathSync(ctx.cwd);
      } catch (err) {
        throw new AgentValidationError(`Session cwd does not exist: ${ctx.cwd}`, { cause: err });
      }
      const budget = { total: 0 };
      const addedImages: Array<{ readonly path: string; readonly mediaType?: string }> = [];
      const supportsNativeImages =
        ctx.runtimeSession.capabilities?.images !== false &&
        ctx.runtimeCapabilities?.images !== false;
      let outgoingText = ctx.outgoingText;
      let changed = false;
      const appendBlock = (block: string): void => {
        outgoingText = outgoingText.length > 0 ? `${outgoingText}\n\n${block}` : block;
        changed = true;
      };

      for (const attachment of ctx.attachments ?? []) {
        if (!attachment || typeof attachment.path !== 'string' || attachment.path.trim().length === 0) {
          throw new AgentValidationError('Attachment path must be a non-empty string');
        }
        const extension = path.extname(attachment.path).toLowerCase();
        const isImage =
          attachment.kind === 'image' ||
          (attachment.kind !== 'text' && IMAGE_EXTENSIONS.has(extension));
        if (isImage) {
          const resolvedPath = resolveSafeTargetPath(attachment.path, realCwd);
          const buffer = readRegularFileSafe(resolvedPath, maxImageBytes, 'Image attachment');
          const mediaType = detectImageMediaType(buffer);
          if (!mediaType) {
            throw new AgentValidationError(
              `Invalid or unsupported image attachment: ${attachment.path}`
            );
          }
          if (supportsNativeImages) {
            addedImages.push({ path: resolvedPath, mediaType });
          } else {
            appendBlock(
              `[attached-image path=${JSON.stringify(resolvedPath)} mediaType="${mediaType}" note="target runtime does not support native vision input; inspect via file tools if needed"]`
            );
          }
          continue;
        }
        const targetPath = resolveSafeTargetPath(attachment.path, realCwd);
        appendBlock(
          buildProjectRefBlock(
            targetPath,
            realCwd,
            attachment.lines,
            maxTextBytes,
            maxTotalTextBytes,
            budget
          )
        );
      }

      if (options.parseInlineRefs === true) {
        const inlineRegex = /@([^\s#]+)#L(\d+)(?:-L?(\d+))?/g;
        const seen = new Set<string>();
        let match: RegExpExecArray | null;
        while ((match = inlineRegex.exec(ctx.cleanUserText)) !== null) {
          const rawPath = match[1];
          const start = match[2];
          if (!rawPath || !start) continue;
          const end = match[3];
          const linesSpec = end ? `${start}-${end}` : start;
          const key = `${rawPath}#${linesSpec}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const targetPath = resolveSafeTargetPath(rawPath, realCwd);
          appendBlock(
            buildProjectRefBlock(
              targetPath,
              realCwd,
              linesSpec,
              maxTextBytes,
              maxTotalTextBytes,
              budget
            )
          );
        }
      }

      if (!changed && addedImages.length === 0) return;
      const images = [...ctx.images, ...addedImages];
      return {
        text: outgoingText,
        ...(images.length > 0 ? { images } : {})
      };
    }
  };
}

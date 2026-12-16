import path from 'node:path';
import { Readable } from 'node:stream';
import {
  brotliCompress,
  constants as zlibConstants,
  createBrotliCompress,
  createGzip,
  gzip
} from 'node:zlib';

import type { FastifyInstance, FastifyReply } from 'fastify';

export type SupportedEncoding = 'br' | 'gzip';

export const COMPRESSION_MIN_BYTES = 1024;
export const BROTLI_QUALITY = 4;
export const GZIP_LEVEL = 6;
export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
export const NO_CACHE_CONTROL = 'no-cache';
export const DEFAULT_STATIC_CACHE_CONTROL = 'public, max-age=0';

const FINGERPRINTED_ASSET_RE = /-[A-Za-z0-9_-]{6,}\.[a-z0-9]+$/i;
const NO_TRANSFORM_RE = /(?:^|,)\s*no-transform(?:\s*,|\s*=|\s*$)/i;
const DECIMAL_DIGITS_RE = /^\d+$/;
const NO_BODY_STATUS_CODES = new Set([204, 205, 206, 304]);

const EXACT_COMPRESSIBLE_TYPES = new Set([
  'application/json',
  'application/javascript',
  'application/x-javascript',
  'application/ecmascript',
  'image/svg+xml',
  'application/xml'
]);

const NO_CACHE_STATIC_FILES = new Set(['index.html', 'sw.js', 'manifest.webmanifest']);

/**
 * Negotiates `br` (preferred on equal quality) or `gzip` from an RFC 9110
 * `Accept-Encoding` header. Invalid or omitted `q` defaults to `1`; `q <= 0`
 * (including `*;q=0`) rejects the encoding.
 */
export function negotiateEncoding(
  header: string | readonly string[] | undefined
): SupportedEncoding | null {
  if (header === undefined) return null;
  const raw = typeof header === 'string' ? header : header.join(',');
  if (raw.trim() === '') return null;

  const weights = new Map<string, number>();
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (trimmed === '') continue;
    const segments = trimmed.split(';');
    const coding = segments[0]?.trim().toLowerCase() ?? '';
    if (coding === '') continue;

    let q = 1;
    for (let i = 1; i < segments.length; i += 1) {
      const param = segments[i];
      if (param === undefined) continue;
      const eqIndex = param.indexOf('=');
      if (eqIndex === -1) continue;
      const key = param.slice(0, eqIndex).trim().toLowerCase();
      if (key !== 'q') continue;
      const value = param.slice(eqIndex + 1).trim();
      const parsed = value === '' ? Number.NaN : Number(value);
      q = Number.isFinite(parsed) ? (parsed <= 0 ? 0 : Math.min(1, parsed)) : 1;
    }
    weights.set(coding, q);
  }

  const wildcard = weights.get('*');
  const weightOf = (encoding: SupportedEncoding): number => {
    const explicit = weights.get(encoding);
    if (explicit !== undefined) return explicit;
    return wildcard ?? 0;
  };

  const brWeight = weightOf('br');
  const gzipWeight = weightOf('gzip');
  if (brWeight <= 0 && gzipWeight <= 0) return null;
  return brWeight >= gzipWeight ? 'br' : 'gzip';
}

export function isCompressibleContentType(
  contentType: string | number | readonly string[] | undefined
): boolean {
  const first = Array.isArray(contentType) ? contentType[0] : contentType;
  if (typeof first !== 'string') return false;
  const mediaType = first.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (mediaType === '' || mediaType === 'text/event-stream') return false;
  if (mediaType.startsWith('text/')) return true;
  if (EXACT_COMPRESSIBLE_TYPES.has(mediaType)) return true;
  return mediaType.endsWith('+json') || mediaType.endsWith('+xml');
}

function hasNoTransformDirective(
  cacheControl: string | number | readonly string[] | undefined
): boolean {
  if (cacheControl === undefined) return false;
  const value = Array.isArray(cacheControl) ? cacheControl.join(', ') : String(cacheControl);
  return NO_TRANSFORM_RE.test(value);
}

function appendVaryAcceptEncoding(reply: FastifyReply): void {
  const existing = reply.getHeader('vary');
  if (existing === undefined) {
    reply.header('vary', 'Accept-Encoding');
    return;
  }
  const values = (Array.isArray(existing) ? existing : [String(existing)])
    .flatMap((entry) => entry.split(','))
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  if (values.some((entry) => entry === '*' || entry.toLowerCase() === 'accept-encoding')) {
    return;
  }
  reply.header('vary', [...values, 'Accept-Encoding'].join(', '));
}

export function toWeakEncodedEtag(etag: string, encoding: SupportedEncoding): string {
  const trimmed = etag.trim();
  const body = trimmed.startsWith('W/') ? trimmed.slice(2) : trimmed;
  const suffix = `-${encoding}`;
  if (body.length >= 2 && body.startsWith('"') && body.endsWith('"')) {
    const inner = body.slice(1, -1);
    return inner.endsWith(suffix) ? `W/"${inner}"` : `W/"${inner}${suffix}"`;
  }
  const sanitized = body.replaceAll('"', '');
  return sanitized.endsWith(suffix) ? `W/"${sanitized}"` : `W/"${sanitized}${suffix}"`;
}

function applyCompressedHeaders(
  reply: FastifyReply,
  encoding: SupportedEncoding,
  compressedByteLength?: number
): void {
  reply.header('content-encoding', encoding);
  if (compressedByteLength === undefined) {
    reply.removeHeader('content-length');
  } else {
    reply.header('content-length', String(compressedByteLength));
  }
  reply.removeHeader('accept-ranges');
  const etag = reply.getHeader('etag');
  if (typeof etag === 'string' && etag.trim() !== '') {
    reply.header('etag', toWeakEncodedEtag(etag, encoding));
  }
}

function parseContentLength(
  header: string | number | readonly string[] | undefined
): number | undefined {
  if (typeof header === 'number') {
    return Number.isFinite(header) && header >= 0 ? header : undefined;
  }
  if (typeof header === 'string') {
    const trimmed = header.trim();
    if (DECIMAL_DIGITS_RE.test(trimmed)) {
      const parsed = Number(trimmed);
      return Number.isFinite(parsed) ? parsed : undefined;
    }
  }
  return undefined;
}

function wrapReadableStream(source: Readable, encoding: SupportedEncoding): Readable {
  const compressor =
    encoding === 'br'
      ? createBrotliCompress({
          params: { [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY }
        })
      : createGzip({ level: GZIP_LEVEL });

  const onSourceError = (error: Error): void => {
    if (!compressor.destroyed) {
      compressor.destroy(error);
    }
  };
  const onCompressorClose = (): void => {
    source.unpipe(compressor);
    if (source.readableEnded) {
      source.off('error', onSourceError);
    } else if (!source.destroyed) {
      source.destroy();
    }
  };

  source.once('error', onSourceError);
  compressor.once('close', onCompressorClose);
  source.pipe(compressor);
  return compressor;
}

/**
 * Resolves the `Cache-Control` header value for a static web asset served from
 * `rootDir`: Vite-fingerprinted `/assets/*` bundles are cached immutably, while
 * `index.html`, `sw.js`, and `manifest.webmanifest` always revalidate.
 */
export function resolveStaticCacheControl(rootDir: string, filePath: string): string {
  const relative = path
    .relative(path.resolve(rootDir), path.resolve(filePath))
    .split(path.sep)
    .join('/');
  if (NO_CACHE_STATIC_FILES.has(relative)) {
    return NO_CACHE_CONTROL;
  }
  if (relative.startsWith('assets/') && FINGERPRINTED_ASSET_RE.test(path.posix.basename(relative))) {
    return IMMUTABLE_CACHE_CONTROL;
  }
  return DEFAULT_STATIC_CACHE_CONTROL;
}

/**
 * Registers a zero-dependency `onSend` HTTP compression hook using Node's
 * asynchronous `node:zlib` Brotli and Gzip APIs for both buffered and streamed
 * payloads. Uses Fastify's callback form so passthrough and `Readable` wrapping
 * complete synchronously without an extra microtask before Fastify binds stream
 * error/close observers, while buffered compression runs asynchronously off the
 * event loop.
 */
export function registerHttpCompression(app: FastifyInstance): void {
  app.addHook('onSend', (request, reply, payload, done) => {
    if (payload === null || payload === undefined) {
      done(null, payload);
      return;
    }

    if (
      request.method === 'HEAD' ||
      reply.statusCode < 200 ||
      NO_BODY_STATUS_CODES.has(reply.statusCode)
    ) {
      done(null, payload);
      return;
    }

    if (
      (request.headers.range !== undefined && request.headers.range !== '') ||
      reply.getHeader('content-range') !== undefined ||
      reply.getHeader('content-encoding') !== undefined ||
      hasNoTransformDirective(reply.getHeader('cache-control'))
    ) {
      done(null, payload);
      return;
    }

    if (!isCompressibleContentType(reply.getHeader('content-type'))) {
      done(null, payload);
      return;
    }

    appendVaryAcceptEncoding(reply);

    const encoding = negotiateEncoding(request.headers['accept-encoding']);
    if (encoding === null) {
      done(null, payload);
      return;
    }

    if (typeof payload === 'string' || Buffer.isBuffer(payload) || payload instanceof Uint8Array) {
      const input =
        typeof payload === 'string'
          ? Buffer.from(payload)
          : Buffer.isBuffer(payload)
            ? payload
            : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
      if (input.byteLength < COMPRESSION_MIN_BYTES) {
        done(null, payload);
        return;
      }

      const onCompressed = (error: Error | null, compressed: Buffer): void => {
        if (error !== null) {
          done(error);
          return;
        }
        if (compressed.byteLength >= input.byteLength) {
          done(null, payload);
          return;
        }
        applyCompressedHeaders(reply, encoding, compressed.byteLength);
        done(null, compressed);
      };

      if (encoding === 'br') {
        brotliCompress(
          input,
          { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY } },
          onCompressed
        );
      } else {
        gzip(input, { level: GZIP_LEVEL }, onCompressed);
      }
      return;
    }

    if (payload instanceof Readable) {
      if (payload.destroyed) {
        done(null, payload);
        return;
      }
      const knownLength = parseContentLength(reply.getHeader('content-length'));
      if (knownLength !== undefined && knownLength < COMPRESSION_MIN_BYTES) {
        done(null, payload);
        return;
      }
      applyCompressedHeaders(reply, encoding);
      done(null, wrapReadableStream(payload, encoding));
      return;
    }

    done(null, payload);
  });
}

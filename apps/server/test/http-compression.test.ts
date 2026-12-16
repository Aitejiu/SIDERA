import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { createSideraApp, type SideraApp } from '../src/app.js';
import {
  IMMUTABLE_CACHE_CONTROL,
  NO_CACHE_CONTROL,
  isCompressibleContentType,
  negotiateEncoding,
  registerHttpCompression,
  resolveStaticCacheControl,
  toWeakEncodedEtag
} from '../src/http-compression.js';

const directories: string[] = [];
const sideraApps: SideraApp[] = [];
const fastifyApps: FastifyInstance[] = [];

const repoRoot = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const sampleIconBytes = readFileSync(
  path.join(repoRoot, 'ui-redesign', 'public', 'icons', 'icon-192.png')
);

function createTempWebEnv(options?: { largeIndex?: boolean }): {
  dataDir: string;
  webDistDir: string;
  bundleBody: string;
  swBody: string;
  manifestBody: string;
  tinyAssetBody: string;
} {
  const root = mkdtempSync(path.join(os.tmpdir(), 'sidera-http-compression-'));
  directories.push(root);
  const dataDir = path.join(root, 'data');
  const webDistDir = path.join(root, 'web');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(path.join(webDistDir, 'assets'), { recursive: true });
  mkdirSync(path.join(webDistDir, 'icons'), { recursive: true });

  const indexPadding = options?.largeIndex ? `<!-- ${'pad-'.repeat(400)} -->` : '';
  writeFileSync(
    path.join(webDistDir, 'index.html'),
    `<!doctype html><html><body><div id="root">shell</div>${indexPadding}</body></html>`
  );
  const bundleBody = `export const payload = ${JSON.stringify('sidera-bundle-chunk-'.repeat(600))};\n`;
  writeFileSync(path.join(webDistDir, 'assets', 'index-AbCdEf12.js'), bundleBody);
  const tinyAssetBody = 'export const tiny = 1;\n';
  writeFileSync(path.join(webDistDir, 'assets', 'tiny-AbCdEf12.js'), tinyAssetBody);
  const swBody = `self.addEventListener('fetch', () => {}); // ${'cache-'.repeat(350)}\n`;
  writeFileSync(path.join(webDistDir, 'sw.js'), swBody);
  const manifestBody = JSON.stringify({ name: 'SIDERA', short_name: 'SIDERA' });
  writeFileSync(path.join(webDistDir, 'manifest.webmanifest'), manifestBody);
  writeFileSync(path.join(webDistDir, 'icons', 'icon-192.png'), sampleIconBytes);

  return { dataDir, webDistDir, bundleBody, swBody, manifestBody, tinyAssetBody };
}

async function createStandaloneApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  registerHttpCompression(app);
  fastifyApps.push(app);
  return app;
}

afterEach(async () => {
  for (const app of fastifyApps.splice(0)) await app.close();
  for (const app of sideraApps.splice(0)) await app.close();
  for (const dir of directories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('http-compression helpers', () => {
  it('negotiates Accept-Encoding according to RFC 9110 weights and br preference', () => {
    expect(negotiateEncoding(undefined)).toBeNull();
    expect(negotiateEncoding('')).toBeNull();
    expect(negotiateEncoding('identity')).toBeNull();
    expect(negotiateEncoding('deflate')).toBeNull();
    expect(negotiateEncoding('br')).toBe('br');
    expect(negotiateEncoding('gzip, deflate')).toBe('gzip');
    expect(negotiateEncoding('gzip, deflate, br')).toBe('br');
    expect(negotiateEncoding('gzip;q=0.8, br;q=0.8')).toBe('br');
    expect(negotiateEncoding('gzip;q=1.0, br;q=0.5')).toBe('gzip');
    expect(negotiateEncoding('br;q=0, gzip;q=0')).toBeNull();
    expect(negotiateEncoding('br;q=0, gzip;q=0.6')).toBe('gzip');
    expect(negotiateEncoding('*;q=0')).toBeNull();
    expect(negotiateEncoding('*')).toBe('br');
    expect(negotiateEncoding('*, br;q=0')).toBe('gzip');
    expect(negotiateEncoding('gzip, *;q=0')).toBe('gzip');
    expect(negotiateEncoding('br;q=-1, gzip;q=notanumber')).toBe('gzip');
    expect(negotiateEncoding('br;q=')).toBe('br');
    expect(negotiateEncoding(['gzip;q=0.4', 'br;q=0.9'])).toBe('br');
  });

  it('matches only allowlisted compressible media types and excludes SSE and binaries', () => {
    for (const mime of [
      'text/html; charset=utf-8',
      'text/css',
      'text/javascript; charset=utf-8',
      'text/plain',
      'text/xml',
      'application/json; charset=utf-8',
      'application/manifest+json',
      'application/problem+json',
      'application/javascript',
      'application/x-javascript',
      'application/ecmascript',
      'image/svg+xml',
      'application/xml',
      'application/atom+xml'
    ]) {
      expect(isCompressibleContentType(mime), mime).toBe(true);
    }

    for (const mime of [
      undefined,
      '',
      'text/event-stream',
      'text/event-stream; charset=utf-8',
      'image/png',
      'image/jpeg',
      'image/webp',
      'font/woff2',
      'application/octet-stream'
    ]) {
      expect(isCompressibleContentType(mime), String(mime)).toBe(false);
    }
  });

  it('converts strong and weak ETags into weak encoding-suffixed ETags idempotently', () => {
    expect(toWeakEncodedEtag('"abc"', 'br')).toBe('W/"abc-br"');
    expect(toWeakEncodedEtag('"abc"', 'gzip')).toBe('W/"abc-gzip"');
    expect(toWeakEncodedEtag('W/"abc"', 'br')).toBe('W/"abc-br"');
    expect(toWeakEncodedEtag('W/"abc-br"', 'br')).toBe('W/"abc-br"');
  });

  it('assigns immutable caching only to fingerprinted /assets/* files and no-cache to entrypoints', () => {
    const root = '/srv/web-dist';
    expect(resolveStaticCacheControl(root, `${root}/assets/index-AbCdEf12.js`)).toBe(
      IMMUTABLE_CACHE_CONTROL
    );
    expect(resolveStaticCacheControl(root, `${root}/assets/Surface-Chp71nES.css`)).toBe(
      IMMUTABLE_CACHE_CONTROL
    );
    expect(resolveStaticCacheControl(root, `${root}/assets/plain.js`)).toBe('public, max-age=0');
    expect(resolveStaticCacheControl(root, `${root}/assets/short-12345.js`)).toBe(
      'public, max-age=0'
    );
    expect(resolveStaticCacheControl(root, `${root}/index.html`)).toBe(NO_CACHE_CONTROL);
    expect(resolveStaticCacheControl(root, `${root}/sw.js`)).toBe(NO_CACHE_CONTROL);
    expect(resolveStaticCacheControl(root, `${root}/manifest.webmanifest`)).toBe(NO_CACHE_CONTROL);
    expect(resolveStaticCacheControl(root, `${root}/icons/icon-192.png`)).toBe('public, max-age=0');
  });
});

describe('createSideraApp compression and static cache headers', () => {
  it('compresses large JSON API responses with br and gzip and preserves identity/rejection', async () => {
    const { dataDir, webDistDir } = createTempWebEnv();
    const sidera = await createSideraApp({ dataDir, webDistDir });
    sideraApps.push(sidera);

    const plain = await sidera.app.inject({ method: 'GET', url: '/api/runtime-brands' });
    expect(plain.statusCode).toBe(200);
    expect(plain.rawPayload.byteLength).toBeGreaterThanOrEqual(1024);
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.headers.vary).toBe('Accept-Encoding');

    const br = await sidera.app.inject({
      method: 'GET',
      url: '/api/runtime-brands',
      headers: { 'accept-encoding': 'gzip, deflate, br' }
    });
    expect(br.statusCode).toBe(200);
    expect(br.headers['content-encoding']).toBe('br');
    expect(br.headers['content-length']).toBe(String(br.rawPayload.byteLength));
    expect(br.headers['accept-ranges']).toBeUndefined();
    expect(br.headers.vary).toContain('Accept-Encoding');
    expect(br.rawPayload.byteLength).toBeLessThan(plain.rawPayload.byteLength);
    expect(brotliDecompressSync(br.rawPayload).toString('utf8')).toBe(plain.body);

    const gz = await sidera.app.inject({
      method: 'GET',
      url: '/api/runtime-brands',
      headers: { 'accept-encoding': 'gzip, deflate' }
    });
    expect(gz.statusCode).toBe(200);
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect(gz.headers['content-length']).toBe(String(gz.rawPayload.byteLength));
    expect(gz.headers.vary).toContain('Accept-Encoding');
    expect(gz.rawPayload.byteLength).toBeLessThan(plain.rawPayload.byteLength);
    expect(gunzipSync(gz.rawPayload).toString('utf8')).toBe(plain.body);

    for (const header of ['identity', 'br;q=0, gzip;q=0', '*;q=0']) {
      const rejected = await sidera.app.inject({
        method: 'GET',
        url: '/api/runtime-brands',
        headers: { 'accept-encoding': header }
      });
      expect(rejected.statusCode).toBe(200);
      expect(rejected.headers['content-encoding']).toBeUndefined();
      expect(rejected.headers.vary).toContain('Accept-Encoding');
      expect(rejected.body).toBe(plain.body);
    }
  });

  it('streams compressed fingerprinted /assets/* with immutable cache and weak ETag, while entrypoints stay no-cache', async () => {
    const { dataDir, webDistDir, bundleBody, swBody, manifestBody, tinyAssetBody } =
      createTempWebEnv();
    const sidera = await createSideraApp({ dataDir, webDistDir });
    sideraApps.push(sidera);

    const brAsset = await sidera.app.inject({
      method: 'GET',
      url: '/assets/index-AbCdEf12.js',
      headers: { 'accept-encoding': 'br, gzip' }
    });
    expect(brAsset.statusCode).toBe(200);
    expect(brAsset.headers['content-encoding']).toBe('br');
    expect(brAsset.headers['cache-control']).toBe(IMMUTABLE_CACHE_CONTROL);
    expect(brAsset.headers['accept-ranges']).toBeUndefined();
    expect(String(brAsset.headers.etag)).toMatch(/^W\/".+-br"$/);
    expect(brAsset.headers.vary).toContain('Accept-Encoding');
    expect(brotliDecompressSync(brAsset.rawPayload).toString('utf8')).toBe(bundleBody);

    const gzAsset = await sidera.app.inject({
      method: 'GET',
      url: '/assets/index-AbCdEf12.js',
      headers: { 'accept-encoding': 'gzip, deflate' }
    });
    expect(gzAsset.statusCode).toBe(200);
    expect(gzAsset.headers['content-encoding']).toBe('gzip');
    expect(gzAsset.headers['cache-control']).toBe(IMMUTABLE_CACHE_CONTROL);
    expect(String(gzAsset.headers.etag)).toMatch(/^W\/".+-gzip"$/);
    expect(gunzipSync(gzAsset.rawPayload).toString('utf8')).toBe(bundleBody);

    const rangeAsset = await sidera.app.inject({
      method: 'GET',
      url: '/assets/index-AbCdEf12.js',
      headers: { 'accept-encoding': 'br, gzip', range: 'bytes=0-63' }
    });
    expect(rangeAsset.statusCode).toBe(206);
    expect(rangeAsset.headers['content-encoding']).toBeUndefined();
    expect(rangeAsset.headers['content-range']).toMatch(/^bytes 0-63\//);
    expect(rangeAsset.rawPayload.byteLength).toBe(64);
    expect(rangeAsset.body).toBe(bundleBody.slice(0, 64));

    const headAsset = await sidera.app.inject({
      method: 'HEAD',
      url: '/assets/index-AbCdEf12.js',
      headers: { 'accept-encoding': 'br, gzip' }
    });
    expect(headAsset.statusCode).toBe(200);
    expect(headAsset.headers['content-encoding']).toBeUndefined();
    expect(headAsset.headers['cache-control']).toBe(IMMUTABLE_CACHE_CONTROL);

    const tinyAsset = await sidera.app.inject({
      method: 'GET',
      url: '/assets/tiny-AbCdEf12.js',
      headers: { 'accept-encoding': 'br, gzip' }
    });
    expect(tinyAsset.statusCode).toBe(200);
    expect(tinyAsset.headers['content-encoding']).toBeUndefined();
    expect(tinyAsset.headers['cache-control']).toBe(IMMUTABLE_CACHE_CONTROL);
    expect(tinyAsset.headers.vary).toContain('Accept-Encoding');
    expect(tinyAsset.body).toBe(tinyAssetBody);

    const sw = await sidera.app.inject({
      method: 'GET',
      url: '/sw.js',
      headers: { 'accept-encoding': 'br' }
    });
    expect(sw.statusCode).toBe(200);
    expect(sw.headers['cache-control']).toBe(NO_CACHE_CONTROL);
    expect(sw.headers['content-encoding']).toBe('br');
    expect(String(sw.headers.etag)).toMatch(/^W\/".+-br"$/);
    expect(brotliDecompressSync(sw.rawPayload).toString('utf8')).toBe(swBody);

    const manifest = await sidera.app.inject({
      method: 'GET',
      url: '/manifest.webmanifest',
      headers: { 'accept-encoding': 'br' }
    });
    expect(manifest.statusCode).toBe(200);
    expect(manifest.headers['cache-control']).toBe(NO_CACHE_CONTROL);
    expect(manifest.body).toBe(manifestBody);

    for (const url of ['/', '/index.html', '/chats']) {
      const html = await sidera.app.inject({
        method: 'GET',
        url,
        headers: { 'accept-encoding': 'br' }
      });
      expect(html.statusCode, url).toBe(200);
      expect(html.headers['cache-control'], url).toBe(NO_CACHE_CONTROL);
      expect(html.headers['content-encoding'], url).toBeUndefined();
      expect(html.headers.vary, url).toContain('Accept-Encoding');
    }

    const health = await sidera.app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { 'accept-encoding': 'br, gzip' }
    });
    expect(health.statusCode).toBe(200);
    expect(health.rawPayload.byteLength).toBeLessThan(1024);
    expect(health.headers['content-encoding']).toBeUndefined();
    expect(health.headers.vary).toContain('Accept-Encoding');

    const icon = await sidera.app.inject({
      method: 'GET',
      url: '/icons/icon-192.png',
      headers: { 'accept-encoding': 'br, gzip' }
    });
    expect(icon.statusCode).toBe(200);
    expect(icon.headers['content-encoding']).toBeUndefined();
    expect(icon.headers.vary).toBeUndefined();
    expect(icon.rawPayload.equals(sampleIconBytes)).toBe(true);
  });

  it('compresses large SPA fallback HTML while preserving no-cache', async () => {
    const { dataDir, webDistDir } = createTempWebEnv({ largeIndex: true });
    const sidera = await createSideraApp({ dataDir, webDistDir });
    sideraApps.push(sidera);

    const spa = await sidera.app.inject({
      method: 'GET',
      url: '/chats',
      headers: { 'accept-encoding': 'br' }
    });
    expect(spa.statusCode).toBe(200);
    expect(spa.headers['cache-control']).toBe(NO_CACHE_CONTROL);
    expect(spa.headers['content-encoding']).toBe('br');
    expect(brotliDecompressSync(spa.rawPayload).toString('utf8')).toContain('<div id="root">shell</div>');
  });

  it('never buffers or compresses /api/ui-events SSE over real HTTP', async () => {
    const { dataDir, webDistDir } = createTempWebEnv();
    const sidera = await createSideraApp({ dataDir, webDistDir });
    sideraApps.push(sidera);
    const address = await sidera.app.listen({ port: 0, host: '127.0.0.1' });

    const { statusCode, headers, firstChunk } = await new Promise<{
      statusCode: number | undefined;
      headers: http.IncomingHttpHeaders;
      firstChunk: string;
    }>((resolve, reject) => {
      const req = http.get(
        `${address}/api/ui-events`,
        { headers: { 'accept-encoding': 'br, gzip' } },
        (res) => {
          res.setEncoding('utf8');
          res.once('data', (chunk: string) => {
            req.destroy();
            resolve({ statusCode: res.statusCode, headers: res.headers, firstChunk: chunk });
          });
          res.once('error', reject);
        }
      );
      req.once('error', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err);
      });
    });

    expect(statusCode).toBe(200);
    expect(headers['content-type']).toContain('text/event-stream');
    expect(headers['content-encoding']).toBeUndefined();
    expect(firstChunk).toContain(': connected');
  });
});

describe('http-compression edge cases and stream safety', () => {
  it('merges Vary without duplication, converts strong ETags, handles Uint8Array, and skips exemptions', async () => {
    const app = await createStandaloneApp();
    const repeating = 'sidera-'.repeat(400);
    const randomBytesPayload = randomBytes(2048);

    app.get('/strong-etag', async (_req, reply) => {
      reply.header('etag', '"v1"');
      reply.header('vary', 'Origin');
      reply.type('text/plain; charset=utf-8');
      return new TextEncoder().encode(repeating);
    });
    app.get('/dup-vary', async (_req, reply) => {
      reply.header('vary', 'Accept-Encoding, Origin');
      reply.type('text/plain');
      return repeating;
    });
    app.get('/no-transform', async (_req, reply) => {
      reply.header('cache-control', 'public, no-transform');
      reply.type('text/plain');
      return repeating;
    });
    app.get('/pre-encoded', async (_req, reply) => {
      reply.header('content-encoding', 'gzip');
      reply.type('text/plain');
      return Buffer.from(repeating);
    });
    app.get('/incompressible', async (_req, reply) => {
      reply.type('text/plain');
      return randomBytesPayload;
    });
    app.get('/empty', async (_req, reply) => reply.code(204).send());

    const strong = await app.inject({
      method: 'GET',
      url: '/strong-etag',
      headers: { 'accept-encoding': 'br' }
    });
    expect(strong.statusCode).toBe(200);
    expect(strong.headers['content-encoding']).toBe('br');
    expect(strong.headers.etag).toBe('W/"v1-br"');
    expect(strong.headers.vary).toBe('Origin, Accept-Encoding');
    expect(brotliDecompressSync(strong.rawPayload).toString('utf8')).toBe(repeating);

    const dupVary = await app.inject({
      method: 'GET',
      url: '/dup-vary',
      headers: { 'accept-encoding': 'gzip' }
    });
    expect(dupVary.headers.vary).toBe('Accept-Encoding, Origin');

    const noTransform = await app.inject({
      method: 'GET',
      url: '/no-transform',
      headers: { 'accept-encoding': 'br' }
    });
    expect(noTransform.headers['content-encoding']).toBeUndefined();
    expect(noTransform.body).toBe(repeating);

    const preEncoded = await app.inject({
      method: 'GET',
      url: '/pre-encoded',
      headers: { 'accept-encoding': 'br' }
    });
    expect(preEncoded.headers['content-encoding']).toBe('gzip');

    const incompressible = await app.inject({
      method: 'GET',
      url: '/incompressible',
      headers: { 'accept-encoding': 'gzip' }
    });
    expect(incompressible.headers['content-encoding']).toBeUndefined();
    expect(incompressible.headers.vary).toBe('Accept-Encoding');
    expect(incompressible.rawPayload.equals(randomBytesPayload)).toBe(true);

    const empty = await app.inject({
      method: 'GET',
      url: '/empty',
      headers: { 'accept-encoding': 'br' }
    });
    expect(empty.statusCode).toBe(204);
    expect(empty.headers['content-encoding']).toBeUndefined();
  });

  it('passes through non-hijacked text/event-stream immediately and destroys source Readable on client abort', async () => {
    const app = await createStandaloneApp();
    let sseStream: PassThrough | undefined;
    let sourceDestroyed = false;
    let sourceDestroyedResolve: (() => void) | undefined;
    const sourceDestroyedPromise = new Promise<void>((resolve) => {
      sourceDestroyedResolve = resolve;
    });

    app.get('/custom-sse', async (_req, reply) => {
      sseStream = new PassThrough();
      reply.type('text/event-stream; charset=utf-8');
      sseStream.write('data: hello\n\n');
      return sseStream;
    });

    app.get('/slow-stream', async (_req, reply) => {
      let pushed = false;
      const source = new Readable({
        read() {
          if (!pushed) {
            pushed = true;
            this.push('chunk-data-'.repeat(4000));
          }
        },
        destroy(err, callback) {
          sourceDestroyed = true;
          sourceDestroyedResolve?.();
          callback(err);
        }
      });
      reply.type('text/plain; charset=utf-8');
      return source;
    });

    app.get('/error-stream', async (_req, reply) => {
      const source = new Readable({
        read() {
          process.nextTick(() => this.destroy(new Error('boom-read')));
        }
      });
      reply.type('text/plain; charset=utf-8');
      return source;
    });

    const address = await app.listen({ port: 0, host: '127.0.0.1' });

    const sseResult = await new Promise<{ encoding: string | undefined; chunk: string }>(
      (resolve, reject) => {
        const req = http.get(
          `${address}/custom-sse`,
          { headers: { 'accept-encoding': 'br, gzip' } },
          (res) => {
            res.setEncoding('utf8');
            res.once('data', (chunk: string) => {
              req.destroy();
              sseStream?.end();
              resolve({ encoding: res.headers['content-encoding'], chunk });
            });
          }
        );
        req.once('error', (err) => {
          if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err);
        });
      }
    );
    expect(sseResult.encoding).toBeUndefined();
    expect(sseResult.chunk).toBe('data: hello\n\n');

    await new Promise<void>((resolve) => {
      const req = http.get(
        `${address}/slow-stream`,
        { headers: { 'accept-encoding': 'gzip' } },
        (res) => {
          expect(res.headers['content-encoding']).toBe('gzip');
          res.once('data', () => {
            req.destroy();
            resolve();
          });
        }
      );
      req.once('error', () => resolve());
    });
    await Promise.race([
      sourceDestroyedPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('source stream was not destroyed on abort')), 2000)
      )
    ]);
    expect(sourceDestroyed).toBe(true);

    const errored = await new Promise<number | 'reset'>((resolve) => {
      const req = http.get(
        `${address}/error-stream`,
        { headers: { 'accept-encoding': 'br' } },
        (res) => {
          res.resume();
          res.once('end', () => resolve(res.statusCode ?? 0));
          res.once('error', () => resolve('reset'));
        }
      );
      req.once('error', () => resolve('reset'));
    });
    expect(errored === 500 || errored === 'reset').toBe(true);
  });
});

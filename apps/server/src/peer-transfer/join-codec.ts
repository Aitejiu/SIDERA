import { spawn } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';

export class PeerTransferError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: Readonly<Record<string, unknown>>
  ) {
    super(message);
    this.name = 'PeerTransferError';
    this.statusCode = statusCode;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export const JOIN_CODE_PREFIX = 'sidera-join://';
export const JOIN_CODE_VERSION = 1 as const;
export const DEFAULT_JOIN_CODE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_SSH_PORT = 4519;
export const HEALTH_PROBE_TIMEOUT_MS = 80;

export interface JoinCodePayload {
  readonly v: typeof JOIN_CODE_VERSION;
  readonly u: readonly string[];
  readonly t: string;
  readonly l: string;
  readonly exp: string;
}

export type DecodeJoinCodeResult =
  | { readonly ok: true; readonly payload: JoinCodePayload }
  | {
      readonly ok: false;
      readonly statusCode: 400 | 410;
      readonly error: 'invalid_join_code' | 'join_code_expired';
      readonly message: string;
    };

function invalidJoinCode(message: string): DecodeJoinCodeResult {
  return { ok: false, statusCode: 400, error: 'invalid_join_code', message };
}

export function encodeJoinCode(payload: JoinCodePayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${JOIN_CODE_PREFIX}${encoded}`;
}

export function decodeJoinCode(raw: string, nowMs: number = Date.now()): DecodeJoinCodeResult {
  if (typeof raw !== 'string') {
    return invalidJoinCode('Join code must be a string.');
  }
  const trimmed = raw.trim();
  if (!trimmed.startsWith(JOIN_CODE_PREFIX)) {
    return invalidJoinCode('Join code must start with sidera-join://.');
  }
  const encoded = trimmed.slice(JOIN_CODE_PREFIX.length);
  if (encoded === '' || encoded.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    return invalidJoinCode('Join code payload is malformed.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as unknown;
  } catch {
    return invalidJoinCode('Join code payload is not valid JSON.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return invalidJoinCode('Join code payload must be an object.');
  }
  const record = parsed as Record<string, unknown>;
  if (record.v !== JOIN_CODE_VERSION) {
    return invalidJoinCode('Join code version is not supported.');
  }
  if (
    !Array.isArray(record.u) ||
    record.u.length === 0 ||
    record.u.length > 16 ||
    record.u.some((entry) => typeof entry !== 'string' || entry.trim() === '')
  ) {
    return invalidJoinCode('Join code must contain one or more candidate URLs.');
  }
  if (typeof record.t !== 'string' || record.t.trim() === '' || record.t.length > 512) {
    return invalidJoinCode('Join code is missing a valid enrollment token.');
  }
  if (typeof record.l !== 'string' || record.l.length > 128) {
    return invalidJoinCode('Join code is missing a valid label.');
  }
  if (typeof record.exp !== 'string') {
    return invalidJoinCode('Join code is missing an expiry timestamp.');
  }
  const expiresAtMs = Date.parse(record.exp);
  if (!Number.isFinite(expiresAtMs)) {
    return invalidJoinCode('Join code expiry timestamp is invalid.');
  }
  if (nowMs > expiresAtMs) {
    return {
      ok: false,
      statusCode: 410,
      error: 'join_code_expired',
      message: 'The join code has expired. Mint a new code on the target machine.'
    };
  }
  return {
    ok: true,
    payload: {
      v: JOIN_CODE_VERSION,
      u: record.u as string[],
      t: record.t,
      l: record.l,
      exp: record.exp
    }
  };
}

function ipv4Octets(host: string): number[] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((part) => Number(part));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

export function isLoopbackHostname(rawHost: string): boolean {
  const host = rawHost.startsWith('[') && rawHost.endsWith(']')
    ? rawHost.slice(1, -1)
    : rawHost;
  const lower = host.toLowerCase();
  if (lower === 'localhost' || lower === '::1') return true;
  const octets = ipv4Octets(lower);
  return octets !== null && octets[0] === 127;
}

export function isMetadataHostname(rawHost: string): boolean {
  const host = rawHost.startsWith('[') && rawHost.endsWith(']')
    ? rawHost.slice(1, -1)
    : rawHost;
  const lower = host.toLowerCase();
  if (lower === 'metadata.google.internal' || lower === 'metadata') return true;
  const octets = ipv4Octets(lower);
  if (octets !== null && octets[0] === 169 && octets[1] === 254) return true;
  if (lower === '0.0.0.0' || lower === '::') return true;
  // IPv6 link-local fe80::/10 and AWS metadata fd00:ec2::254.
  return lower.startsWith('fe80:') || lower === 'fd00:ec2::254';
}

export function isLoopbackUrlHost(url: URL): boolean {
  return isLoopbackHostname(url.hostname);
}

export function normalizeJoinCandidateUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.pathname !== '/' && url.pathname !== '') return null;
  if (url.search !== '' || url.hash !== '') return null;
  return url.origin;
}

export function sanitizeJoinCandidateUrls(
  rawUrls: readonly string[],
  options: { readonly allowLoopbackPeers: boolean }
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawUrls) {
    const normalized = normalizeJoinCandidateUrl(raw);
    if (normalized === null) continue;
    const url = new URL(normalized);
    if (isMetadataHostname(url.hostname)) continue;
    if (isLoopbackUrlHost(url) && !options.allowLoopbackPeers) continue;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

/**
 * Priority ordering for advertised peer URLs:
 * Tailscale/overlay (`100.64.0.0/10`, `fd7a:...`) > public/custom > LAN/private.
 */
export function orderJoinCandidateUrls(
  rawUrls: ReadonlyArray<{ readonly url: string; readonly kind?: string | undefined }>
): string[] {
  const ranked: Array<{ readonly url: string; readonly rank: number; readonly index: number }> = [];
  const seen = new Set<string>();
  let index = 0;
  for (const entry of rawUrls) {
    const normalized = normalizeJoinCandidateUrl(entry.url);
    if (normalized === null || seen.has(normalized)) {
      index += 1;
      continue;
    }
    seen.add(normalized);
    const host = new URL(normalized).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const octets = ipv4Octets(host);
    const isOverlay =
      entry.kind === 'overlay_ip' ||
      (octets !== null && octets[0] === 100 && octets[1]! >= 64 && octets[1]! <= 127) ||
      host.startsWith('fd7a:');
    const isPrivateLan =
      entry.kind === 'lan' ||
      (octets !== null &&
        (octets[0] === 10 ||
          (octets[0] === 172 && octets[1]! >= 16 && octets[1]! <= 31) ||
          (octets[0] === 192 && octets[1] === 168) ||
          octets[0] === 127)) ||
      host.startsWith('fc') ||
      host.startsWith('fd');
    const rank = isOverlay ? 0 : isPrivateLan ? 2 : 1;
    ranked.push({ url: normalized, rank, index });
    index += 1;
  }
  ranked.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return ranked.map((entry) => entry.url);
}

export interface HealthProbeResult {
  readonly ok: boolean;
  readonly url: string;
  readonly rttMs: number;
  readonly statusCode?: number;
  readonly error?: string;
}

export function probeHttpHealth(
  rawUrl: string,
  timeoutMs: number = HEALTH_PROBE_TIMEOUT_MS,
  signal?: AbortSignal
): Promise<HealthProbeResult> {
  const startMs = Date.now();
  let target: URL;
  try {
    target = new URL('/api/health', rawUrl);
  } catch {
    return Promise.resolve({ ok: false, url: rawUrl, rttMs: 0, error: 'invalid_url' });
  }
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, url: rawUrl, rttMs: 0, error: 'aborted' });
  }
  return new Promise<HealthProbeResult>((resolve) => {
    let settled = false;
    let req: http.ClientRequest | undefined;
    const finish = (result: HealthProbeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = (): void => {
      req?.destroy();
      finish({ ok: false, url: rawUrl, rttMs: Date.now() - startMs, error: 'aborted' });
    };
    const transport = target.protocol === 'https:' ? https : http;
    req = transport.request(
      target,
      {
        method: 'GET',
        headers: { connection: 'close' }
      },
      (res) => {
        // Health checks only need the status line; destroy immediately so a
        // peer that never terminates its response body cannot pin sockets.
        const code = res.statusCode ?? 0;
        res.destroy();
        req?.destroy();
        finish({
          ok: code >= 200 && code < 300,
          url: rawUrl,
          rttMs: Date.now() - startMs,
          statusCode: code
        });
      }
    );
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      req?.destroy();
      finish({ ok: false, url: rawUrl, rttMs: Date.now() - startMs, error: 'timeout' });
    }, timeoutMs);
    timer.unref?.();
    req.once('error', (error) => {
      finish({
        ok: false,
        url: rawUrl,
        rttMs: Date.now() - startMs,
        error: error instanceof Error ? error.message : String(error)
      });
    });
    req.end();
  });
}

/**
 * Probe all candidate URLs in parallel within `timeoutMs`; the first healthy
 * candidate wins and immediately aborts every remaining in-flight probe.
 * Returns `null` when none respond in time.
 */
export async function raceProbeHealthUrls(
  urls: readonly string[],
  timeoutMs: number = HEALTH_PROBE_TIMEOUT_MS
): Promise<{ readonly url: string; readonly rttMs: number } | null> {
  if (urls.length === 0) return null;
  return new Promise((resolve) => {
    let settled = false;
    let remaining = urls.length;
    const controllers = urls.map(() => new AbortController());
    const abortAll = (): void => {
      for (const controller of controllers) {
        if (!controller.signal.aborted) controller.abort();
      }
    };
    const finish = (result: { readonly url: string; readonly rttMs: number } | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(overallTimer);
      abortAll();
      resolve(result);
    };
    const overallTimer = setTimeout(() => finish(null), timeoutMs + 10);
    overallTimer.unref?.();
    urls.forEach((url, index) => {
      void probeHttpHealth(url, timeoutMs, controllers[index]!.signal).then((result) => {
        remaining -= 1;
        if (result.ok) {
          finish({ url, rttMs: result.rttMs });
          return;
        }
        if (remaining === 0) finish(null);
      });
    });
  });
}

export function validateSshHostInput(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new PeerTransferError(400, 'invalid_ssh_host', "'sshHost' must be a string.");
  }
  const trimmed = raw.trim();
  if (
    trimmed.length < 1 ||
    trimmed.length > 128 ||
    trimmed.startsWith('-') ||
    !/^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9._:-]+$/.test(trimmed)
  ) {
    throw new PeerTransferError(
      400,
      'invalid_ssh_host',
      "'sshHost' must be a hostname or user@host without shell metacharacters."
    );
  }
  return trimmed;
}

export function parseRemotePortInput(raw: unknown): number {
  if (raw === undefined) return DEFAULT_SSH_PORT;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 65535) {
    throw new PeerTransferError(
      400,
      'invalid_remote_port',
      "'remotePort' must be an integer between 1 and 65535."
    );
  }
  return raw;
}

export interface SshRunnerRequest {
  readonly sshHost: string;
  readonly remotePort: number;
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly body?: unknown;
  readonly timeoutMs?: number;
}

export interface SshRunnerResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type SshRunner = (request: SshRunnerRequest) => Promise<SshRunnerResult>;

const REMOTE_HTTP_REQUEST_SCRIPT = `
'use strict';
const http = require('node:http');
const port = Number(process.argv[1]);
const method = process.argv[2] || 'GET';
const targetPath = process.argv[3] || '/api/health';
const bodyB64 = process.argv[4] || '';
const body = bodyB64 ? Buffer.from(bodyB64, 'base64') : undefined;
const headers = {};
if (body !== undefined) {
  headers['content-type'] = 'application/json';
  headers['content-length'] = String(body.length);
}
const req = http.request({ hostname: '127.0.0.1', port, path: targetPath, method, headers }, (res) => {
  const chunks = [];
  res.on('data', (chunk) => chunks.push(chunk));
  res.on('end', () => {
    process.stdout.write(JSON.stringify({ statusCode: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
  });
});
req.on('error', (err) => {
  process.stderr.write(String(err && err.message ? err.message : err));
  process.exit(1);
});
if (body !== undefined) req.write(body);
req.end();
`;

export const defaultSshRunner: SshRunner = async (request) => {
  const bodyB64 =
    request.body === undefined ? '' : Buffer.from(JSON.stringify(request.body), 'utf8').toString('base64');
  const args = [
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=8',
    '--',
    request.sshHost,
    'node',
    '-e',
    REMOTE_HTTP_REQUEST_SCRIPT,
    String(request.remotePort),
    request.method,
    request.path,
    bodyB64
  ];
  const timeoutMs = request.timeoutMs ?? 20_000;
  return new Promise<SshRunnerResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn('ssh', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true
    });
    const finish = (result: SshRunnerResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill errors.
      }
      finish({ ok: false, exitCode: null, stdout, stderr: `${stderr}ssh_timeout` });
    }, timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < 2 * 1024 * 1024) stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 256 * 1024) stderr += chunk;
    });
    child.once('error', (error) => {
      finish({ ok: false, exitCode: null, stdout, stderr: error.message });
    });
    child.once('close', (code) => {
      finish({ ok: code === 0, exitCode: code, stdout, stderr });
    });
  });
};

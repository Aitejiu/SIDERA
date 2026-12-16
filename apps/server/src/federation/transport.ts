import {
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject
} from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import os from 'node:os';

import { detectAccessAddresses } from '../remote-access/index.js';

export type PeerEndpointKind = 'lan' | 'overlay_ip' | 'webrtc_ice' | 'hub_relay';
export type DirectTransferRoute = 'lan_p2p' | 'overlay_p2p' | 'webrtc_p2p';
export type TransferRouteUsed = DirectTransferRoute | 'hub_relay';

export interface PeerEndpointCandidate {
  readonly kind: PeerEndpointKind;
  readonly address: string;
  readonly url: string;
  readonly interface?: string;
  readonly priority?: number;
}

export interface P2PTicketPayload {
  readonly v: 1;
  readonly transferId: string;
  readonly fromMachineId: string;
  readonly toMachineId: string;
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly exp: number;
}

export interface P2PVerifyOutcome {
  readonly ok: true;
  readonly payload: P2PTicketPayload;
}

export interface P2PVerifyFailure {
  readonly ok: false;
  readonly statusCode: 401 | 403;
  readonly error: string;
  readonly message: string;
}

export interface PeerTransportProbeResult {
  readonly ok: boolean;
  readonly candidate: PeerEndpointCandidate;
  readonly rttMs: number;
  readonly error?: string;
}

export interface PeerTransportSendRequest {
  readonly candidate: PeerEndpointCandidate;
  readonly ticket: string;
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly fromLabel?: string;
  readonly openStream: () => AsyncIterable<Uint8Array>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface PeerTransportSendResult {
  readonly ok: boolean;
  readonly routeUsed: DirectTransferRoute;
  readonly savedPath: string | null;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly statusCode?: number;
  readonly error?: string;
  readonly message?: string;
}

/**
 * Pluggable peer transport interface. V1 registers HttpPeerTransportAdapter
 * for `lan` and `overlay_ip` endpoints; V2 registers WebRtcDataChannelAdapter
 * for `webrtc_ice` endpoints without altering protocol or hub routing.
 */
export interface PeerTransportPort {
  readonly supportedKinds: readonly PeerEndpointKind[];
  probe(
    candidate: PeerEndpointCandidate,
    ticket: string,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<PeerTransportProbeResult>;
  sendFile(request: PeerTransportSendRequest): Promise<PeerTransportSendResult>;
}

export interface EphemeralP2PSigningKeyPair {
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
  readonly publicKeySpkiBase64Url: string;
}

export const DEFAULT_P2P_PROBE_TIMEOUT_MS = 400;
export const DEFAULT_P2P_TICKET_TTL_MS = 60_000;
const STAGGER_STEP_MS = 35;

export function createEphemeralP2PKeyPair(): EphemeralP2PSigningKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  return {
    privateKey,
    publicKey,
    publicKeySpkiBase64Url: Buffer.from(spkiDer).toString('base64url')
  };
}

export function importP2PPublicKey(spkiBase64Url: string): KeyObject {
  const der = Buffer.from(spkiBase64Url, 'base64url');
  return createPublicKey({ key: der, format: 'der', type: 'spki' });
}

export function signP2PTicket(payload: P2PTicketPayload, privateKey: KeyObject): string {
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = cryptoSign(null, Buffer.from(encodedPayload, 'utf8'), privateKey).toString('base64url');
  return `${encodedPayload}.${sig}`;
}

export function verifyP2PTicket(
  rawToken: string | undefined,
  publicKey: KeyObject | undefined,
  expectedToMachineId: string,
  nowMs: number = Date.now()
): P2PVerifyOutcome | P2PVerifyFailure {
  if (typeof rawToken !== 'string' || rawToken.trim() === '') {
    return {
      ok: false,
      statusCode: 401,
      error: 'missing_p2p_ticket',
      message: 'Missing X-Sidera-P2P-Ticket header.'
    };
  }
  if (publicKey === undefined) {
    return {
      ok: false,
      statusCode: 403,
      error: 'p2p_verify_key_unavailable',
      message: 'Hub verification key is not synchronized yet.'
    };
  }
  const dot = rawToken.indexOf('.');
  if (dot <= 0 || dot >= rawToken.length - 1 || rawToken.indexOf('.', dot + 1) >= 0) {
    return {
      ok: false,
      statusCode: 403,
      error: 'invalid_p2p_ticket',
      message: 'Malformed P2P ticket.'
    };
  }
  const encodedPayload = rawToken.slice(0, dot);
  const encodedSig = rawToken.slice(dot + 1);
  let signature: Buffer;
  try {
    signature = Buffer.from(encodedSig, 'base64url');
  } catch {
    return {
      ok: false,
      statusCode: 403,
      error: 'invalid_p2p_ticket',
      message: 'Invalid P2P ticket encoding.'
    };
  }
  const validSig = cryptoVerify(null, Buffer.from(encodedPayload, 'utf8'), publicKey, signature);
  if (!validSig) {
    return {
      ok: false,
      statusCode: 403,
      error: 'invalid_p2p_ticket',
      message: 'P2P ticket signature verification failed.'
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
  } catch {
    return {
      ok: false,
      statusCode: 403,
      error: 'invalid_p2p_ticket',
      message: 'Invalid P2P ticket payload.'
    };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      statusCode: 403,
      error: 'invalid_p2p_ticket',
      message: 'Invalid P2P ticket payload shape.'
    };
  }
  const record = parsed as Record<string, unknown>;
  if (
    record.v !== 1 ||
    typeof record.transferId !== 'string' ||
    record.transferId === '' ||
    typeof record.fromMachineId !== 'string' ||
    record.fromMachineId === '' ||
    typeof record.toMachineId !== 'string' ||
    record.toMachineId === '' ||
    typeof record.fileName !== 'string' ||
    record.fileName === '' ||
    typeof record.sizeBytes !== 'number' ||
    !Number.isInteger(record.sizeBytes) ||
    record.sizeBytes < 0 ||
    typeof record.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(record.sha256) ||
    typeof record.exp !== 'number' ||
    !Number.isFinite(record.exp)
  ) {
    return {
      ok: false,
      statusCode: 403,
      error: 'invalid_p2p_ticket',
      message: 'Invalid P2P ticket claims.'
    };
  }

  if (record.toMachineId !== expectedToMachineId) {
    return {
      ok: false,
      statusCode: 403,
      error: 'p2p_ticket_machine_mismatch',
      message: 'P2P ticket target machine does not match this host.'
    };
  }
  if (nowMs > record.exp) {
    return {
      ok: false,
      statusCode: 401,
      error: 'p2p_ticket_expired',
      message: 'P2P ticket has expired.'
    };
  }

  return {
    ok: true,
    payload: {
      v: 1,
      transferId: record.transferId,
      fromMachineId: record.fromMachineId,
      toMachineId: record.toMachineId,
      fileName: record.fileName,
      sizeBytes: record.sizeBytes,
      sha256: record.sha256.toLowerCase(),
      exp: record.exp
    }
  };
}

function stripIpBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function isIpv4Loopback(ip: string): boolean {
  const parts = ip.split('.');
  return (
    parts.length === 4 &&
    parts[0] === '127' &&
    parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)
  );
}

function isIpv4LinkLocalMetadata(ip: string): boolean {
  const parts = ip.split('.');
  return parts.length === 4 && parts[0] === '169' && parts[1] === '254';
}

function isIpv4OverlayCgnat(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  return a === 100 && b >= 64 && b <= 127;
}

function isIpv4PrivateLan(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function isOverlayIpv6(ip: string): boolean {
  const lower = stripIpBrackets(ip).toLowerCase();
  return lower.startsWith('fd7a:');
}

export function isSafePeerEndpointCandidate(
  candidate: unknown,
  options: { readonly allowLoopbackPeers?: boolean } = {}
): candidate is PeerEndpointCandidate {
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
    return false;
  }
  const c = candidate as Record<string, unknown>;
  if (
    c.kind !== 'lan' &&
    c.kind !== 'overlay_ip' &&
    c.kind !== 'webrtc_ice' &&
    c.kind !== 'hub_relay'
  ) {
    return false;
  }
  if (typeof c.address !== 'string' || typeof c.url !== 'string') {
    return false;
  }
  if (c.kind === 'webrtc_ice' || c.kind === 'hub_relay') {
    return c.address.length > 0 && c.address.length <= 256 && c.url.length <= 512;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(c.url);
  } catch {
    return false;
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') return false;
  if (parsedUrl.username !== '' || parsedUrl.password !== '') return false;
  if (parsedUrl.pathname !== '/' && parsedUrl.pathname !== '') return false;
  if (parsedUrl.search !== '' || parsedUrl.hash !== '') return false;

  const urlHost = stripIpBrackets(parsedUrl.hostname).toLowerCase();
  const addr = stripIpBrackets(c.address.trim()).toLowerCase();
  if (urlHost !== addr) return false;

  const ipVersion = isIP(addr);
  if (ipVersion === 0) return false;
  if (addr === '0.0.0.0' || addr === '::') return false;
  if (ipVersion === 4 && isIpv4LinkLocalMetadata(addr)) return false;
  if (ipVersion === 6 && addr.startsWith('fe80:')) return false;

  const isLoopback = (ipVersion === 4 && isIpv4Loopback(addr)) || addr === '::1';
  if (isLoopback) {
    return options.allowLoopbackPeers === true;
  }

  if (c.kind === 'overlay_ip') {
    return ipVersion === 4 ? isIpv4OverlayCgnat(addr) : isOverlayIpv6(addr);
  }
  return ipVersion === 4 ? isIpv4PrivateLan(addr) : addr.startsWith('fc') || addr.startsWith('fd');
}

export function sanitizePeerEndpointCandidates(
  raw: unknown,
  options: { readonly allowLoopbackPeers?: boolean } = {}
): PeerEndpointCandidate[] {
  if (!Array.isArray(raw)) return [];
  const out: PeerEndpointCandidate[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isSafePeerEndpointCandidate(item, options)) continue;
    const key = `${item.kind}|${item.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      kind: item.kind,
      address: item.address,
      url: item.url,
      ...(typeof item.interface === 'string' && item.interface.length > 0
        ? { interface: item.interface.slice(0, 64) }
        : {}),
      ...(typeof item.priority === 'number' && Number.isFinite(item.priority)
        ? { priority: item.priority }
        : {})
    });
    if (out.length >= 16) break;
  }
  return out;
}

/**
 * Collect local peer candidates strictly using generic transport kinds
 * (`overlay_ip` / `lan`) so no vendor-specific VPN token leaks into protocol DTOs.
 */
export function collectLocalPeerEndpoints(
  listenPort: number,
  networkInterfaces: () => NodeJS.Dict<os.NetworkInterfaceInfo[]> = () => os.networkInterfaces()
): PeerEndpointCandidate[] {
  if (!Number.isInteger(listenPort) || listenPort <= 0) return [];
  const detected = detectAccessAddresses(listenPort, networkInterfaces);
  const out: PeerEndpointCandidate[] = [];
  const seen = new Set<string>();

  for (const addr of detected) {
    if (addr.kind === 'loopback') continue;
    const kind: PeerEndpointKind = addr.kind === 'tailscale' ? 'overlay_ip' : 'lan';
    const key = `${kind}|${addr.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      kind,
      address: addr.address,
      url: addr.url,
      interface: addr.interface
    });
  }

  // Also include IPv6 overlay ULA (e.g. fd7a:...) if exposed on interfaces.
  const ifaces = networkInterfaces();
  for (const [ifaceName, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (String(entry.family) !== 'IPv6' && String(entry.family) !== '6') continue;
      const rawAddr = entry.address.split('%', 1)[0]!.trim();
      if (!isOverlayIpv6(rawAddr)) continue;
      const url = `http://[${rawAddr}]:${listenPort}`;
      const key = `overlay_ip|${url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        kind: 'overlay_ip',
        address: rawAddr,
        url,
        interface: ifaceName
      });
    }
  }

  return out;
}

export function routeUsedForCandidateKind(kind: PeerEndpointKind): DirectTransferRoute {
  if (kind === 'lan') return 'lan_p2p';
  if (kind === 'webrtc_ice') return 'webrtc_p2p';
  return 'overlay_p2p';
}

export class HttpPeerTransportAdapter implements PeerTransportPort {
  readonly supportedKinds: readonly PeerEndpointKind[] = ['lan', 'overlay_ip'];

  async probe(
    candidate: PeerEndpointCandidate,
    ticket: string,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<PeerTransportProbeResult> {
    const startMs = Date.now();
    let targetUrl: URL;
    try {
      targetUrl = new URL('/api/federation/p2p-ping', candidate.url);
    } catch {
      return { ok: false, candidate, rttMs: 0, error: 'invalid_candidate_url' };
    }

    return new Promise<PeerTransportProbeResult>((resolve) => {
      if (signal?.aborted) {
        resolve({ ok: false, candidate, rttMs: 0, error: 'aborted' });
        return;
      }
      let settled = false;
      const done = (result: PeerTransportProbeResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(result);
      };
      const transport = targetUrl.protocol === 'https:' ? https : http;
      const req = transport.request(
        targetUrl,
        {
          method: 'GET',
          headers: {
            'x-sidera-p2p-ticket': ticket
          }
        },
        (res) => {
          res.resume();
          const rttMs = Date.now() - startMs;
          if (res.statusCode === 200) {
            done({ ok: true, candidate, rttMs });
          } else {
            done({
              ok: false,
              candidate,
              rttMs,
              error: `http_${res.statusCode ?? 0}`
            });
          }
        }
      );
      const onAbort = (): void => {
        req.destroy(new Error('aborted'));
        done({ ok: false, candidate, rttMs: Date.now() - startMs, error: 'aborted' });
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => {
        req.destroy(new Error('timeout'));
        done({ ok: false, candidate, rttMs: Date.now() - startMs, error: 'timeout' });
      }, timeoutMs);
      timer.unref?.();
      req.once('error', (error) => {
        done({ ok: false, candidate, rttMs: Date.now() - startMs, error: error.message });
      });
      req.end();
    });
  }

  async sendFile(request: PeerTransportSendRequest): Promise<PeerTransportSendResult> {
    const routeUsed = routeUsedForCandidateKind(request.candidate.kind);
    let targetUrl: URL;
    try {
      targetUrl = new URL('/api/federation/p2p-receive', request.candidate.url);
    } catch {
      return {
        ok: false,
        routeUsed,
        savedPath: null,
        sizeBytes: request.sizeBytes,
        sha256: request.sha256,
        error: 'invalid_candidate_url',
        message: 'Invalid peer endpoint URL.'
      };
    }

    return new Promise<PeerTransportSendResult>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (res: PeerTransportSendResult): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        request.signal?.removeEventListener('abort', onAbort);
        resolve(res);
      };

      const transport = targetUrl.protocol === 'https:' ? https : http;
      const req = transport.request(
        targetUrl,
        {
          method: 'PUT',
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': String(request.sizeBytes),
            'x-sidera-p2p-ticket': request.ticket,
            'x-filename': encodeURIComponent(request.fileName),
            ...(request.fromLabel !== undefined && request.fromLabel.trim() !== ''
              ? { 'x-from-label': encodeURIComponent(request.fromLabel.trim()) }
              : {})
          }
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer | string) => {
            chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
          });
          res.once('end', () => {
            const rawText = Buffer.concat(chunks).toString('utf8');
            let parsed: Record<string, unknown> | undefined;
            try {
              parsed = JSON.parse(rawText) as Record<string, unknown>;
            } catch {
              parsed = undefined;
            }
            const statusCode = res.statusCode ?? 0;
            if (statusCode >= 200 && statusCode < 300 && parsed?.ok === true) {
              const data = (parsed.data ?? {}) as Record<string, unknown>;
              finish({
                ok: true,
                routeUsed,
                savedPath: typeof data.savedPath === 'string' ? data.savedPath : null,
                sizeBytes: typeof data.sizeBytes === 'number' ? data.sizeBytes : request.sizeBytes,
                sha256: typeof data.sha256 === 'string' ? data.sha256 : request.sha256,
                statusCode
              });
              return;
            }
            finish({
              ok: false,
              routeUsed,
              savedPath: null,
              sizeBytes: request.sizeBytes,
              sha256: request.sha256,
              statusCode,
              error: typeof parsed?.error === 'string' ? parsed.error : `http_${statusCode}`,
              message:
                typeof parsed?.message === 'string'
                  ? parsed.message
                  : `Peer endpoint rejected upload (${statusCode}).`
            });
          });
          res.once('error', (error) => {
            finish({
              ok: false,
              routeUsed,
              savedPath: null,
              sizeBytes: request.sizeBytes,
              sha256: request.sha256,
              error: 'p2p_response_error',
              message: error.message
            });
          });
        }
      );

      const onAbort = (): void => {
        req.destroy(new Error('aborted'));
        finish({
          ok: false,
          routeUsed,
          savedPath: null,
          sizeBytes: request.sizeBytes,
          sha256: request.sha256,
          error: 'aborted',
          message: 'Transfer aborted.'
        });
      };
      request.signal?.addEventListener('abort', onAbort, { once: true });

      const timeoutMs = request.timeoutMs ?? 60_000;
      timer = setTimeout(() => {
        req.destroy(new Error('timeout'));
        finish({
          ok: false,
          routeUsed,
          savedPath: null,
          sizeBytes: request.sizeBytes,
          sha256: request.sha256,
          error: 'p2p_transfer_timeout',
          message: 'P2P transfer timed out.'
        });
      }, timeoutMs);
      timer.unref?.();

      req.once('error', (error) => {
        finish({
          ok: false,
          routeUsed,
          savedPath: null,
          sizeBytes: request.sizeBytes,
          sha256: request.sha256,
          error: 'p2p_connect_failed',
          message: error.message
        });
      });

      void (async () => {
        try {
          for await (const chunk of request.openStream()) {
            if (settled || req.destroyed) return;
            if (!req.write(chunk)) {
              await new Promise<void>((resolveDrain, rejectDrain) => {
                const cleanupListeners = (): void => {
                  req.off('drain', onDrain);
                  req.off('error', onErr);
                  req.off('close', onClose);
                };
                const onDrain = (): void => {
                  cleanupListeners();
                  resolveDrain();
                };
                const onErr = (err: Error): void => {
                  cleanupListeners();
                  rejectDrain(err);
                };
                const onClose = (): void => {
                  cleanupListeners();
                  resolveDrain();
                };
                req.once('drain', onDrain);
                req.once('error', onErr);
                req.once('close', onClose);
              });
            }
          }
          if (!settled && !req.destroyed) {
            req.end();
          }
        } catch (error) {
          req.destroy(error instanceof Error ? error : new Error(String(error)));
          finish({
            ok: false,
            routeUsed,
            savedPath: null,
            sizeBytes: request.sizeBytes,
            sha256: request.sha256,
            error: 'source_stream_failed',
            message: error instanceof Error ? error.message : String(error)
          });
        }
      })();
    });
  }
}

const KIND_PRIORITY: Readonly<Record<PeerEndpointKind, number>> = {
  lan: 0,
  overlay_ip: 1,
  webrtc_ice: 2,
  hub_relay: 3
};

export interface SelectedPeerEndpoint {
  readonly candidate: PeerEndpointCandidate;
  readonly adapter: PeerTransportPort;
  readonly rttMs: number;
}

export class PeerTransportSelector {
  readonly #adapters = new Map<PeerEndpointKind, PeerTransportPort>();
  readonly #allowLoopbackPeers: boolean;

  constructor(options: {
    readonly adapters?: readonly PeerTransportPort[];
    readonly allowLoopbackPeers?: boolean;
  } = {}) {
    this.#allowLoopbackPeers = options.allowLoopbackPeers === true;
    const defaults = options.adapters ?? [new HttpPeerTransportAdapter()];
    for (const adapter of defaults) {
      this.registerAdapter(adapter);
    }
  }

  registerAdapter(adapter: PeerTransportPort): void {
    for (const kind of adapter.supportedKinds) {
      this.#adapters.set(kind, adapter);
    }
  }

  /**
   * Happy Eyeballs staggered concurrent probing preferring
   * `lan` > `overlay_ip` > `webrtc_ice` within `timeoutMs` (400ms default).
   */
  async selectBestEndpoint(
    rawCandidates: readonly PeerEndpointCandidate[],
    ticket: string,
    timeoutMs: number = DEFAULT_P2P_PROBE_TIMEOUT_MS
  ): Promise<SelectedPeerEndpoint | null> {
    const candidates = sanitizePeerEndpointCandidates(rawCandidates, {
      allowLoopbackPeers: this.#allowLoopbackPeers
    })
      .filter((c) => c.kind !== 'hub_relay' && this.#adapters.has(c.kind))
      .sort((a, b) => {
        const kindDiff = KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind];
        if (kindDiff !== 0) return kindDiff;
        return (a.priority ?? 0) - (b.priority ?? 0);
      });

    if (candidates.length === 0) return null;

    const controller = new AbortController();
    const overallTimer = setTimeout(() => controller.abort(), timeoutMs);
    overallTimer.unref?.();

    const deadlineMs = Date.now() + timeoutMs;
    const staggerTimers: Array<ReturnType<typeof setTimeout>> = [];

    return new Promise<SelectedPeerEndpoint | null>((resolve) => {
      let remaining = candidates.length;
      let resolved = false;

      const finish = (selected: SelectedPeerEndpoint | null): void => {
        if (resolved) return;
        resolved = true;
        clearTimeout(overallTimer);
        for (const t of staggerTimers) clearTimeout(t);
        controller.abort();
        resolve(selected);
      };

      const launchProbe = (candidate: PeerEndpointCandidate): void => {
        if (resolved || controller.signal.aborted) {
          remaining -= 1;
          if (remaining === 0) finish(null);
          return;
        }
        const adapter = this.#adapters.get(candidate.kind);
        if (adapter === undefined) {
          remaining -= 1;
          if (remaining === 0) finish(null);
          return;
        }
        const budget = Math.max(10, deadlineMs - Date.now());
        void adapter
          .probe(candidate, ticket, budget, controller.signal)
          .then((result) => {
            if (resolved) return;
            if (result.ok) {
              finish({ candidate, adapter, rttMs: result.rttMs });
              return;
            }
            remaining -= 1;
            if (remaining === 0) finish(null);
          })
          .catch(() => {
            if (resolved) return;
            remaining -= 1;
            if (remaining === 0) finish(null);
          });
      };

      candidates.forEach((candidate, index) => {
        const delay = index * STAGGER_STEP_MS;
        if (delay === 0) {
          launchProbe(candidate);
        } else {
          const t = setTimeout(() => launchProbe(candidate), delay);
          t.unref?.();
          staggerTimers.push(t);
        }
      });
    });
  }
}

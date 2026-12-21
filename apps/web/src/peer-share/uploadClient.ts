import { useSyncExternalStore } from 'react';
import { api, apiUrl, id, notice } from '../core';
import { formatBytes } from '../federation/FederationContext';

export { formatBytes };

/** Normalize a captured API scope prefix (e.g. `/api/` or `/api/m/<id>/`). */
function normalizePrefix(prefix: string | undefined): string {
  const resolved = prefix || apiUrl('') || '/api/';
  return resolved.endsWith('/') ? resolved : resolved + '/';
}

export function currentApiPrefix(): string {
  return normalizePrefix(apiUrl(''));
}

export function prefixedUrl(prefix: string | undefined, path: string): string {
  const clean = String(path).replace(/^\/+/, '').replace(/^api\/+/, '');
  return normalizePrefix(prefix) + clean;
}

/** Host-local owner prefix (never proxied through `/api/m/:machineId/`). */
function localOwnerPrefix(): string {
  const current = normalizePrefix(apiUrl(''));
  const marker = current.indexOf('/m/');
  return marker >= 0 ? current.slice(0, marker + 1) : current;
}

export interface ScopedApiOptions {
  readonly signal?: AbortSignal;
}

/**
 * Fetch JSON against a captured machine-scope prefix. Never reads the global
 * active machine scope after entry, so batches stay bound to their origin.
 */
export async function scopedApi<T = any>(
  prefix: string | undefined,
  path: string,
  body?: any,
  method?: string,
  options?: ScopedApiOptions
): Promise<T> {
  const resolvedMethod = method ?? (body === undefined ? 'GET' : 'POST');
  const isFile = typeof File !== 'undefined' && body instanceof File;
  const headers: Record<string, string> = {
    'X-Sidera-Client': 'ui',
    ...(isFile
      ? {
          'Content-Type': 'application/octet-stream',
          'X-Filename': encodeURIComponent(body.name),
          'X-Client-Upload-Id': id()
        }
      : body !== undefined
        ? { 'Content-Type': 'application/json' }
        : {})
  };
  let response: Response;
  try {
    response = await fetch(prefixedUrl(prefix, path), {
      method: resolvedMethod,
      credentials: 'same-origin',
      headers,
      body: isFile ? body : body === undefined ? undefined : JSON.stringify(body),
      ...(options?.signal ? { signal: options.signal } : {})
    });
  } catch (error: any) {
    if (error?.name === 'AbortError') throw error;
    throw Object.assign(Error(error?.message || '网络连接失败'), {
      status: 0,
      code: 'network_error'
    });
  }
  let payload: any = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const code = typeof payload?.error === 'string' ? payload.error : payload?.error?.code;
    const message =
      payload?.message ||
      payload?.error?.message ||
      (typeof payload?.error === 'string' ? payload.error : undefined) ||
      response.statusText ||
      '请求失败';
    if (response.status === 401 && code === 'remote_auth_required') {
      window.dispatchEvent(new CustomEvent('sidera:remote-auth-required'));
    }
    throw Object.assign(Error(message), {
      status: response.status,
      code,
      detail: payload && typeof payload === 'object' ? payload : undefined
    });
  }
  return (payload && typeof payload === 'object' && 'data' in payload ? payload.data : payload) as T;
}

/* -------------------------------------------------------------------------- */
/* Join code (client fallback codec for single-line connection codes)          */
/* -------------------------------------------------------------------------- */

export interface JoinCodePayload {
  readonly v: number;
  readonly u: readonly string[];
  readonly t: string;
  readonly l?: string;
  readonly exp?: string;
}

export interface JoinCodeInfo {
  readonly joinCode: string;
  readonly urls: readonly string[];
  readonly selfLabel: string;
  readonly expiresAt: string;
  readonly fallback?: boolean;
}

export interface JoinAcceptResult {
  readonly connectedUrl: string;
  readonly peerLabel: string;
  readonly status?: any;
  readonly fallback?: boolean;
}

export interface SshJoinResult {
  readonly sshHost: string;
  readonly direction: 'local_to_remote' | 'remote_to_local' | string;
  readonly peerMachineId: string;
  readonly peerLabel: string;
  readonly endpointUsed: string;
}

function utf8ToBinary(text: string): string {
  if (typeof TextEncoder !== 'undefined') {
    const bytes = new TextEncoder().encode(text);
    let out = '';
    for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]!);
    return out;
  }
  return unescape(encodeURIComponent(text));
}

function binaryToUtf8(binary: string): string {
  if (typeof TextDecoder !== 'undefined') {
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  }
  return decodeURIComponent(escape(binary));
}

function base64UrlEncode(text: string): string {
  return btoa(utf8ToBinary(text)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(encoded: string): string {
  const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return binaryToUtf8(atob(padded));
}

export function encodeJoinCode(payload: JoinCodePayload): string {
  return 'sidera-join://' + base64UrlEncode(JSON.stringify(payload));
}

export function decodeJoinCode(raw: string): JoinCodePayload {
  const invalid = () =>
    Object.assign(new Error('互联口令格式不正确，请确认完整复制'), {
      status: 400,
      code: 'invalid_join_code'
    });
  const trimmed = (raw || '').trim();
  if (!trimmed.startsWith('sidera-join://')) throw invalid();
  const body = trimmed.slice('sidera-join://'.length).trim();
  if (!body) throw invalid();
  let parsed: any;
  try {
    parsed = JSON.parse(base64UrlDecode(body));
  } catch {
    throw invalid();
  }
  const urls = Array.isArray(parsed?.u)
    ? parsed.u
        .filter((u: unknown) => typeof u === 'string' && /^https?:\/\//i.test(u.trim()))
        .map((u: string) => u.trim().replace(/\/+$/, ''))
    : [];
  if (parsed?.v !== 1 || urls.length === 0 || typeof parsed?.t !== 'string' || !parsed.t.trim()) {
    throw invalid();
  }
  return {
    v: 1,
    u: urls,
    t: parsed.t.trim(),
    ...(typeof parsed?.l === 'string' ? { l: parsed.l } : {}),
    ...(typeof parsed?.exp === 'string' ? { exp: parsed.exp } : {})
  };
}

export function collectReachableUrls(explicit?: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (value?: string | null) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(trimmed) || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  for (const u of explicit ?? []) add(u);
  if (typeof location !== 'undefined' && location.origin) add(location.origin);
  if (out.length === 0) add('http://127.0.0.1:4519');
  return out;
}

function translateJoinError(err: any): any {
  const code = err?.code || err?.detail?.error;
  if (err && typeof err === 'object') {
    if (code === 'invalid_join_code') errmessage(err, '互联口令格式不正确，请确认完整复制');
    else if (code === 'join_code_expired') {
      errmessage(err, '互联口令已过期，请让对方重新生成');
      err.status = err.status || 410;
    } else if (code === 'local_owner_required') errmessage(err, '仅本机桌面端可使用 SSH 添加机器');
    else if (code === 'invalid_ssh_host') errmessage(err, 'SSH 主机名格式不正确，请检查后重试');
    else if (code === 'ssh_unreachable') errmessage(err, '无法通过 SSH 连接到这台机器，请检查主机名和免密登录');
    else if (code === 'remote_sidera_unavailable') errmessage(err, 'SSH 已连通，但对方机器上的 SIDERA 未运行或端口不对');
  }
  return err;
}

function errmessage(err: any, message: string): void {
  try {
    err.message = message;
  } catch {
    /* ignore read-only error message */
  }
}

function normalizeMintResponse(data: any): JoinCodeInfo {
  const urls = Array.isArray(data?.urls) ? data.urls.filter((u: unknown) => typeof u === 'string') : [];
  return {
    joinCode: typeof data?.joinCode === 'string' ? data.joinCode : '',
    urls,
    selfLabel: typeof data?.selfLabel === 'string' ? data.selfLabel : '',
    expiresAt: typeof data?.expiresAt === 'string' ? data.expiresAt : new Date(Date.now() + 600_000).toISOString(),
    fallback: false
  };
}

async function probeHealth(url: string, timeoutMs = 80): Promise<string> {
  if (typeof fetch !== 'function') return '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  try {
    controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        try {
          controller?.abort();
        } catch {
          /* ignore */
        }
        reject(new Error('probe_timeout'));
      }, timeoutMs);
    });
    const response = await Promise.race([
      fetch(url.replace(/\/+$/, '') + '/api/health', {
        method: 'GET',
        cache: 'no-store',
        credentials: 'omit',
        ...(controller ? { signal: controller.signal } : {})
      }),
      timeout
    ]);
    return response && response.ok ? url : '';
  } catch {
    return '';
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function pickFastestJoinUrl(urls: readonly string[]): Promise<string> {
  if (urls.length <= 1) return urls[0] || '';
  const results = await Promise.all(
    urls.map(async (candidate) => {
      const winners: string[] = [];
      const ok = await probeHealth(candidate);
      if (ok) winners.push(ok);
      return winners;
    })
  );
  const firstOk = results.flat()[0];
  return firstOk || urls[0] || '';
}

export async function mintJoinCode(
  labelHint?: string,
  fallback?: { selfLabel?: string; fallbackUrls?: readonly string[] }
): Promise<JoinCodeInfo> {
  const hint = labelHint?.trim() || undefined;
  try {
    const data = await api('peer-transfer/join/mint-code', hint ? { labelHint: hint } : {}, 'POST');
    return normalizeMintResponse(data);
  } catch (err: any) {
    if (err?.status !== 404) throw translateJoinError(err);
    const enrollment = await api(
      'federation/enrollments',
      { ...(hint ? { labelHint: hint } : {}), ttlSeconds: 600 },
      'POST'
    );
    const urls = collectReachableUrls(fallback?.fallbackUrls);
    const selfLabel = fallback?.selfLabel || hint || '本机';
    const expiresAt =
      typeof enrollment?.expiresAt === 'string' && enrollment.expiresAt
        ? enrollment.expiresAt
        : new Date(Date.now() + 600_000).toISOString();
    const token = typeof enrollment?.enrollmentToken === 'string' ? enrollment.enrollmentToken : '';
    if (!token) {
      throw Object.assign(new Error('生成互联口令失败，请稍后重试'), { code: 'enrollment_failed' });
    }
    const payload: JoinCodePayload = { v: 1, u: urls, t: token, l: selfLabel, exp: expiresAt };
    return { joinCode: encodeJoinCode(payload), urls, selfLabel, expiresAt, fallback: true };
  }
}

export async function acceptJoinCode(
  joinCode: string,
  options?: { machineLabel?: string }
): Promise<JoinAcceptResult> {
  const code = (joinCode || '').trim();
  if (!code) {
    throw Object.assign(new Error('请先粘贴对方发来的互联口令'), {
      status: 400,
      code: 'invalid_join_code'
    });
  }
  try {
    const data = await api(
      'peer-transfer/join/accept-code',
      { joinCode: code, ...(options?.machineLabel ? { machineLabel: options.machineLabel } : {}) },
      'POST'
    );
    return {
      connectedUrl: typeof data?.connectedUrl === 'string' ? data.connectedUrl : '',
      peerLabel: typeof data?.peerLabel === 'string' ? data.peerLabel : '',
      status: data?.status,
      fallback: false
    };
  } catch (err: any) {
    if (err?.status !== 404) throw translateJoinError(err);
    const parsed = decodeJoinCode(code);
    if (parsed.exp) {
      const expiresMs = Date.parse(parsed.exp);
      if (Number.isFinite(expiresMs) && expiresMs <= Date.now()) {
        throw Object.assign(new Error('互联口令已过期，请让对方重新生成'), {
          status: 410,
          code: 'join_code_expired'
        });
      }
    }
    const bestUrl = await pickFastestJoinUrl(parsed.u);
    let status: any = null;
    try {
      status = await api(
        'federation/uplink/connect',
        {
          hubUrl: bestUrl,
          enrollmentToken: parsed.t,
          ...(options?.machineLabel ? { machineLabel: options.machineLabel } : {})
        },
        'POST'
      );
    } catch (connectErr: any) {
      throw translateJoinError(connectErr);
    }
    return {
      connectedUrl: bestUrl,
      peerLabel: parsed.l || '',
      status,
      fallback: true
    };
  }
}

export function validateSshHost(raw: string): string {
  const host = (raw || '').trim();
  if (
    host.length < 1 ||
    host.length > 128 ||
    host.startsWith('-') ||
    !/^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9._:-]+$/.test(host)
  ) {
    throw Object.assign(new Error('SSH 主机名格式不正确，请检查后重试'), {
      status: 400,
      code: 'invalid_ssh_host'
    });
  }
  return host;
}

export function validateRemotePort(raw?: number | string): number {
  if (raw === undefined || raw === null || String(raw).trim() === '') return 4519;
  const port = Number(String(raw).trim());
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw Object.assign(new Error('SSH 端口需为 1-65535 之间的整数'), {
      status: 400,
      code: 'invalid_remote_port'
    });
  }
  return port;
}

export async function requestSshJoin(input: {
  readonly sshHost: string;
  readonly remotePort?: number | string;
  readonly labelHint?: string;
}): Promise<SshJoinResult> {
  const sshHost = validateSshHost(input.sshHost);
  const remotePort = validateRemotePort(input.remotePort);
  try {
    // SSH one-click join is always initiated by the local owner host, never proxied.
    const data = await scopedApi(
      localOwnerPrefix(),
      'peer-transfer/join/ssh',
      {
        sshHost,
        remotePort,
        ...(input.labelHint?.trim() ? { labelHint: input.labelHint.trim() } : {})
      },
      'POST'
    );
    return data as SshJoinResult;
  } catch (err: any) {
    throw translateJoinError(err);
  }
}

/* -------------------------------------------------------------------------- */
/* Transfer store (non-blocking dock state shared by uploads & cross-machine)  */
/* -------------------------------------------------------------------------- */

export type TransferKind = 'upload' | 'airdrop' | 'send';
export type TransferStatus = 'active' | 'confirm_relay' | 'done' | 'error' | 'cancelled';
export type TransferChannel = 'tailscale' | 'lan' | 'relay' | 'direct' | 'auto' | 'unknown';

export interface RelayConfirmInfo {
  readonly sizeBytes?: number;
  readonly softSingleLimitBytes?: number;
  readonly hardMonthlyLimitBytes?: number;
  readonly relayTotalBytes?: number;
  readonly message?: string;
}

export interface TransferTask {
  readonly id: string;
  readonly kind: TransferKind;
  readonly name: string;
  readonly targetLabel?: string;
  readonly targetMachineId?: string;
  readonly direction?: 'send' | 'upload_to_machine';
  readonly sourceName?: string;
  readonly sourceChatId?: string | null;
  readonly sourcePath?: string | null;
  readonly scopePrefix?: string;
  readonly postDispatched?: boolean;
  readonly streamingStarted?: boolean;
  readonly cancelling?: boolean;
  readonly cancelRequested?: boolean;
  readonly serverCancelDispatched?: boolean;
  readonly ambiguousSeen?: boolean;
  readonly startedAtMs?: number;
  readonly loaded: number;
  readonly total: number;
  readonly percent: number;
  readonly bytesPerSecond: number;
  readonly status: TransferStatus;
  readonly channel?: TransferChannel;
  readonly message?: string;
  readonly error?: string;
  readonly serverJobId?: string;
  readonly relayConfirm?: RelayConfirmInfo;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly cancel?: () => void;
  readonly onConfirmRelay?: () => void;
}

export function isTransferCancelledError(err: any): boolean {
  return Boolean(
    err &&
      (err.code === 'aborted' ||
        err.code === 'transfer_cancelled' ||
        err.name === 'TransferCancelledError' ||
        err.name === 'AbortError')
  );
}

interface PendingCancelEntry {
  readonly taskId: string;
  readonly scopePrefix: string;
  readonly targetMachineId?: string;
  readonly sourceName: string;
  readonly sourcePath?: string | null;
  readonly sourceChatId?: string | null;
  readonly timer: ReturnType<typeof setTimeout>;
  ambiguousSeen?: boolean;
}

export const PENDING_CANCEL_TTL_MS = 30_000;

let tasks: TransferTask[] = [];
let snapshot: readonly TransferTask[] = tasks;
const listeners = new Set<() => void>();
const speedMeta = new Map<string, { lastAt: number; lastLoaded: number; bps: number }>();
const claimedServerJobIds = new Set<string>();
const seenHistoricalJobIds = new Map<string, Set<string>>();
const knownInFlightJobsByScope = new Map<string, Map<string, NormalizedJobEntry>>();
const ambiguousJobIdsByScope = new Map<string, Set<string>>();
const scopeBaselineVerified = new Set<string>();
const scopeLegacyNoJobsEndpoint = new Set<string>();
const scopeBaselinePromises = new Map<string, Promise<void>>();
const pendingCancelTasks = new Map<string, PendingCancelEntry>();
const cancelReconcileTimers = new Map<string, ReturnType<typeof setTimeout>>();

function publish(next: TransferTask[]): void {
  tasks = next;
  snapshot = next;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      /* ignore listener failures */
    }
  }
}

export function subscribeTransfers(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getTransferSnapshot(): readonly TransferTask[] {
  return snapshot;
}

export function useTransferTasks(): readonly TransferTask[] {
  return useSyncExternalStore(subscribeTransfers, getTransferSnapshot, getTransferSnapshot);
}

export function clearTransfers(): void {
  speedMeta.clear();
  claimedServerJobIds.clear();
  seenHistoricalJobIds.clear();
  knownInFlightJobsByScope.clear();
  ambiguousJobIdsByScope.clear();
  scopeBaselineVerified.clear();
  scopeLegacyNoJobsEndpoint.clear();
  scopeBaselinePromises.clear();
  for (const entry of pendingCancelTasks.values()) clearTimeout(entry.timer);
  pendingCancelTasks.clear();
  for (const timer of cancelReconcileTimers.values()) clearTimeout(timer);
  cancelReconcileTimers.clear();
  publish([]);
}

export function beginTransfer(input: {
  readonly id?: string;
  readonly kind: TransferKind;
  readonly name: string;
  readonly targetLabel?: string;
  readonly targetMachineId?: string;
  readonly direction?: 'send' | 'upload_to_machine';
  readonly sourceName?: string;
  readonly sourceChatId?: string | null;
  readonly sourcePath?: string | null;
  readonly scopePrefix?: string;
  readonly streamingStarted?: boolean;
  readonly startedAtMs?: number;
  readonly total?: number;
  readonly channel?: TransferChannel;
  readonly serverJobId?: string;
}): string {
  const taskId = input.id || id();
  const now = Date.now();
  const direction =
    input.direction ??
    (input.kind === 'send'
      ? 'send'
      : input.kind === 'airdrop'
        ? 'upload_to_machine'
        : undefined);
  const normalizedScope =
    input.scopePrefix !== undefined
      ? normalizePrefix(input.scopePrefix)
      : input.kind === 'send'
        ? currentApiPrefix()
        : undefined;
  speedMeta.delete(taskId);
  removePendingCancel(taskId);
  const isSendTask = input.kind === 'send';
  if (input.serverJobId) claimedServerJobIds.add(input.serverJobId);
  const existing = tasks.find((t) => t.id === taskId);
  if (existing) {
    publish(
      tasks.map((t) =>
        t.id === taskId
          ? {
              ...t,
              kind: input.kind,
              name: input.name,
              targetLabel: input.targetLabel ?? t.targetLabel,
              targetMachineId: input.targetMachineId ?? t.targetMachineId,
              direction: direction ?? t.direction,
              sourceName: input.sourceName ?? t.sourceName,
              sourceChatId:
                input.sourceChatId !== undefined ? input.sourceChatId : t.sourceChatId,
              sourcePath: input.sourcePath !== undefined ? input.sourcePath : t.sourcePath,
              scopePrefix: normalizedScope ?? t.scopePrefix,
              startedAtMs: input.startedAtMs ?? now,
              postDispatched: isSendTask ? false : t.postDispatched,
              streamingStarted: isSendTask
                ? false
                : input.streamingStarted === undefined
                  ? t.streamingStarted
                  : input.streamingStarted,
              total: input.total ?? t.total,
              channel: input.channel ?? t.channel,
              serverJobId: input.serverJobId ?? t.serverJobId,
              loaded: 0,
              percent: 0,
              bytesPerSecond: 0,
              status: 'active',
              cancelling: false,
              cancelRequested: false,
              serverCancelDispatched: false,
              ambiguousSeen: false,
              error: undefined,
              message: undefined,
              relayConfirm: undefined,
              onConfirmRelay: undefined,
              cancel: undefined,
              updatedAt: now
            }
          : t
      )
    );
    return taskId;
  }
  const task: TransferTask = {
    id: taskId,
    kind: input.kind,
    name: input.name,
    targetLabel: input.targetLabel,
    targetMachineId: input.targetMachineId,
    direction,
    sourceName: input.sourceName,
    sourceChatId: input.sourceChatId ?? null,
    sourcePath: input.sourcePath ?? null,
    scopePrefix: normalizedScope,
    startedAtMs: input.startedAtMs ?? now,
    ...(isSendTask
      ? { postDispatched: false, streamingStarted: false }
      : input.streamingStarted === undefined
        ? {}
        : { streamingStarted: input.streamingStarted }),
    loaded: 0,
    total: input.total ?? 0,
    percent: 0,
    bytesPerSecond: 0,
    status: 'active',
    channel: input.channel,
    serverJobId: input.serverJobId,
    ambiguousSeen: false,
    createdAt: now,
    updatedAt: now
  };
  publish([...tasks, task]);
  return taskId;
}

export function markSendDispatched(taskId: string): void {
  const task = tasks.find((t) => t.id === taskId);
  if (!task || task.kind !== 'send') return;
  if (task.status === 'done' || task.status === 'error' || task.status === 'cancelled') return;
  updateTransfer(taskId, { postDispatched: true, streamingStarted: true });
}

export function updateTransfer(taskId: string, patch: Partial<TransferTask>): void {
  if (!tasks.some((t) => t.id === taskId)) return;
  publish(
    tasks.map((t) => (t.id === taskId ? { ...t, ...patch, id: taskId, updatedAt: Date.now() } : t))
  );
}

export function progressTransfer(
  taskId: string,
  loaded: number,
  total?: number,
  bytesPerSecond?: number
): { percent: number; bytesPerSecond: number } | null {
  const task = tasks.find((t) => t.id === taskId);
  if (!task) return null;
  if (task.status === 'done' || task.status === 'error' || task.status === 'cancelled') {
    return null;
  }
  const totalBytes = typeof total === 'number' && total > 0 ? total : task.total;
  const loadedBytes = Math.max(0, Number.isFinite(loaded) ? loaded : 0);
  let bps = bytesPerSecond;
  const now = Date.now();
  if (bps === undefined) {
    const meta = speedMeta.get(taskId) || { lastAt: now, lastLoaded: 0, bps: 0 };
    const dt = (now - meta.lastAt) / 1000;
    const db = loadedBytes - meta.lastLoaded;
    if (dt > 0 && db >= 0) {
      const instant = db / dt;
      bps = meta.bps > 0 ? meta.bps * 0.6 + instant * 0.4 : instant;
    } else {
      bps = meta.bps;
    }
    speedMeta.set(taskId, { lastAt: now, lastLoaded: loadedBytes, bps });
  }
  const percent =
    totalBytes > 0
      ? Math.max(0, Math.min(100, (loadedBytes / totalBytes) * 100))
      : Math.max(0, Math.min(100, task.percent));
  publish(
    tasks.map((t) =>
      t.id === taskId
        ? {
            ...t,
            loaded: loadedBytes,
            total: totalBytes,
            percent,
            bytesPerSecond: Math.max(0, bps || 0),
            status: t.status === 'confirm_relay' ? 'confirm_relay' : 'active',
            updatedAt: now
          }
        : t
    )
  );
  return { percent, bytesPerSecond: Math.max(0, bps || 0) };
}

export function setTransferCancel(taskId: string, cancel?: () => void): void {
  updateTransfer(taskId, { cancel });
}

export function finishTransfer(taskId: string, patch: Partial<TransferTask> = {}): void {
  const task = tasks.find((t) => t.id === taskId);
  if (!task) return;
  if (task.status === 'cancelled' || task.status === 'error') return;
  const total = patch.total ?? task.total;
  const loaded = patch.loaded ?? (total > 0 ? total : task.loaded);
  publish(
    tasks.map((t) =>
      t.id === taskId
        ? {
            ...t,
            ...patch,
            loaded,
            total,
            percent: 100,
            bytesPerSecond: 0,
            status: 'done',
            error: undefined,
            cancel: undefined,
            onConfirmRelay: undefined,
            relayConfirm: undefined,
            updatedAt: Date.now()
          }
        : t
    )
  );
}

export function failTransfer(taskId: string, message: string): void {
  const task = tasks.find((t) => t.id === taskId);
  if (!task) return;
  if (task.status === 'cancelled' || task.status === 'done') return;
  updateTransfer(taskId, {
    status: 'error',
    error: message || '传输失败',
    bytesPerSecond: 0,
    cancel: undefined,
    onConfirmRelay: undefined,
    relayConfirm: undefined,
    cancelling: false
  });
}

export function requestRelayConfirm(
  taskId: string,
  detail: RelayConfirmInfo,
  onConfirm: () => void
): void {
  const task = tasks.find((t) => t.id === taskId);
  if (!task) return;
  if (task.status === 'done' || task.status === 'error' || task.status === 'cancelled') return;
  updateTransfer(taskId, {
    status: 'confirm_relay',
    relayConfirm: detail,
    onConfirmRelay: onConfirm,
    cancel: undefined,
    bytesPerSecond: 0,
    cancelling: false
  });
}

export function confirmRelayTransfer(taskId: string): void {
  const task = tasks.find((t) => t.id === taskId);
  if (!task || task.status !== 'confirm_relay' || !task.onConfirmRelay) return;
  const retry = task.onConfirmRelay;
  updateTransfer(taskId, {
    status: 'active',
    onConfirmRelay: undefined,
    relayConfirm: undefined,
    cancel: undefined,
    message: '正在走中转继续发送…'
  });
  try {
    retry();
  } catch (err: any) {
    failTransfer(taskId, err?.message || '中转发送失败');
  }
}

function clearCancelReconcileTimer(taskId: string): void {
  const timer = cancelReconcileTimers.get(taskId);
  if (timer !== undefined) {
    clearTimeout(timer);
    cancelReconcileTimers.delete(taskId);
  }
}

function removePendingCancel(taskId: string): void {
  const entry = pendingCancelTasks.get(taskId);
  if (!entry) return;
  clearTimeout(entry.timer);
  pendingCancelTasks.delete(taskId);
}

function registerPendingCancel(task: TransferTask): void {
  removePendingCancel(task.id);
  const scopePrefix = normalizePrefix(task.scopePrefix);
  const timer = setTimeout(() => {
    const entry = pendingCancelTasks.get(task.id);
    if (!entry || entry.timer !== timer) return;
    pendingCancelTasks.delete(task.id);
    // Publish a fresh snapshot so TransferDock recomputes its SSE prefixes and closes.
    publish([...tasks]);
  }, PENDING_CANCEL_TTL_MS);
  pendingCancelTasks.set(task.id, {
    taskId: task.id,
    scopePrefix,
    targetMachineId: task.targetMachineId,
    sourceName: task.sourceName ?? task.name,
    sourcePath: task.sourcePath,
    sourceChatId: task.sourceChatId,
    ambiguousSeen: task.ambiguousSeen === true,
    timer
  });
}

function pendingCancelPrefixes(): string[] {
  const prefixes = new Set<string>();
  for (const entry of pendingCancelTasks.values()) prefixes.add(entry.scopePrefix);
  return [...prefixes];
}

export function dismissTransfer(taskId: string): void {
  clearCancelReconcileTimer(taskId);
  speedMeta.delete(taskId);
  publish(tasks.filter((t) => t.id !== taskId));
}

async function cancelServerJobTask(taskId: string): Promise<void> {
  const task = tasks.find((t) => t.id === taskId);
  if (!task || !task.serverJobId) return;
  if (task.status === 'done' || task.status === 'error' || task.status === 'cancelled') {
    updateTransfer(taskId, {
      cancelling: false,
      cancelRequested: false,
      serverCancelDispatched: false
    });
    return;
  }
  if (task.serverCancelDispatched && task.cancelling) return;
  clearCancelReconcileTimer(taskId);
  updateTransfer(taskId, {
    cancelling: true,
    cancelRequested: true,
    serverCancelDispatched: true,
    message: '正在取消…'
  });
  try {
    const data = await cancelPeerJob(task.serverJobId, task.scopePrefix);
    const current = tasks.find((t) => t.id === taskId);
    if (!current) return;
    const job = data?.job ?? data;
    if (job && typeof job === 'object') {
      applyServerJobToTask(taskId, job);
      const after = tasks.find((t) => t.id === taskId);
      if (after && after.status === 'active') {
        updateTransfer(taskId, {
          cancelling: false,
          cancelRequested: false,
          serverCancelDispatched: false,
          message: '取消失败，传输仍在进行'
        });
      } else if (after) {
        updateTransfer(taskId, {
          cancelling: false,
          cancelRequested: false,
          serverCancelDispatched: false
        });
      }
    } else {
      updateTransfer(taskId, {
        status: 'cancelled',
        cancelling: false,
        cancelRequested: false,
        serverCancelDispatched: false,
        cancel: undefined,
        onConfirmRelay: undefined,
        relayConfirm: undefined,
        message: undefined,
        error: undefined,
        bytesPerSecond: 0
      });
    }
  } catch (err: any) {
    clearCancelReconcileTimer(taskId);
    const current = tasks.find((t) => t.id === taskId);
    if (
      current &&
      current.status !== 'done' &&
      current.status !== 'error' &&
      current.status !== 'cancelled'
    ) {
      updateTransfer(taskId, {
        cancelling: false,
        cancelRequested: false,
        serverCancelDispatched: false,
        message: '取消失败，传输仍在进行'
      });
    }
    notice(`取消传输失败：${err?.message || '请稍后重试'}`);
  }
}

function startCancelReconcile(taskId: string): void {
  clearCancelReconcileTimer(taskId);
  void runCancelReconcileAttempt(taskId, 0);
}

async function runCancelReconcileAttempt(taskId: string, attempt: number): Promise<void> {
  const current = tasks.find((t) => t.id === taskId);
  if (!current || current.status !== 'active' || current.cancelRequested !== true) return;
  if (current.serverJobId) {
    if (!current.serverCancelDispatched) void cancelServerJobTask(taskId);
    return;
  }
  if (!scopeBaselineVerified.has(normalizePrefix(current.scopePrefix))) {
    // Without a verified pre-send baseline, field matching is forbidden. Do not query
    // or register a late-cancel hook that could later kill a pre-existing remote job.
    const message = '取消请求已发出，但未能确认服务端任务状态，请检查目标机器。';
    updateTransfer(taskId, {
      status: 'error',
      error: message,
      cancelling: false,
      cancelRequested: false,
      serverCancelDispatched: false,
      cancel: undefined,
      onConfirmRelay: undefined,
      relayConfirm: undefined,
      bytesPerSecond: 0,
      message: undefined
    });
    notice(message);
    return;
  }
  let jobs: any[] | null = null;
  try {
    jobs = await fetchServerJobs(current.scopePrefix);
  } catch {
    jobs = null;
  }
  const afterFetch = tasks.find((t) => t.id === taskId);
  if (!afterFetch || afterFetch.status !== 'active' || afterFetch.cancelRequested !== true) {
    return;
  }
  if (afterFetch.serverJobId) {
    if (!afterFetch.serverCancelDispatched) void cancelServerJobTask(taskId);
    return;
  }
  if (jobs !== null) {
    const match = findMatchingServerJobForTask(afterFetch, jobs);
    if (match.kind === 'found') {
      applyServerJobToTask(taskId, match.job);
      return;
    }
  }
  if (attempt === 0) {
    const timer = setTimeout(() => {
      cancelReconcileTimers.delete(taskId);
      void runCancelReconcileAttempt(taskId, 1);
    }, 150);
    cancelReconcileTimers.set(taskId, timer);
    return;
  }
  const latest = tasks.find((t) => t.id === taskId);
  if (!latest || latest.status !== 'active' || latest.cancelRequested !== true || latest.serverJobId) {
    return;
  }
  // Two empty/unconfirmed GETs cannot prove the server did not create a job later.
  // Never fake `cancelled`: surface an honest warning and keep a bounded late-cancel hook.
  const message = '取消请求已发出，但未能确认服务端任务状态，请检查目标机器。';
  registerPendingCancel(latest);
  updateTransfer(taskId, {
    status: 'error',
    error: message,
    cancelling: false,
    cancelRequested: false,
    serverCancelDispatched: false,
    cancel: undefined,
    onConfirmRelay: undefined,
    relayConfirm: undefined,
    bytesPerSecond: 0,
    message: undefined
  });
  notice(message);
}

export function cancelTransfer(taskId: string): void {
  const task = tasks.find((t) => t.id === taskId);
  if (!task) return;
  if (task.status === 'done' || task.status === 'error' || task.status === 'cancelled') {
    dismissTransfer(taskId);
    return;
  }
  if (task.kind === 'send') {
    if (task.serverJobId) {
      void cancelServerJobTask(taskId);
      return;
    }
    if (task.postDispatched !== true) {
      // POST /send was never dispatched (e.g. still awaiting the pre-send baseline).
      // No remote task can exist: cancel purely locally with zero remote side effects.
      clearCancelReconcileTimer(taskId);
      const cancelFn = task.cancel;
      updateTransfer(taskId, {
        status: 'cancelled',
        percent: 0,
        cancelling: false,
        cancelRequested: false,
        serverCancelDispatched: false,
        streamingStarted: false,
        cancel: undefined,
        onConfirmRelay: undefined,
        relayConfirm: undefined,
        bytesPerSecond: 0,
        error: undefined,
        message: undefined
      });
      try {
        cancelFn?.();
      } catch {
        /* ignore abort errors */
      }
      return;
    }
    if (task.status === 'confirm_relay') {
      updateTransfer(taskId, {
        status: 'cancelled',
        cancel: undefined,
        onConfirmRelay: undefined,
        relayConfirm: undefined,
        cancelling: false,
        cancelRequested: false,
        serverCancelDispatched: false,
        bytesPerSecond: 0,
        error: undefined,
        message: undefined
      });
      return;
    }
    if (task.cancelRequested && task.cancelling) return;
    // No jobId yet: never claim cancelled before verifying the server task.
    const cancelFn = task.cancel;
    updateTransfer(taskId, {
      cancelling: true,
      cancelRequested: true,
      serverCancelDispatched: false,
      message: '正在取消…',
      error: undefined
    });
    try {
      cancelFn?.();
    } catch {
      /* ignore abort errors */
    }
    startCancelReconcile(taskId);
    return;
  }
  const cancelFn = task.cancel;
  updateTransfer(taskId, {
    status: 'cancelled',
    cancel: undefined,
    onConfirmRelay: undefined,
    relayConfirm: undefined,
    cancelling: false,
    cancelRequested: false,
    serverCancelDispatched: false,
    bytesPerSecond: 0,
    error: undefined,
    message: undefined
  });
  try {
    cancelFn?.();
  } catch {
    /* ignore abort errors */
  }
  if (task.serverJobId) {
    void cancelPeerJob(task.serverJobId, task.scopePrefix).catch(() => undefined);
  }
}

export function getTransferTask(taskId: string): TransferTask | undefined {
  return tasks.find((t) => t.id === taskId);
}

/* -------------------------------------------------------------------------- */
/* Server job normalization + SSE event application                           */
/* -------------------------------------------------------------------------- */

export function channelFromRoute(route?: string | null): TransferChannel | undefined {
  const raw = (route || '').trim().toLowerCase();
  if (!raw) return undefined;
  if (raw.includes('overlay') || raw.includes('tailscale')) return 'tailscale';
  if (raw.includes('lan')) return 'lan';
  if (raw.includes('relay') || raw.includes('tunnel')) return 'relay';
  if (raw.includes('http') || raw.includes('direct') || raw.includes('p2p')) return 'direct';
  return undefined;
}

export function channelLabel(channel?: TransferChannel | string | null): string {
  switch (channel) {
    case 'tailscale':
      return 'Tailscale 0流量';
    case 'lan':
      return '局域网直连';
    case 'relay':
      return '中转';
    case 'direct':
      return '直连';
    case 'auto':
      return '智能择路';
    default:
      return '';
  }
}

export function formatSpeed(bytesPerSecond?: number | null): string {
  const value =
    typeof bytesPerSecond === 'number' && Number.isFinite(bytesPerSecond) && bytesPerSecond > 0
      ? bytesPerSecond
      : 0;
  return `${(value / (1024 * 1024)).toFixed(2)} MB/s`;
}

interface NormalizedServerJob {
  readonly patch: Partial<TransferTask> & { readonly serverJobId?: string };
  readonly jobId?: string;
  readonly direction?: 'send' | 'upload_to_machine';
  readonly targetMachineId?: string;
  readonly filename?: string;
  readonly sourceChatId?: string | null;
  readonly sourcePath?: string | null;
  readonly createdAtMs?: number;
  readonly status?: TransferStatus;
}

function normalizeServerJobPatch(job: any): NormalizedServerJob {
  if (!job || typeof job !== 'object') return { patch: {} };
  const jobId = typeof job.jobId === 'string' && job.jobId.trim() ? job.jobId : undefined;
  const loaded =
    typeof job.transferredBytes === 'number' && Number.isFinite(job.transferredBytes)
      ? Math.max(0, job.transferredBytes)
      : undefined;
  const total =
    typeof job.sizeBytes === 'number' && Number.isFinite(job.sizeBytes)
      ? Math.max(0, job.sizeBytes)
      : undefined;
  const speed =
    typeof job.bytesPerSecond === 'number' && Number.isFinite(job.bytesPerSecond)
      ? Math.max(0, job.bytesPerSecond)
      : undefined;
  const filename = typeof job.filename === 'string' && job.filename.trim() ? job.filename : undefined;
  const targetLabel =
    typeof job.targetLabel === 'string' && job.targetLabel.trim() ? job.targetLabel : undefined;
  const targetMachineId =
    typeof job.targetMachineId === 'string' && job.targetMachineId.trim()
      ? job.targetMachineId
      : undefined;
  const direction =
    job.direction === 'send' || job.direction === 'upload_to_machine' ? job.direction : undefined;
  const sourceChatId =
    typeof job.sourceChatId === 'string' ? job.sourceChatId : job.sourceChatId === null ? null : undefined;
  const sourcePath =
    typeof job.sourcePath === 'string' ? job.sourcePath : job.sourcePath === null ? null : undefined;
  const createdAtMs =
    typeof job.createdAt === 'string' && Number.isFinite(Date.parse(job.createdAt))
      ? Date.parse(job.createdAt)
      : undefined;
  const channel = channelFromRoute(typeof job.routeUsed === 'string' ? job.routeUsed : undefined);
  const statusRaw = typeof job.status === 'string' ? job.status.toLowerCase() : '';
  let status: TransferStatus | undefined;
  if (statusRaw === 'completed') status = 'done';
  else if (statusRaw === 'failed') status = 'error';
  else if (statusRaw === 'cancelled') status = 'cancelled';
  else if (statusRaw === 'preparing' || statusRaw === 'running') status = 'active';
  const errorMessage =
    status === 'error'
      ? typeof job.error === 'string' && job.error.trim()
        ? job.error
        : typeof job.errorCode === 'string' && job.errorCode.trim()
          ? job.errorCode
          : '传输失败'
      : undefined;
  const percent =
    status === 'done'
      ? 100
      : total !== undefined && total > 0 && loaded !== undefined
        ? Math.max(0, Math.min(100, (loaded / total) * 100))
        : undefined;
  const patch: Partial<TransferTask> & { readonly serverJobId?: string } = {
    ...(jobId ? { serverJobId: jobId } : {}),
    ...(direction ? { direction } : {}),
    ...(filename ? { name: filename } : {}),
    ...(targetLabel ? { targetLabel } : {}),
    ...(targetMachineId ? { targetMachineId } : {}),
    ...(loaded !== undefined ? { loaded } : {}),
    ...(total !== undefined ? { total } : {}),
    ...(percent !== undefined ? { percent } : {}),
    ...(speed !== undefined ? { bytesPerSecond: speed } : {}),
    ...(channel ? { channel } : {}),
    ...(status ? { status } : {}),
    ...(errorMessage ? { error: errorMessage } : {})
  };
  return {
    patch,
    jobId,
    direction,
    targetMachineId,
    filename,
    sourceChatId,
    sourcePath,
    createdAtMs,
    status
  };
}

function bothJobFieldsPresent(a: unknown, b: unknown): boolean {
  return a !== undefined && a !== null && b !== undefined && b !== null;
}

interface UnboundLocalCandidate {
  readonly taskId: string;
  readonly pendingCancel: boolean;
  readonly scopePrefix?: string;
  readonly targetMachineId?: string;
  readonly sourceName: string;
  readonly sourcePath?: string | null;
  readonly sourceChatId?: string | null;
  readonly ambiguousSeen: boolean;
}

interface NormalizedJobEntry {
  readonly raw: any;
  readonly normalized: NormalizedServerJob;
}

function isTerminalStatus(status?: TransferStatus): boolean {
  return status === 'done' || status === 'error' || status === 'cancelled';
}

function seenHistoricalForScope(scopePrefix: string): Set<string> {
  const key = normalizePrefix(scopePrefix);
  let set = seenHistoricalJobIds.get(key);
  if (!set) {
    set = new Set();
    seenHistoricalJobIds.set(key, set);
  }
  return set;
}

function markSeenHistorical(jobId: string, scopePrefix: string): void {
  seenHistoricalForScope(scopePrefix).add(jobId);
}

function isSeenHistorical(jobId: string, scopePrefix: string): boolean {
  return seenHistoricalForScope(scopePrefix).has(jobId);
}

function knownInFlightMap(scopePrefix: string): Map<string, NormalizedJobEntry> {
  const key = normalizePrefix(scopePrefix);
  let map = knownInFlightJobsByScope.get(key);
  if (!map) {
    map = new Map();
    knownInFlightJobsByScope.set(key, map);
  }
  return map;
}

function ambiguousJobIdsForScope(scopePrefix: string): Set<string> {
  const key = normalizePrefix(scopePrefix);
  let set = ambiguousJobIdsByScope.get(key);
  if (!set) {
    set = new Set();
    ambiguousJobIdsByScope.set(key, set);
  }
  return set;
}

function isAmbiguousJob(jobId: string, scopePrefix: string): boolean {
  return ambiguousJobIdsForScope(scopePrefix).has(jobId);
}

function scopeHasOtherLocalUnboundSendCandidate(
  scopePrefix: string,
  excludeTaskId?: string
): boolean {
  const scope = normalizePrefix(scopePrefix);
  for (const task of tasks) {
    if (task.id === excludeTaskId) continue;
    if (task.kind !== 'send' || task.direction !== 'send') continue;
    if (task.postDispatched !== true) continue;
    if (task.serverJobId || task.status !== 'active') continue;
    if (normalizePrefix(task.scopePrefix) === scope) return true;
  }
  for (const entry of pendingCancelTasks.values()) {
    if (entry.taskId === excludeTaskId) continue;
    if (normalizePrefix(entry.scopePrefix) === scope) return true;
  }
  return false;
}

/**
 * Snapshots pre-existing server jobs once per scope before the first POST /send.
 * Every jobId already present on the server (including post-refresh in-flight jobs)
 * is marked historical so the upcoming preflight send can never claim it.
 */
export function ensureScopeBaselineBeforeSend(
  scopePrefix?: string,
  excludeTaskId?: string
): Promise<void> {
  const scope = normalizePrefix(scopePrefix);
  if (scopeBaselineVerified.has(scope) || scopeLegacyNoJobsEndpoint.has(scope)) {
    return Promise.resolve();
  }
  const existing = scopeBaselinePromises.get(scope);
  if (existing) return existing;
  if (scopeHasOtherLocalUnboundSendCandidate(scope, excludeTaskId)) return Promise.resolve();
  let promise!: Promise<void>;
  promise = (async () => {
    try {
      const jobs = await fetchServerJobsStrict(scope);
      const entries = normalizeJobEntries(jobs);
      refreshKnownInFlightSnapshot(entries, scope, true);
      scopeBaselineVerified.add(scope);
    } catch (err: any) {
      if (err?.status === 404 || err?.status === 415) {
        scopeLegacyNoJobsEndpoint.add(scope);
      }
    } finally {
      if (scopeBaselinePromises.get(scope) === promise) scopeBaselinePromises.delete(scope);
    }
  })();
  scopeBaselinePromises.set(scope, promise);
  return promise;
}

function candidateFromTask(task: TransferTask): UnboundLocalCandidate {
  return {
    taskId: task.id,
    pendingCancel: false,
    scopePrefix: task.scopePrefix,
    targetMachineId: task.targetMachineId,
    sourceName: task.sourceName ?? task.name,
    sourcePath: task.sourcePath,
    sourceChatId: task.sourceChatId,
    ambiguousSeen: task.ambiguousSeen === true
  };
}

function candidateFromPendingCancel(entry: PendingCancelEntry): UnboundLocalCandidate {
  return {
    taskId: entry.taskId,
    pendingCancel: true,
    scopePrefix: entry.scopePrefix,
    targetMachineId: entry.targetMachineId,
    sourceName: entry.sourceName,
    sourcePath: entry.sourcePath,
    sourceChatId: entry.sourceChatId,
    ambiguousSeen: entry.ambiguousSeen === true
  };
}

function localUnboundCandidates(scopePrefix: string): UnboundLocalCandidate[] {
  const scope = normalizePrefix(scopePrefix);
  const out: UnboundLocalCandidate[] = [];
  for (const task of tasks) {
    if (task.kind !== 'send' || task.direction !== 'send') continue;
    if (task.postDispatched !== true) continue;
    if (task.serverJobId || task.status !== 'active') continue;
    if (normalizePrefix(task.scopePrefix) !== scope) continue;
    out.push(candidateFromTask(task));
  }
  for (const entry of pendingCancelTasks.values()) {
    if (normalizePrefix(entry.scopePrefix) !== scope) continue;
    out.push(candidateFromPendingCancel(entry));
  }
  return out;
}

function candidateMatchesServerJob(
  candidate: UnboundLocalCandidate,
  job: NormalizedServerJob,
  scopePrefix: string
): boolean {
  if (normalizePrefix(candidate.scopePrefix) !== scopePrefix) return false;
  if (!job.jobId || job.direction !== 'send') return false;
  if (!job.targetMachineId || !job.filename) return false;
  if (candidate.targetMachineId !== job.targetMachineId) return false;
  if (candidate.sourceName !== job.filename) return false;
  if (
    bothJobFieldsPresent(candidate.sourcePath, job.sourcePath) &&
    candidate.sourcePath !== job.sourcePath
  ) {
    return false;
  }
  if (
    bothJobFieldsPresent(candidate.sourceChatId, job.sourceChatId) &&
    candidate.sourceChatId !== job.sourceChatId
  ) {
    return false;
  }
  return true;
}

function isBindableInFlightJob(job: NormalizedServerJob, scopePrefix: string): boolean {
  if (!scopeBaselineVerified.has(scopePrefix) || scopeBaselinePromises.has(scopePrefix)) {
    return false;
  }
  return Boolean(
    job.jobId &&
      job.direction === 'send' &&
      job.status === 'active' &&
      !claimedServerJobIds.has(job.jobId) &&
      !isSeenHistorical(job.jobId, scopePrefix) &&
      !isAmbiguousJob(job.jobId, scopePrefix)
  );
}

function normalizeJobEntries(jobsList: readonly any[]): NormalizedJobEntry[] {
  const entries: NormalizedJobEntry[] = [];
  for (const raw of jobsList) {
    const normalized = normalizeServerJobPatch(raw);
    if (normalized.jobId) entries.push({ raw, normalized });
  }
  return entries;
}

function markCandidateAmbiguous(
  candidate: UnboundLocalCandidate,
  jobIds: readonly string[],
  scopePrefix: string
): void {
  const ambiguous = ambiguousJobIdsForScope(scopePrefix);
  for (const jobId of jobIds) ambiguous.add(jobId);
  if (candidate.pendingCancel) {
    const entry = pendingCancelTasks.get(candidate.taskId);
    if (entry) entry.ambiguousSeen = true;
    return;
  }
  const task = tasks.find((item) => item.id === candidate.taskId);
  if (task && !task.ambiguousSeen) {
    updateTransfer(candidate.taskId, { ambiguousSeen: true });
  }
}

function refreshKnownInFlightSnapshot(
  entries: readonly NormalizedJobEntry[],
  scopePrefix: string,
  markAllSeen = false
): void {
  const scope = normalizePrefix(scopePrefix);
  const previous = knownInFlightMap(scope);
  const nextActive = new Map<string, NormalizedJobEntry>();
  const candidates = localUnboundCandidates(scope);
  for (const entry of entries) {
    const jobId = entry.normalized.jobId!;
    if (entry.normalized.status === 'active') {
      nextActive.set(jobId, entry);
      if (markAllSeen) {
        markSeenHistorical(jobId, scope);
      } else if (
        !candidates.some((candidate) =>
          candidateMatchesServerJob(candidate, entry.normalized, scope)
        )
      ) {
        markSeenHistorical(jobId, scope);
      }
    } else {
      markSeenHistorical(jobId, scope);
    }
  }
  for (const oldId of previous.keys()) {
    if (!nextActive.has(oldId)) markSeenHistorical(oldId, scope);
  }
  knownInFlightJobsByScope.set(scope, nextActive);
}

function markAmbiguousWhenMultiple(
  candidate: UnboundLocalCandidate,
  matchingEntries: readonly NormalizedJobEntry[],
  scopePrefix: string
): boolean {
  if (matchingEntries.length < 2) return false;
  markCandidateAmbiguous(
    candidate,
    matchingEntries.map((entry) => entry.normalized.jobId!),
    scopePrefix
  );
  return true;
}

function evaluateAmbiguityForScope(scopePrefix: string): void {
  const scope = normalizePrefix(scopePrefix);
  const candidates = localUnboundCandidates(scope);
  if (candidates.length === 0) return;
  const entries = [...knownInFlightMap(scope).values()].filter(
    (entry) =>
      entry.normalized.status === 'active' &&
      Boolean(entry.normalized.jobId) &&
      entry.normalized.direction === 'send' &&
      !isSeenHistorical(entry.normalized.jobId!, scope) &&
      !claimedServerJobIds.has(entry.normalized.jobId!)
  );
  if (entries.length < 2) return;
  for (const candidate of candidates) {
    if (candidate.ambiguousSeen) continue;
    const matching = entries.filter((entry) =>
      candidateMatchesServerJob(candidate, entry.normalized, scope)
    );
    markAmbiguousWhenMultiple(candidate, matching, scope);
  }
}

function bindKnownInFlightJobs(
  scopePrefix: string,
  seedStatus?: TransferStatus
): TransferStatus | undefined {
  const scope = normalizePrefix(scopePrefix);
  let lastStatus = seedStatus;
  evaluateAmbiguityForScope(scope);
  const candidates = localUnboundCandidates(scope).filter((candidate) => !candidate.ambiguousSeen);
  if (candidates.length === 0) return lastStatus;
  const bindableEntries = [...knownInFlightMap(scope).values()].filter((entry) =>
    isBindableInFlightJob(entry.normalized, scope)
  );
  if (bindableEntries.length === 0) return lastStatus;
  const jobsByCandidate = new Map<string, NormalizedJobEntry[]>();
  for (const candidate of candidates) {
    const matchingJobs = bindableEntries.filter((entry) =>
      candidateMatchesServerJob(candidate, entry.normalized, scope)
    );
    if (markAmbiguousWhenMultiple(candidate, matchingJobs, scope)) continue;
    if (matchingJobs.length === 1) jobsByCandidate.set(candidate.taskId, matchingJobs);
  }
  const eligibleCandidates = localUnboundCandidates(scope).filter(
    (candidate) => !candidate.ambiguousSeen
  );
  for (const entry of bindableEntries) {
    const jobId = entry.normalized.jobId!;
    if (!isBindableInFlightJob(entry.normalized, scope)) continue;
    const matchingCandidates = eligibleCandidates.filter((candidate) =>
      candidateMatchesServerJob(candidate, entry.normalized, scope)
    );
    if (matchingCandidates.length !== 1) continue;
    const candidate = matchingCandidates[0]!;
    const candidateJobs = jobsByCandidate.get(candidate.taskId) ?? [];
    if (
      candidateJobs.length !== 1 ||
      candidateJobs[0]!.normalized.jobId !== jobId
    ) {
      continue;
    }
    const status = candidate.pendingCancel
      ? bindPendingCancelJob(candidate.taskId, entry.raw, scope)
      : applyServerJobToTask(candidate.taskId, entry.raw);
    if (status) lastStatus = status;
  }
  return lastStatus;
}

function bindPendingCancelJob(
  taskId: string,
  rawJob: any,
  scopePrefix: string
): TransferStatus | undefined {
  const entry = pendingCancelTasks.get(taskId);
  const normalized = normalizeServerJobPatch(rawJob);
  const jobId = normalized.jobId;
  if (!entry || !jobId) return undefined;
  removePendingCancel(taskId);
  claimedServerJobIds.add(jobId);
  const existing = tasks.find((t) => t.id === taskId);
  if (!existing) {
    void cancelPeerJob(jobId, scopePrefix).catch((err: any) => {
      notice(`取消传输失败：${err?.message || '请稍后重试'}`);
    });
    publish([...tasks]);
    return undefined;
  }
  updateTransfer(taskId, {
    status: 'active',
    serverJobId: jobId,
    cancelRequested: true,
    cancelling: true,
    serverCancelDispatched: false,
    error: undefined,
    message: '正在取消…'
  });
  return applyServerJobToTask(taskId, rawJob);
}

function findMatchingServerJobForTask(
  task: TransferTask,
  jobsList: readonly any[]
):
  | { readonly kind: 'found'; readonly job: any }
  | { readonly kind: 'none' }
  | { readonly kind: 'ambiguous' } {
  const scopePrefix = normalizePrefix(task.scopePrefix);
  const entries = normalizeJobEntries(jobsList);
  refreshKnownInFlightSnapshot(entries, scopePrefix);
  evaluateAmbiguityForScope(scopePrefix);
  const candidates = localUnboundCandidates(scopePrefix);
  const candidate = candidates.find(
    (local) => local.taskId === task.id && !local.pendingCancel
  );
  if (!candidate || candidate.ambiguousSeen) return { kind: 'ambiguous' };
  const matchingForTask = [...knownInFlightMap(scopePrefix).values()].filter(
    (entry) =>
      isBindableInFlightJob(entry.normalized, scopePrefix) &&
      candidateMatchesServerJob(candidate, entry.normalized, scopePrefix)
  );
  if (matchingForTask.length === 0) return { kind: 'none' };
  if (markAmbiguousWhenMultiple(candidate, matchingForTask, scopePrefix)) {
    return { kind: 'ambiguous' };
  }
  const match = matchingForTask[0]!;
  const matchingCandidates = candidates.filter(
    (local) =>
      !local.ambiguousSeen &&
      candidateMatchesServerJob(local, match.normalized, scopePrefix)
  );
  if (matchingCandidates.length !== 1 || matchingCandidates[0]!.taskId !== task.id) {
    return { kind: 'ambiguous' };
  }
  return { kind: 'found', job: match.raw };
}

export function applyServerJobToTask(taskId: string, job: any): TransferStatus | undefined {
  const normalized = normalizeServerJobPatch(job);
  const patch = normalized.patch;
  const jobId = patch.serverJobId;
  const current = tasks.find((t) => t.id === taskId);
  if (!current) return undefined;
  if (jobId) claimedServerJobIds.add(jobId);
  if (current.status === 'done' || current.status === 'error' || current.status === 'cancelled') {
    return current.status;
  }
  const status = patch.status ?? current.status;
  if (jobId && isTerminalStatus(status)) {
    const scope = normalizePrefix(current.scopePrefix ?? apiUrl(''));
    knownInFlightMap(scope).delete(jobId);
    markSeenHistorical(jobId, scope);
  }
  const pendingCancel = current.cancelRequested === true;
  if (status === 'done' || status === 'cancelled' || status === 'error') {
    clearCancelReconcileTimer(taskId);
  }
  const next: TransferTask = {
    ...current,
    ...patch,
    ...(jobId ? { serverJobId: jobId } : {}),
    status,
    percent: status === 'done' ? 100 : (patch.percent ?? current.percent),
    bytesPerSecond: status === 'active' ? (patch.bytesPerSecond ?? current.bytesPerSecond) : 0,
    ...(status === 'active'
      ? pendingCancel
        ? { cancelling: true, message: current.message || '正在取消…' }
        : { message: undefined, cancelling: false }
      : {}),
    ...(status === 'done' || status === 'cancelled' || status === 'error'
      ? {
          cancel: undefined,
          onConfirmRelay: undefined,
          relayConfirm: undefined,
          cancelling: false,
          cancelRequested: false,
          serverCancelDispatched: false,
          ...(status === 'done' || status === 'cancelled'
            ? { error: undefined, message: undefined }
            : {})
        }
      : {}),
    updatedAt: Date.now()
  };
  publish(tasks.map((t) => (t.id === taskId ? next : t)));
  if (status === 'active' && pendingCancel && jobId && !current.serverCancelDispatched) {
    void cancelServerJobTask(taskId);
  }
  return status;
}

export function reconcileServerJobs(
  jobsList: readonly any[],
  prefix?: string
): TransferStatus | undefined {
  if (!Array.isArray(jobsList)) return undefined;
  const scopePrefix = normalizePrefix(prefix ?? apiUrl(''));
  const entries = normalizeJobEntries(jobsList);
  let lastStatus: TransferStatus | undefined;
  for (const entry of entries) {
    const jobId = entry.normalized.jobId!;
    const bound = tasks.find(
      (task) => task.serverJobId === jobId && normalizePrefix(task.scopePrefix) === scopePrefix
    );
    if (!bound) continue;
    if (isTerminalStatus(entry.normalized.status)) {
      markSeenHistorical(jobId, scopePrefix);
    }
    const status = applyServerJobToTask(bound.id, entry.raw);
    if (status) lastStatus = status;
  }
  refreshKnownInFlightSnapshot(entries, scopePrefix);
  return bindKnownInFlightJobs(scopePrefix, lastStatus);
}

export function applyServerJobUpdate(job: any, prefix?: string): TransferStatus | undefined {
  if (!job || typeof job !== 'object') return undefined;
  const scopePrefix = normalizePrefix(prefix ?? apiUrl(''));
  const entries = normalizeJobEntries([job]);
  if (entries.length === 0) return undefined;
  const entry = entries[0]!;
  const jobId = entry.normalized.jobId!;
  const bound = tasks.find(
    (task) => task.serverJobId === jobId && normalizePrefix(task.scopePrefix) === scopePrefix
  );
  if (entry.normalized.status === 'active') {
    knownInFlightMap(scopePrefix).set(jobId, entry);
  } else {
    knownInFlightMap(scopePrefix).delete(jobId);
    if (isTerminalStatus(entry.normalized.status)) markSeenHistorical(jobId, scopePrefix);
  }
  if (bound) return applyServerJobToTask(bound.id, entry.raw);
  if (claimedServerJobIds.has(jobId) || isAmbiguousJob(jobId, scopePrefix)) return undefined;
  if (entry.normalized.status !== 'active') return undefined;
  if (localUnboundCandidates(scopePrefix).length === 0) {
    markSeenHistorical(jobId, scopePrefix);
    return undefined;
  }
  return bindKnownInFlightJobs(scopePrefix);
}

/* -------------------------------------------------------------------------- */
/* Streaming XHR uploads                                                       */
/* -------------------------------------------------------------------------- */

export interface UploadProgress {
  readonly loaded: number;
  readonly total: number;
  readonly percent: number;
  readonly bytesPerSecond: number;
}

export interface WorkspaceUploadResponse {
  readonly uploadId: string;
  readonly chatId: string;
  readonly filename: string;
  readonly savedPath: string;
  readonly relativePath: string | null;
  readonly inWorkspace: boolean;
  readonly sizeBytes: number;
  readonly sha256?: string;
  readonly mimeType?: string;
  readonly kind?: string;
  readonly downloadPath?: string;
}

export interface ChatUploadOutcome {
  readonly source: 'workspace' | 'legacy';
  readonly legacyOnly?: boolean;
  readonly hasDiskFallback?: boolean;
  readonly filename: string;
  readonly sizeBytes: number;
  readonly mimeType: string;
  readonly attachmentId?: string;
  readonly upload?: WorkspaceUploadResponse;
}

export interface ChatUploadOptions {
  readonly chatId: string;
  readonly file: File;
  readonly targetSubdir?: string;
  readonly overwrite?: boolean;
  readonly legacyFallback?: boolean;
  readonly basePrefix?: string;
  readonly taskId?: string;
  readonly onProgress?: (progress: UploadProgress) => void;
}

export function isLegacyRouteMissingError(
  status?: number,
  code?: string
): boolean {
  if (status === 415 && code === 'json_required') return true;
  if (
    status === 404 &&
    code !== 'chat_not_found' &&
    code !== 'workspace_path_not_found' &&
    code !== 'machine_not_found'
  ) {
    return true;
  }
  return false;
}

export function isLegacyStreamUploadUnsupportedError(err: any): boolean {
  return Boolean(err && isLegacyRouteMissingError(err.status, err.code));
}

export function xhrStreamUpload(input: {
  readonly url: string;
  readonly method?: string;
  readonly file: File;
  readonly headers?: Readonly<Record<string, string>>;
  readonly taskId?: string;
  readonly onProgress?: (progress: UploadProgress) => void;
}): Promise<{ status: number; data: any }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;
    const tracker = { lastAt: Date.now(), lastLoaded: 0, bps: 0 };
    const fail = (err: any) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const emit = (loaded: number, total: number, forceTotal?: boolean) => {
      const nowMs = Date.now();
      const dt = (nowMs - tracker.lastAt) / 1000;
      const db = loaded - tracker.lastLoaded;
      if (dt > 0 && db >= 0) {
        const instant = db / dt;
        tracker.bps = tracker.bps > 0 ? tracker.bps * 0.6 + instant * 0.4 : instant;
        tracker.lastAt = nowMs;
        tracker.lastLoaded = loaded;
      }
      const totalBytes = total > 0 ? total : input.file.size;
      const percent =
        totalBytes > 0 ? Math.min(100, Math.round((loaded / totalBytes) * 1000) / 10) : forceTotal ? 100 : 0;
      if (input.taskId) progressTransfer(input.taskId, loaded, totalBytes, tracker.bps);
      input.onProgress?.({
        loaded,
        total: totalBytes,
        percent,
        bytesPerSecond: tracker.bps
      });
    };
    xhr.open(input.method || 'POST', input.url, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', 'application/x-sidera-stream');
    xhr.setRequestHeader('X-Sidera-Client', 'ui');
    xhr.setRequestHeader('X-Filename', encodeURIComponent(input.file.name));
    if (input.file.type) xhr.setRequestHeader('X-Client-Mime', input.file.type);
    for (const [key, value] of Object.entries(input.headers || {})) {
      xhr.setRequestHeader(key, value);
    }
    xhr.upload.onprogress = (event: ProgressEvent) => {
      emit(event.loaded, event.total);
    };
    xhr.onload = () => {
      if (settled) return;
      settled = true;
      let payload: any = null;
      try {
        payload = xhr.responseText ? JSON.parse(xhr.responseText) : null;
      } catch {
        payload = null;
      }
      const status = xhr.status;
      if (status >= 200 && status < 300) {
        emit(input.file.size, input.file.size, true);
        resolve({
          status,
          data: payload && typeof payload === 'object' && 'data' in payload ? payload.data : payload
        });
        return;
      }
      const code =
        typeof payload?.error === 'string'
          ? payload.error
          : typeof payload?.error?.code === 'string'
            ? payload.error.code
            : undefined;
      const message =
        typeof payload?.message === 'string'
          ? payload.message
          : typeof payload?.error === 'string'
            ? payload.error
            : xhr.statusText || `上传失败（${status}）`;
      reject(Object.assign(new Error(message), { status, code, detail: payload }));
    };
    xhr.onerror = () => fail(Object.assign(new Error('网络连接中断，上传失败'), { status: 0, code: 'network_error' }));
    xhr.onabort = () =>
      fail(
        Object.assign(new Error('已取消上传'), {
          status: 0,
          code: 'aborted',
          name: 'TransferCancelledError'
        })
      );
    xhr.ontimeout = () => fail(Object.assign(new Error('上传超时，请重试'), { status: 0, code: 'timeout' }));
    if (input.taskId) {
      setTransferCancel(input.taskId, () => {
        if (!settled) {
          try {
            xhr.abort();
          } catch {
            /* ignore */
          }
        }
      });
    }
    try {
      xhr.send(input.file);
    } catch (err: any) {
      fail(Object.assign(new Error(err?.message || '无法开始上传'), { status: 0, code: 'network_error' }));
    }
  });
}

export async function uploadChatFile(options: ChatUploadOptions): Promise<ChatUploadOutcome> {
  const { chatId, file } = options;
  const prefix = normalizePrefix(options.basePrefix);
  const query: string[] = [];
  if (options.targetSubdir !== undefined) query.push('targetSubdir=' + encodeURIComponent(options.targetSubdir));
  if (options.overwrite) query.push('overwrite=1');
  const baseUrl = prefixedUrl(prefix, 'chats/' + encodeURIComponent(chatId) + '/workspace-uploads');
  const url = baseUrl + (query.length ? (baseUrl.includes('?') ? '&' : '?') + query.join('&') : '');
  try {
    const { data } = await xhrStreamUpload({
      url,
      method: 'POST',
      file,
      taskId: options.taskId,
      onProgress: options.onProgress
    });
    const upload = data as WorkspaceUploadResponse;
    return {
      source: 'workspace',
      legacyOnly: false,
      hasDiskFallback: true,
      filename: upload?.filename || file.name,
      sizeBytes: typeof upload?.sizeBytes === 'number' ? upload.sizeBytes : file.size,
      mimeType: upload?.mimeType || file.type || 'application/octet-stream',
      upload
    };
  } catch (err: any) {
    if (isLegacyStreamUploadUnsupportedError(err)) {
      if (options.legacyFallback === false) {
        throw Object.assign(new Error('当前服务端暂不支持工作区直传，请升级服务端后重试'), {
          status: err.status,
          code: err.code
        });
      }
      const imageLike =
        (file.type || '').toLowerCase().startsWith('image/') || isImageUploadFile(file);
      if (!imageLike) {
        throw Object.assign(
          new Error(
            '当前目标机器服务尚未升级流式上传接口，暂仅支持上传图片；请升级服务后再上传文档或大文件。'
          ),
          { status: err.status, code: err.code }
        );
      }
      let legacyFile = file;
      const type = (file.type || '').toLowerCase();
      const isPng = type === 'image/png' || (type === '' && /\.png$/i.test(file.name));
      if (!isPng) {
        const converted = await convertImageToVisionPng(file);
        if (!converted) {
          throw Object.assign(
            new Error(
              '当前目标机器服务尚未升级流式上传接口，且该图片格式无法转换为 PNG；请升级服务后再上传。'
            ),
            { status: err.status, code: 'legacy_image_convert_failed' }
          );
        }
        legacyFile = converted;
      } else if (!/\.png$/i.test(file.name)) {
        const stem = file.name.replace(/\.[^.]+$/, '') || 'image';
        legacyFile = new File([file], `${stem}.png`, { type: 'image/png' });
      }
      try {
        const attachment = await scopedApi(
          prefix,
          'chats/' + encodeURIComponent(chatId) + '/attachments',
          legacyFile,
          'POST'
        );
        const sizeBytes =
          typeof attachment?.sizeBytes === 'number' ? attachment.sizeBytes : legacyFile.size;
        const outcome: ChatUploadOutcome = {
          source: 'legacy',
          legacyOnly: true,
          hasDiskFallback: false,
          filename: attachment?.filename || legacyFile.name,
          sizeBytes,
          mimeType: attachment?.contentType || legacyFile.type || 'image/png',
          attachmentId: attachment?.attachmentId
        };
        if (options.taskId) progressTransfer(options.taskId, sizeBytes, sizeBytes);
        options.onProgress?.({
          loaded: sizeBytes,
          total: sizeBytes,
          percent: 100,
          bytesPerSecond: 0
        });
        return outcome;
      } catch (legacyErr: any) {
        throw Object.assign(
          new Error(`当前服务暂不支持该文件格式的直传（${file.name}），请升级服务端后重试`),
          { status: legacyErr?.status, code: legacyErr?.code }
        );
      }
    }
    throw err;
  }
}

/* -------------------------------------------------------------------------- */
/* Image helpers: thumbnails + vision-friendly PNG conversion                  */
/* -------------------------------------------------------------------------- */

export const MAX_VISION_SOURCE_BYTES = 15 * 1024 * 1024;
export const MAX_VISION_PNG_BYTES = 4 * 1024 * 1024;

export function isImageUploadFile(file: File): boolean {
  const type = (file.type || '').toLowerCase();
  if (type.startsWith('image/')) return true;
  return /\.(png|jpe?g|webp|gif|heic|heif|bmp|avif|svg)$/i.test(file.name || '');
}

export function isRasterImageFile(file: File): boolean {
  const type = (file.type || '').toLowerCase();
  if (['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif'].includes(type)) return true;
  if (type.startsWith('image/')) return false;
  return /\.(png|jpe?g|webp|gif)$/i.test(file.name || '');
}

export async function convertImageToVisionPng(
  file: File,
  options?: { readonly maxBytes?: number; readonly maxSourceBytes?: number }
): Promise<File | null> {
  const maxBytes = options?.maxBytes ?? MAX_VISION_PNG_BYTES;
  const maxSource = options?.maxSourceBytes ?? MAX_VISION_SOURCE_BYTES;
  if (file.size > maxSource || !isRasterImageFile(file)) return null;
  if (typeof document === 'undefined') return null;
  let source: any = null;
  let objectUrl = '';
  try {
    if (typeof createImageBitmap === 'function') {
      source = await createImageBitmap(file);
    } else if (typeof Image !== 'undefined' && typeof URL.createObjectURL === 'function') {
      objectUrl = URL.createObjectURL(file);
      source = await new Promise<any>((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('image_decode_failed'));
        img.src = objectUrl;
      });
    } else {
      return null;
    }
    const srcW = Number(source?.width || source?.naturalWidth || 0);
    const srcH = Number(source?.height || source?.naturalHeight || 0);
    if (!srcW || !srcH) return null;
    let scale = Math.min(1, 2048 / Math.max(srcW, srcH));
    for (let attempt = 0; attempt < 4; attempt++) {
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(srcW * scale));
      canvas.height = Math.max(1, Math.round(srcH * scale));
      const context = canvas.getContext('2d');
      if (!context || typeof canvas.toBlob !== 'function') return null;
      context.drawImage(source, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) return null;
      if (blob.size <= maxBytes) {
        const stem = (file.name || 'image').replace(/\.[^.]+$/, '') || 'image';
        return new File([blob], `${stem}.png`, { type: 'image/png' });
      }
      if (attempt === 3) return null;
      scale *= 0.65;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (source && typeof source.close === 'function') {
      try {
        source.close();
      } catch {
        /* ignore */
      }
    }
    if (objectUrl && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        /* ignore */
      }
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Peer transfer API client                                                    */
/* -------------------------------------------------------------------------- */

export type PeerPlacement = 'inbox' | 'workspace_relative';

export interface PeerSendInput {
  readonly sourceChatId?: string;
  readonly sourcePath: string;
  readonly targetMachineId: string;
  readonly placement: PeerPlacement;
  readonly targetDirectory?: string;
  readonly targetRelativePath?: string;
  readonly confirmRelay?: boolean;
}

export interface PeerSendOptions {
  readonly basePrefix?: string;
  readonly signal?: AbortSignal;
}

export async function sendPeerTransfer(
  input: PeerSendInput,
  options?: PeerSendOptions
): Promise<{ job?: any; raw?: any }> {
  const prefix = normalizePrefix(options?.basePrefix);
  try {
    const data = await scopedApi(
      prefix,
      'peer-transfer/send',
      input,
      'POST',
      options?.signal ? { signal: options.signal } : undefined
    );
    const job = data?.job ?? data;
    return { job, raw: data };
  } catch (err: any) {
    if (err?.status === 409 && err?.code === 'relay_confirmation_required') {
      const detail = err.detail || {};
      throw Object.assign(Error(err.message || '当前未走通直连，经中转将消耗公网流量。'), {
        status: 409,
        code: 'relay_confirmation_required',
        sizeBytes: detail.sizeBytes,
        softSingleLimitBytes: detail.softSingleLimitBytes,
        detail
      });
    }
    throw err;
  }
}

export async function uploadToMachineStream(options: {
  readonly targetMachineId: string;
  readonly file: File;
  readonly confirmRelay?: boolean;
  readonly basePrefix?: string;
  readonly taskId?: string;
  readonly onProgress?: (progress: UploadProgress) => void;
}): Promise<any> {
  const prefix = normalizePrefix(options.basePrefix);
  const baseUrl = prefixedUrl(prefix, 'peer-transfer/upload-to-machine');
  const separator = baseUrl.includes('?') ? '&' : '?';
  const url =
    baseUrl +
    separator +
    'targetMachineId=' +
    encodeURIComponent(options.targetMachineId) +
    '&confirmRelay=' +
    (options.confirmRelay ? '1' : '0');
  try {
    const { data } = await xhrStreamUpload({
      url,
      method: 'POST',
      file: options.file,
      taskId: options.taskId,
      onProgress: options.onProgress
    });
    return data;
  } catch (err: any) {
    if (err?.status === 409 && err?.code === 'relay_confirmation_required') {
      const detail = err.detail || {};
      throw Object.assign(Error(err.message || '当前未走通直连，经中转将消耗公网流量。'), {
        status: 409,
        code: 'relay_confirmation_required',
        sizeBytes: detail.sizeBytes ?? options.file.size,
        softSingleLimitBytes: detail.softSingleLimitBytes,
        detail
      });
    }
    throw err;
  }
}

export async function cancelPeerJob(jobId: string, basePrefix?: string): Promise<any> {
  return await scopedApi(
    normalizePrefix(basePrefix),
    'peer-transfer/jobs/' + encodeURIComponent(jobId) + '/cancel',
    {},
    'POST'
  );
}

function extractServerJobsList(body: unknown): any[] | null {
  if (Array.isArray(body)) return body;
  if (!body || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  if (Array.isArray(record.data)) return record.data;
  if (Array.isArray(record.jobs)) return record.jobs;
  const data = record.data;
  if (
    data &&
    typeof data === 'object' &&
    Array.isArray((data as Record<string, unknown>).jobs)
  ) {
    return (data as Record<string, unknown>).jobs as any[];
  }
  return null;
}

/**
 * Strictly reads the peer-transfer job list. Only HTTP 200 with a successfully
 * parsed supported array shape yields a list; truncated bodies, parse errors,
 * non-200 statuses and payloads without a real array all throw instead of
 * degrading to an untrustworthy empty list.
 */
export async function fetchServerJobsStrict(basePrefix?: string): Promise<any[]> {
  const url = prefixedUrl(normalizePrefix(basePrefix), 'peer-transfer/jobs');
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { 'X-Sidera-Client': 'ui' }
    });
  } catch (error: any) {
    if (error?.name === 'AbortError') throw error;
    throw Object.assign(Error(error?.message || '网络连接失败'), {
      status: 0,
      code: 'network_error'
    });
  }
  let body: any = null;
  let parseError: any = null;
  try {
    body = await response.json();
  } catch (error: any) {
    parseError = error;
  }
  if (response.status !== 200) {
    const code = typeof body?.error === 'string' ? body.error : body?.error?.code;
    const message =
      body?.message ||
      body?.error?.message ||
      (typeof body?.error === 'string' ? body.error : undefined) ||
      response.statusText ||
      `请求失败（${response.status}）`;
    if (response.status === 401 && code === 'remote_auth_required') {
      window.dispatchEvent(new CustomEvent('sidera:remote-auth-required'));
    }
    throw Object.assign(Error(message), {
      status: response.status,
      code
    });
  }
  if (parseError) {
    throw Object.assign(
      Error(parseError?.message || '任务列表响应解析失败'),
      { status: 200, code: 'invalid_jobs_payload' }
    );
  }
  const jobs = extractServerJobsList(body);
  if (!jobs) {
    throw Object.assign(Error('任务列表响应格式无效'), {
      status: 200,
      code: 'invalid_jobs_payload'
    });
  }
  return jobs;
}

export async function fetchServerJobs(basePrefix?: string): Promise<any[]> {
  return await fetchServerJobsStrict(basePrefix);
}

export function transferEventsUrl(prefix?: string): string {
  return prefixedUrl(prefix, 'peer-transfer/events');
}

export async function disconnectCurrentLink(): Promise<void> {
  await api('federation/uplink', undefined, 'DELETE');
}

export function canDisconnectCurrentLink(status: unknown): boolean {
  return Boolean((status as any)?.uplink?.configured);
}

export function activeServerTransferPrefixes(tasksList: readonly TransferTask[]): string[] {
  const prefixes = new Set<string>();
  for (const task of tasksList) {
    if (task.kind === 'send' && task.status === 'active' && task.streamingStarted !== false) {
      prefixes.add(normalizePrefix(task.scopePrefix ?? apiUrl('')));
    }
  }
  for (const scopePrefix of pendingCancelPrefixes()) prefixes.add(scopePrefix);
  return [...prefixes].sort();
}

export function hasActiveServerTransfer(tasksList: readonly TransferTask[]): boolean {
  return activeServerTransferPrefixes(tasksList).length > 0;
}

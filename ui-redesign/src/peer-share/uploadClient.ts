import { useSyncExternalStore } from 'react';
import { api, apiUrl, id } from '../core';
import { formatBytes } from '../federation/FederationContext';

export { formatBytes };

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
    const data = await api(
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

let tasks: TransferTask[] = [];
let snapshot: readonly TransferTask[] = tasks;
const listeners = new Set<() => void>();
const speedMeta = new Map<string, { lastAt: number; lastLoaded: number; bps: number }>();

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
  publish([]);
}

export function beginTransfer(input: {
  readonly id?: string;
  readonly kind: TransferKind;
  readonly name: string;
  readonly targetLabel?: string;
  readonly targetMachineId?: string;
  readonly total?: number;
  readonly channel?: TransferChannel;
  readonly serverJobId?: string;
}): string {
  const taskId = input.id || id();
  const now = Date.now();
  speedMeta.delete(taskId);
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
              total: input.total ?? t.total,
              channel: input.channel ?? t.channel,
              serverJobId: input.serverJobId ?? t.serverJobId,
              loaded: 0,
              percent: 0,
              bytesPerSecond: 0,
              status: 'active',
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
    loaded: 0,
    total: input.total ?? 0,
    percent: 0,
    bytesPerSecond: 0,
    status: 'active',
    channel: input.channel,
    serverJobId: input.serverJobId,
    createdAt: now,
    updatedAt: now
  };
  publish([...tasks, task]);
  return taskId;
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
            status: t.status === 'confirm_relay' ? t.status : 'active',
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
  updateTransfer(taskId, {
    status: 'error',
    error: message || '传输失败',
    bytesPerSecond: 0,
    cancel: undefined,
    onConfirmRelay: undefined,
    relayConfirm: undefined
  });
}

export function requestRelayConfirm(
  taskId: string,
  detail: RelayConfirmInfo,
  onConfirm: () => void
): void {
  updateTransfer(taskId, {
    status: 'confirm_relay',
    relayConfirm: detail,
    onConfirmRelay: onConfirm,
    cancel: undefined,
    bytesPerSecond: 0
  });
}

export function confirmRelayTransfer(taskId: string): void {
  const task = tasks.find((t) => t.id === taskId);
  if (!task || !task.onConfirmRelay) return;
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

export function dismissTransfer(taskId: string): void {
  speedMeta.delete(taskId);
  publish(tasks.filter((t) => t.id !== taskId));
}

export function cancelTransfer(taskId: string): void {
  const task = tasks.find((t) => t.id === taskId);
  if (!task) return;
  if (task.status === 'done' || task.status === 'error' || task.status === 'cancelled') {
    dismissTransfer(taskId);
    return;
  }
  const cancelFn = task.cancel;
  updateTransfer(taskId, {
    status: 'cancelled',
    cancel: undefined,
    onConfirmRelay: undefined,
    relayConfirm: undefined,
    bytesPerSecond: 0,
    error: undefined
  });
  try {
    cancelFn?.();
  } catch {
    /* ignore abort errors */
  }
  if (task.serverJobId) {
    void cancelPeerJob(task.serverJobId).catch(() => undefined);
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

function firstNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  }
  return undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return undefined;
}

function normalizeServerJobPatch(job: any): Partial<TransferTask> & { readonly serverJobId?: string } {
  if (!job || typeof job !== 'object') return {};
  const jobId = firstString(job.jobId, job.id);
  const loaded = firstNumber(
    job.transferredBytes,
    job.bytesTransferred,
    job.loadedBytes,
    job.loaded,
    job.doneBytes
  );
  const total = firstNumber(job.totalBytes, job.sizeBytes, job.total, job.bytesTotal);
  const rawPercent = firstNumber(job.percent, job.progressPercent, job.progress);
  const percent =
    rawPercent !== undefined
      ? rawPercent <= 1 && rawPercent > 0 && total !== undefined && total > 0
        ? rawPercent * 100
        : rawPercent
      : total !== undefined && total > 0 && loaded !== undefined
        ? (loaded / total) * 100
        : undefined;
  const speed = firstNumber(job.bytesPerSecond, job.speedBytesPerSec, job.rateBytesPerSec, job.speed);
  const filename = firstString(job.filename, job.fileName, job.name);
  const targetLabel = firstString(
    job.targetMachineLabel,
    job.toMachineLabel,
    job.targetLabel,
    job.destinationLabel
  );
  const route = firstString(job.routeUsed, job.channel, job.route, job.endpointKind);
  const channel = channelFromRoute(route);
  const statusRaw = String(job.status ?? job.state ?? '').toLowerCase();
  let status: TransferStatus | undefined;
  if (['completed', 'complete', 'done', 'succeeded', 'success', 'finished'].includes(statusRaw)) {
    status = 'done';
  } else if (['failed', 'error', 'errored'].includes(statusRaw)) {
    status = 'error';
  } else if (['cancelled', 'canceled', 'aborted'].includes(statusRaw)) {
    status = 'cancelled';
  } else if (
    ['confirm_relay', 'relay_confirmation_required', 'awaiting_confirmation', 'pending_confirmation'].includes(
      statusRaw
    )
  ) {
    status = 'confirm_relay';
  } else if (
    ['queued', 'pending', 'running', 'active', 'transferring', 'in_progress', 'streaming', 'negotiating'].includes(
      statusRaw
    )
  ) {
    status = 'active';
  }
  const errorMessage = firstString(job.errorMessage, job.error, job.message);
  return {
    ...(jobId ? { serverJobId: jobId } : {}),
    ...(filename ? { name: filename } : {}),
    ...(targetLabel ? { targetLabel } : {}),
    ...(loaded !== undefined ? { loaded } : {}),
    ...(total !== undefined ? { total } : {}),
    ...(percent !== undefined ? { percent: Math.max(0, Math.min(100, percent)) } : {}),
    ...(speed !== undefined ? { bytesPerSecond: Math.max(0, speed) } : {}),
    ...(channel ? { channel } : {}),
    ...(status ? { status } : {}),
    ...(status === 'error' && errorMessage ? { error: errorMessage } : {})
  };
}

export function applyServerJobToTask(taskId: string, job: any): TransferStatus | undefined {
  const patch = normalizeServerJobPatch(job);
  const jobId = patch.serverJobId;
  const current = tasks.find((t) => t.id === taskId);
  if (!current) {
    if (!jobId) return undefined;
    const existingByJob = tasks.find((t) => t.serverJobId === jobId);
    if (existingByJob) return applyServerJobToTask(existingByJob.id, job);
    const now = Date.now();
    const status = patch.status ?? 'active';
    const task: TransferTask = {
      id: 'job:' + jobId,
      kind: 'send',
      name: patch.name || jobId,
      targetLabel: patch.targetLabel,
      loaded: patch.loaded ?? 0,
      total: patch.total ?? 0,
      percent: patch.percent ?? (status === 'done' ? 100 : 0),
      bytesPerSecond: patch.bytesPerSecond ?? 0,
      status,
      channel: patch.channel,
      error: patch.error,
      serverJobId: jobId,
      createdAt: now,
      updatedAt: now
    };
    publish([...tasks, task]);
    return status;
  }
  const status = patch.status ?? current.status;
  const next: TransferTask = {
    ...current,
    ...patch,
    ...(jobId ? { serverJobId: jobId } : {}),
    status,
    percent: status === 'done' ? 100 : (patch.percent ?? current.percent),
    bytesPerSecond: status === 'done' || status === 'error' || status === 'cancelled' ? 0 : (patch.bytesPerSecond ?? current.bytesPerSecond),
    ...(status === 'done' ? { error: undefined, cancel: undefined, onConfirmRelay: undefined, relayConfirm: undefined } : {}),
    updatedAt: Date.now()
  };
  publish(tasks.map((t) => (t.id === taskId ? next : t)));
  return status;
}

export function applyServerJobUpdate(job: any): TransferStatus | undefined {
  if (!job || typeof job !== 'object') return undefined;
  const jobId = firstString(job.jobId, job.id);
  if (!jobId) return undefined;
  const existing = tasks.find((t) => t.serverJobId === jobId);
  if (existing) return applyServerJobToTask(existing.id, job);
  const pendingSend = tasks.find(
    (t) => t.kind === 'send' && !t.serverJobId && t.status === 'active'
  );
  if (pendingSend) return applyServerJobToTask(pendingSend.id, job);
  const patch = normalizeServerJobPatch(job);
  const now = Date.now();
  const status = patch.status ?? 'active';
  const task: TransferTask = {
    id: 'job:' + jobId,
    kind: 'send',
    name: patch.name || jobId,
    targetLabel: patch.targetLabel,
    loaded: patch.loaded ?? 0,
    total: patch.total ?? 0,
    percent: patch.percent ?? (status === 'done' ? 100 : 0),
    bytesPerSecond: patch.bytesPerSecond ?? 0,
    status,
    channel: patch.channel,
    error: patch.error,
    serverJobId: jobId,
    createdAt: now,
    updatedAt: now
  };
  publish([...tasks, task]);
  return status;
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
  readonly taskId?: string;
  readonly onProgress?: (progress: UploadProgress) => void;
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
    xhr.onabort = () => fail(Object.assign(new Error('已取消上传'), { status: 0, code: 'aborted' }));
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
  const query: string[] = [];
  if (options.targetSubdir !== undefined) query.push('targetSubdir=' + encodeURIComponent(options.targetSubdir));
  if (options.overwrite) query.push('overwrite=1');
  const baseUrl = apiUrl('chats/' + encodeURIComponent(chatId) + '/workspace-uploads');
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
      filename: upload?.filename || file.name,
      sizeBytes: typeof upload?.sizeBytes === 'number' ? upload.sizeBytes : file.size,
      mimeType: upload?.mimeType || file.type || 'application/octet-stream',
      upload
    };
  } catch (err: any) {
    if (err?.status === 404 && options.legacyFallback !== false) {
      try {
        const attachment = await api('chats/' + encodeURIComponent(chatId) + '/attachments', file);
        const sizeBytes =
          typeof attachment?.sizeBytes === 'number' ? attachment.sizeBytes : file.size;
        const outcome: ChatUploadOutcome = {
          source: 'legacy',
          filename: attachment?.filename || file.name,
          sizeBytes,
          mimeType: attachment?.contentType || file.type || 'application/octet-stream',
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
    if (err?.status === 404) {
      throw Object.assign(new Error('当前服务端暂不支持工作区直传，请升级服务端后重试'), {
        status: 404,
        code: 'workspace_upload_unsupported'
      });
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

export async function sendPeerTransfer(input: PeerSendInput): Promise<{ job?: any; raw?: any }> {
  try {
    const data = await api('peer-transfer/send', input, 'POST');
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
  readonly taskId?: string;
  readonly onProgress?: (progress: UploadProgress) => void;
}): Promise<any> {
  const baseUrl = apiUrl('peer-transfer/upload-to-machine');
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

export async function cancelPeerJob(jobId: string): Promise<void> {
  try {
    await api('peer-transfer/jobs/' + encodeURIComponent(jobId) + '/cancel', {}, 'POST');
  } catch (err: any) {
    if (err?.status === 404) return;
    throw err;
  }
}

export function transferEventsUrl(): string {
  return apiUrl('peer-transfer/events');
}

export async function disconnectCurrentLink(): Promise<void> {
  await api('federation/uplink', undefined, 'DELETE');
}

export function canDisconnectCurrentLink(status: unknown): boolean {
  return Boolean((status as any)?.uplink?.configured);
}

export function hasActiveServerTransfer(tasksList: readonly TransferTask[]): boolean {
  return tasksList.some(
    (task) =>
      (task.kind === 'send' && (task.status === 'active' || task.status === 'confirm_relay')) ||
      (Boolean(task.serverJobId) && task.status === 'active')
  );
}

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  Bell,
  Copy,
  Download,
  LogOut,
  Monitor,
  Orbit,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Trash2
} from 'lucide-react';
import { Alert, Icon, Modal, Pick, api, copyText, notice, run, useApp } from '../core';
import { encodeQr, qrToPath } from './qr';

export type RemoteAuthMode = 'local_loopback' | 'paired_device' | 'unauthenticated';

export interface RemoteAddress {
  readonly kind: 'tailscale' | 'lan' | 'loopback' | string;
  readonly interface: string;
  readonly address: string;
  readonly url: string;
  readonly recommended?: boolean;
}

export interface RemoteStatus {
  readonly authenticated: boolean;
  readonly authMode: RemoteAuthMode;
  readonly remoteEnabled: boolean;
  readonly machineId: string;
  readonly machineLabel: string;
  readonly keepAwakeEnabled?: boolean;
  readonly keepAwakeActive?: boolean;
  readonly keepAwakeSupported?: boolean;
  readonly currentDeviceId?: string | null;
  readonly listenHost?: string;
  readonly listenPort?: number;
  readonly addresses?: readonly RemoteAddress[];
  readonly pairedDevicesCount?: number;
  readonly unsupported?: boolean;
}

export interface RemotePairing {
  readonly pairingId: string;
  readonly pairingToken: string;
  readonly pairingCode: string;
  readonly expiresAt: string;
  readonly ttlSeconds: number;
  readonly remoteEnabled: boolean;
}

export interface RemoteDevice {
  readonly deviceId: string;
  readonly label: string;
  readonly userAgentSummary: string;
  readonly createdAt: string;
  readonly lastSeenAt: string;
  readonly expiresAt: string;
  readonly current: boolean;
}

export interface BeforeInstallPromptEvent extends Event {
  readonly prompt: () => Promise<void>;
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export interface RemoteAccessController {
  readonly status: RemoteStatus | null;
  readonly ready: boolean;
  readonly authenticated: boolean;
  readonly claiming: boolean;
  readonly claimError: string;
  readonly canInstall: boolean;
  readonly installed: boolean;
  readonly notifyEnabled: boolean;
  readonly notifyPermission: NotificationPermission | 'unsupported';
  readonly openModal: () => void;
  readonly reloadStatus: () => Promise<RemoteStatus | null>;
  readonly setStatus: (next: RemoteStatus) => void;
  readonly claimWithCode: (code: string, deviceLabel: string) => Promise<void>;
  readonly triggerInstall: () => Promise<void>;
  readonly setNotifyEnabled: (next: boolean) => Promise<void>;
  readonly logout: () => Promise<void>;
  readonly onStreamError: () => void;
}

export const REMOTE_AUTH_REQUIRED_EVENT = 'sidera:remote-auth-required';
export const CUSTOM_BASE_URL_KEY = 'astra:remoteBaseUrl';
const CUSTOM_BASE_MODE_KEY = 'astra:remoteBaseMode';
export const NOTIFY_NEEDS_ME_KEY = 'astra:notifyNeedsMe';
const CUSTOM_CHOICE_ID = '__custom__';
const RESUME_REFRESH_THRESHOLD_MS = 5_000;
const STREAM_ERROR_CHECK_COOLDOWN_MS = 5_000;

export const LOCAL_COMPAT_STATUS: RemoteStatus = {
  authenticated: true,
  authMode: 'local_loopback',
  remoteEnabled: false,
  keepAwakeEnabled: false,
  keepAwakeActive: false,
  keepAwakeSupported: false,
  machineId: '',
  machineLabel: '',
  currentDeviceId: null,
  listenHost: '127.0.0.1',
  listenPort: 0,
  addresses: [],
  pairedDevicesCount: 0,
  unsupported: true
};

function readStorage(key: string): string {
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota/privacy restrictions.
  }
}

function readNotifyEnabled(): boolean {
  const raw = readStorage(NOTIFY_NEEDS_ME_KEY);
  return raw === 'true';
}

function getNotificationPermission(): NotificationPermission | 'unsupported' {
  if (typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission;
}

function isStandaloneMode(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(
    window.matchMedia?.('(display-mode: standalone)').matches ||
      (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

export function consumePairTokenFromHash(): string {
  const match = /^#pair=([^&]+)/.exec(location.hash || '');
  if (match) {
    history.replaceState(null, '', location.pathname + location.search);
    try {
      return decodeURIComponent(match[1]).trim();
    } catch {
      return match[1].trim();
    }
  }
  if (typeof window === 'undefined') return '';
  const params = new URLSearchParams(window.location.search || '');
  const queryToken = params.get('pair');
  if (!queryToken || queryToken.trim().length === 0) return '';
  params.delete('pair');
  const cleanSearch = params.toString();
  history.replaceState(
    null,
    '',
    location.pathname + (cleanSearch ? `?${cleanSearch}` : '') + (location.hash || '')
  );
  return queryToken.trim();
}

export function detectDeviceLabel(): string {
  const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent || '';
  const os = /Android/i.test(ua)
    ? 'Android'
    : /iPhone/i.test(ua)
      ? 'iPhone'
      : /iPad/i.test(ua)
        ? 'iPad'
        : /Macintosh|Mac OS X/i.test(ua)
          ? 'Mac'
          : /Windows/i.test(ua)
            ? 'Windows'
            : /Linux/i.test(ua)
              ? 'Linux'
              : '';
  const browser = /EdgA|EdgiOS|Edg\//i.test(ua)
    ? 'Edge'
    : /CriOS|Chrome\//i.test(ua)
      ? 'Chrome'
      : /FxiOS|Firefox\//i.test(ua)
        ? 'Firefox'
        : /Safari\//i.test(ua) && !/Chrome|Chromium/i.test(ua)
          ? 'Safari'
          : '';
  return ([os, browser].filter(Boolean).join(' ') || '移动设备').slice(0, 80);
}

export function normalizePairingCode(raw: string): string {
  return raw.replace(/[\s-]+/g, '').trim();
}

export function formatPairingCode(code: string): string {
  const clean = normalizePairingCode(code);
  return /^\d{6}$/.test(clean) ? `${clean.slice(0, 3)} ${clean.slice(3)}` : clean;
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host.length > 0;
  } catch {
    return false;
  }
}

function sortAddresses(addresses: readonly RemoteAddress[] = []): RemoteAddress[] {
  const rank = (kind: string) => (kind === 'tailscale' ? 0 : kind === 'lan' ? 1 : kind === 'loopback' ? 2 : 3);
  return [...addresses].sort((a, b) => rank(a.kind) - rank(b.kind) || Number(Boolean(b.recommended)) - Number(Boolean(a.recommended)));
}

function pickPreferredAddressUrl(addresses: readonly RemoteAddress[]): string {
  const sorted = sortAddresses(addresses);
  const tailscale = sorted.find((a) => a.kind === 'tailscale');
  if (tailscale) return tailscale.url;
  const recommended = sorted.find((a) => a.recommended);
  if (recommended) return recommended.url;
  const lan = sorted.find((a) => a.kind === 'lan');
  if (lan) return lan.url;
  return sorted[0]?.url || (typeof location !== 'undefined' ? location.origin : '');
}

function addressKindLabel(kind: string): string {
  if (kind === 'tailscale') return 'Tailscale（推荐）';
  if (kind === 'lan') return '局域网';
  if (kind === 'loopback') return '本机回环';
  return kind;
}

function formatCountdown(ms: number): string {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}

function formatRelativeSeen(iso?: string): string {
  if (!iso) return '未知';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '未知';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86_400)} 天前`;
}

export function formatClaimError(error: unknown): string {
  const err = error as { status?: number; code?: string; message?: string } | null;
  if (err?.status === 429 || err?.code === 'pairing_rate_limited') {
    return '配对尝试过于频繁，请 1 分钟后再试。';
  }
  if (err?.status === 403 && err?.code === 'remote_access_disabled') {
    return '宿主机尚未开启远程访问，请先在 Mac 工作台开启后再试。';
  }
  return err?.message || '配对失败，请重新生成配对码后再试。';
}

export async function fetchRemoteStatus(): Promise<RemoteStatus> {
  const response = await fetch('/api/remote/status', {
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'X-Sidera-Client': 'ui' }
  });
  if (response.status === 404) return LOCAL_COMPAT_STATUS;
  const payload = await response.json().catch(() => null);
  if (response.ok && payload && typeof payload === 'object') {
    return ((payload as { data?: RemoteStatus }).data ?? payload) as RemoteStatus;
  }
  const code =
    typeof payload?.error === 'string'
      ? payload.error
      : typeof payload?.error?.code === 'string'
        ? payload.error.code
        : undefined;
  if (response.status === 403 && code === 'remote_access_disabled') {
    return {
      authenticated: false,
      authMode: 'unauthenticated',
      remoteEnabled: false,
      machineId: '',
      machineLabel: ''
    };
  }
  throw Object.assign(Error(payload?.message || payload?.error?.message || response.statusText || '无法获取远程访问状态'), {
    status: response.status,
    code
  });
}

let swRegistered = false;
export function registerServiceWorker(): void {
  if (swRegistered || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  swRegistered = true;
  const register = () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined);
  };
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}

export function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() =>
    typeof document === 'undefined' ? true : document.visibilityState !== 'hidden'
  );
  useEffect(() => {
    const onChange = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);
  return visible;
}

export function useResumeRefresh(enabled: boolean, onResume: () => void, thresholdMs = RESUME_REFRESH_THRESHOLD_MS): void {
  const onResumeRef = useRef(onResume);
  onResumeRef.current = onResume;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  useEffect(() => {
    let hiddenAt = document.visibilityState === 'hidden' ? Date.now() : 0;
    const onChange = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now();
        return;
      }
      const elapsed = hiddenAt ? Date.now() - hiddenAt : 0;
      hiddenAt = 0;
      if (enabledRef.current && elapsed > thresholdMs) {
        onResumeRef.current();
      }
    };
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, [thresholdMs]);
}

interface NeedsMeAlertItem {
  readonly key: string;
  readonly body: string;
}

function collectBoardNeedsMe(board: Record<string, any> | null | undefined): NeedsMeAlertItem[] {
  const items: NeedsMeAlertItem[] = [];
  const demands = Array.isArray(board?.demands) ? board.demands : [];
  for (const demand of demands) {
    if (!demand?.demandId || demand.archived) continue;
    const title = String(demand.title || demand.demandId);
    if (demand.status === 'awaiting_plan') {
      items.push({ key: `demand:${demand.demandId}:awaiting_plan:${demand.revision ?? 0}`, body: `「${title}」待你确认方案` });
    } else if (demand.status === 'awaiting_merge') {
      items.push({ key: `demand:${demand.demandId}:awaiting_merge:${demand.revision ?? 0}`, body: `「${title}」待你确认合并` });
    }
  }
  const tasks = Array.isArray(board?.tasks) ? board.tasks : [];
  for (const task of tasks) {
    if (!task?.taskId || task.archived) continue;
    const eff = task.effectiveStatus ?? task.status;
    if (eff === 'needs_me') {
      const title = String(task.title || task.taskId);
      items.push({ key: `task:${task.taskId}:needs_me:${task.revision ?? 0}`, body: `「${title}」执行阻塞需介入` });
    }
  }
  return items;
}

async function showSystemNotification(
  title: string,
  body: string,
  tag: string,
  projectKey: string,
  onOpenProject: (projectKey: string) => void
): Promise<void> {
  const url = projectKey ? `/?project=${encodeURIComponent(projectKey)}` : '/';
  const data = { url, projectKey };
  const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined;
  const registration = sw?.getRegistration ? await sw.getRegistration().catch(() => undefined) : undefined;
  if (registration?.showNotification) {
    await registration.showNotification(title, {
      body,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      tag,
      data
    });
    return;
  }
  if (typeof Notification !== 'undefined') {
    const item = new Notification(title, { body, icon: '/icons/icon-192.png', tag, data });
    item.onclick = () => {
      window.focus();
      if (projectKey) onOpenProject(projectKey);
      item.close();
    };
  }
}

export function useNeedsMeNotifications(options: {
  readonly enabled: boolean;
  readonly taskPulse: number;
  readonly lastProjectKey?: string;
  readonly onOpenProject: (projectKey: string) => void;
}): void {
  const { enabled, taskPulse, lastProjectKey, onOpenProject } = options;
  const openRef = useRef(onOpenProject);
  openRef.current = onOpenProject;
  const seededRef = useRef(false);
  const prevCountsRef = useRef<Map<string, number>>(new Map());
  const seenKeysRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined;
    if (!sw?.addEventListener) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; projectKey?: string } | null;
      if (data?.type === 'sidera:notification-click' && typeof data.projectKey === 'string' && data.projectKey) {
        openRef.current(data.projectKey);
      }
    };
    sw.addEventListener('message', onMessage);
    return () => sw.removeEventListener('message', onMessage);
  }, []);

  useEffect(() => {
    if (!enabled || getNotificationPermission() !== 'granted') {
      seededRef.current = false;
      return;
    }
    let live = true;
    const runCheck = async () => {
      const summaries = await api('task-space/summaries').catch(() => null);
      if (!live || !Array.isArray(summaries)) return;

      const isInitialSeed = !seededRef.current;
      seededRef.current = true;

      for (const summary of summaries) {
        const projectKey = typeof summary?.projectKey === 'string' ? summary.projectKey : '';
        if (!projectKey) continue;
        const displayName = String(summary.displayName || projectKey.split('/').pop() || projectKey);
        const count = typeof summary.needsMe === 'number' ? summary.needsMe : 0;
        const prev = prevCountsRef.current.get(projectKey) ?? 0;
        prevCountsRef.current.set(projectKey, count);

        const shouldInspect = count > 0 && (isInitialSeed || count > prev || (lastProjectKey && lastProjectKey === projectKey));
        if (!shouldInspect) continue;

        const board = await api('task-space/board?project=' + encodeURIComponent(projectKey)).catch(() => null);
        if (!live) return;
        const alerts = collectBoardNeedsMe(board);
        const unseen = alerts.filter((item) => !seenKeysRef.current.has(item.key));
        for (const item of alerts) seenKeysRef.current.add(item.key);

        if (isInitialSeed) continue;

        if (unseen.length > 0) {
          const first = unseen[0];
          const body = unseen.length === 1 ? first.body : `${first.body} 等 ${unseen.length} 项待你决定`;
          await showSystemNotification(`SIDERA · ${displayName}`, body, first.key, projectKey, (p) => openRef.current(p)).catch(
            () => undefined
          );
        } else if (count > prev && alerts.length === 0) {
          const fallbackKey = `project:${projectKey}:needs_me:${count}`;
          if (!seenKeysRef.current.has(fallbackKey)) {
            seenKeysRef.current.add(fallbackKey);
            await showSystemNotification(
              `SIDERA · ${displayName}`,
              `有 ${count} 项待你决定`,
              fallbackKey,
              projectKey,
              (p) => openRef.current(p)
            ).catch(() => undefined);
          }
        }
      }
    };
    void runCheck();
    return () => {
      live = false;
    };
  }, [enabled, taskPulse, lastProjectKey]);
}

export function useRemoteAccess(options: {
  readonly pop: (node: ReactNode) => void;
  readonly onUnauthenticated: () => void;
  readonly onOpenProject: (projectKey: string) => void;
}): RemoteAccessController {
  const { pop, onUnauthenticated, onOpenProject } = options;
  const popRef = useRef(pop);
  popRef.current = pop;
  const unauthRef = useRef(onUnauthenticated);
  unauthRef.current = onUnauthenticated;
  const openProjectRef = useRef(onOpenProject);
  openProjectRef.current = onOpenProject;

  const [status, setStatus] = useState<RemoteStatus | null>(null);
  const [ready, setReady] = useState(false);
  const [claiming, setClaiming] = useState(false);
  const claimingRef = useRef(false);
  claimingRef.current = claiming;
  const [claimError, setClaimError] = useState('');
  const [deferredInstall, setDeferredInstall] = useState<BeforeInstallPromptEvent | null>(null);
  const [installed, setInstalled] = useState(isStandaloneMode);
  const [notifyEnabled, setNotifyEnabledState] = useState(readNotifyEnabled);
  const [notifyPermission, setNotifyPermission] = useState<NotificationPermission | 'unsupported'>(getNotificationPermission);
  const lastStreamCheckRef = useRef(0);
  const statusRef = useRef<RemoteStatus | null>(null);
  statusRef.current = status;

  const reloadStatus = useCallback(async () => {
    try {
      const next = await fetchRemoteStatus();
      setStatus(next);
      if (!next.authenticated) unauthRef.current();
      return next;
    } catch {
      return null;
    }
  }, []);

  // Boot: consume #pair= immediately from location.hash or probe /api/remote/status.
  useEffect(() => {
    let live = true;
    const token = consumePairTokenFromHash();
    const boot = async () => {
      if (token) {
        setClaiming(true);
        claimingRef.current = true;
        setClaimError('');
        try {
          const claimed = await api('remote/pairings/claim', {
            token,
            deviceLabel: detectDeviceLabel()
          });
          if (!live) return;
          const next = await fetchRemoteStatus().catch(
            () =>
              ({
                authenticated: true,
                authMode: 'paired_device',
                remoteEnabled: true,
                machineId: claimed?.machineId || '',
                machineLabel: claimed?.machineLabel || '',
                currentDeviceId: claimed?.deviceId || null
              }) as RemoteStatus
          );
          if (!live) return;
          setStatus(next);
          setClaiming(false);
          claimingRef.current = false;
          setReady(true);
          notice('设备配对成功');
          return;
        } catch (error) {
          if (!live) return;
          setClaimError(formatClaimError(error));
          const next = await fetchRemoteStatus().catch(
            () =>
              ({
                authenticated: false,
                authMode: 'unauthenticated',
                remoteEnabled: true,
                machineId: '',
                machineLabel: ''
              }) as RemoteStatus
          );
          if (!live) return;
          setStatus(next);
          setClaiming(false);
          claimingRef.current = false;
          setReady(true);
          return;
        }
      }
      try {
        const next = await fetchRemoteStatus();
        if (!live) return;
        setStatus(next);
      } catch {
        if (!live) return;
        setStatus(null);
      } finally {
        if (live) setReady(true);
      }
    };
    void boot();
    return () => {
      live = false;
    };
  }, []);

  const authenticated = Boolean(ready && !claiming && (!status || status.authenticated));

  // If opened directly via a notification click URL (`/?project=...`), jump into that project once authenticated.
  useEffect(() => {
    if (!authenticated) return;
    const params = new URLSearchParams(location.search);
    const targetProject = params.get('project');
    if (targetProject) {
      params.delete('project');
      const query = params.toString();
      history.replaceState(null, '', location.pathname + (query ? `?${query}` : '') + location.hash);
      openProjectRef.current(targetProject);
    }
  }, [authenticated]);

  // Listen for 401 remote_auth_required dispatched by api().
  useEffect(() => {
    const onAuthRequired = () => {
      if (claimingRef.current) return;
      setStatus((prev) => ({
        authenticated: false,
        authMode: 'unauthenticated',
        remoteEnabled: prev?.remoteEnabled ?? true,
        machineId: prev?.machineId ?? '',
        machineLabel: prev?.machineLabel ?? ''
      }));
      setReady(true);
      unauthRef.current();
      if (!statusRef.current?.machineLabel) {
        void fetchRemoteStatus()
          .then((next) => {
            if (!next.authenticated) setStatus(next);
          })
          .catch(() => undefined);
      }
    };
    window.addEventListener(REMOTE_AUTH_REQUIRED_EVENT, onAuthRequired);
    return () => window.removeEventListener(REMOTE_AUTH_REQUIRED_EVENT, onAuthRequired);
  }, []);

  // Capture Android Chrome PWA install prompt.
  useEffect(() => {
    const onBeforeInstall = (event: Event) => {
      event.preventDefault();
      setDeferredInstall(event as BeforeInstallPromptEvent);
    };
    const onInstalled = () => {
      setDeferredInstall(null);
      setInstalled(true);
    };
    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  const claimWithCode = useCallback(async (rawCode: string, deviceLabel: string) => {
    const code = normalizePairingCode(rawCode);
    const label = (deviceLabel.trim() || detectDeviceLabel()).slice(0, 80);
    setClaimError('');
    try {
      const claimed = await api('remote/pairings/claim', { code, deviceLabel: label });
      const next = await fetchRemoteStatus().catch(
        () =>
          ({
            authenticated: true,
            authMode: 'paired_device',
            remoteEnabled: true,
            machineId: claimed?.machineId || '',
            machineLabel: claimed?.machineLabel || '',
            currentDeviceId: claimed?.deviceId || null
          }) as RemoteStatus
      );
      setStatus(next);
      setReady(true);
      notice('设备配对成功');
    } catch (error) {
      const message = formatClaimError(error);
      setClaimError(message);
      throw Error(message);
    }
  }, []);

  const triggerInstall = useCallback(async () => {
    if (!deferredInstall) return;
    await deferredInstall.prompt();
    const choice = await deferredInstall.userChoice.catch(() => ({ outcome: 'dismissed' as const }));
    if (choice.outcome === 'accepted') {
      setDeferredInstall(null);
      setInstalled(true);
    }
  }, [deferredInstall]);

  const setNotifyEnabled = useCallback(async (next: boolean) => {
    if (!next) {
      setNotifyEnabledState(false);
      writeStorage(NOTIFY_NEEDS_ME_KEY, 'false');
      notice('已关闭待决策系统通知');
      return;
    }
    if (typeof Notification === 'undefined') {
      setNotifyPermission('unsupported');
      notice('当前浏览器不支持系统通知');
      return;
    }
    let perm = Notification.permission;
    if (perm === 'default' && typeof Notification.requestPermission === 'function') {
      perm = await Notification.requestPermission();
    }
    setNotifyPermission(perm);
    if (perm === 'granted') {
      setNotifyEnabledState(true);
      writeStorage(NOTIFY_NEEDS_ME_KEY, 'true');
      notice('已开启待决策系统通知');
    } else {
      setNotifyEnabledState(false);
      writeStorage(NOTIFY_NEEDS_ME_KEY, 'false');
      notice('未获得通知权限，请在浏览器设置中允许通知');
    }
  }, []);

  const logout = useCallback(async () => {
    await api('remote/logout', {});
    setStatus((prev) => ({
      authenticated: false,
      authMode: 'unauthenticated',
      remoteEnabled: prev?.remoteEnabled ?? true,
      machineId: prev?.machineId ?? '',
      machineLabel: prev?.machineLabel ?? ''
    }));
    setClaimError('');
    unauthRef.current();
    notice('已退出本设备远程连接');
  }, []);

  const openModal = useCallback(() => {
    popRef.current(<RemoteAccessModal />);
  }, []);

  const onStreamError = useCallback(() => {
    if (statusRef.current?.authMode !== 'paired_device') return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const now = Date.now();
    if (now - lastStreamCheckRef.current < STREAM_ERROR_CHECK_COOLDOWN_MS) return;
    lastStreamCheckRef.current = now;
    void reloadStatus();
  }, [reloadStatus]);

  return {
    status,
    ready,
    authenticated,
    claiming,
    claimError,
    canInstall: Boolean(deferredInstall) && !installed,
    installed,
    notifyEnabled,
    notifyPermission,
    openModal,
    reloadStatus,
    setStatus,
    claimWithCode,
    triggerInstall,
    setNotifyEnabled,
    logout,
    onStreamError
  };
}

function SwitchRow({
  label,
  description,
  checked,
  disabled,
  badge,
  onToggle
}: {
  readonly label: string;
  readonly description: string;
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly badge?: string;
  readonly onToggle: (next: boolean) => void;
}) {
  return (
    <div className="remoteSwitchRow">
      <div className="grow">
        <div className="line wrap remoteSwitchTitle">
          <b>{label}</b>
          {badge && <span className="remoteBadge ok">{badge}</span>}
        </div>
        <small>{description}</small>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        className="remoteSwitch"
        disabled={disabled}
        onClick={() => onToggle(!checked)}
      >
        <span className="remoteSwitchTrack" aria-hidden="true">
          <span className="remoteSwitchThumb" />
        </span>
      </button>
    </div>
  );
}

export function RemoteRailButton() {
  const app = useApp();
  const remote: RemoteStatus | null | undefined = app?.remote ?? app?.remoteAccess?.status;
  const active = Boolean(remote?.remoteEnabled || remote?.authMode === 'paired_device');
  return (
    <button
      type="button"
      className="remoteRailBtn"
      aria-label="手机远程与配对"
      title={active ? '手机远程与配对（已启用）' : '手机远程与配对'}
      onClick={() => {
        app?.mob?.(false);
        app?.remoteAccess?.openModal?.();
      }}
    >
      <Smartphone aria-hidden="true" />
      {active && <span className="remoteRailDot" aria-hidden="true" />}
    </button>
  );
}

export function RemotePairingGate({
  status,
  claiming = false,
  initialError = '',
  onClaim
}: {
  readonly status: RemoteStatus | null;
  readonly claiming?: boolean;
  readonly initialError?: string;
  readonly onClaim: (code: string, deviceLabel: string) => Promise<void>;
}) {
  const [code, setCode] = useState('');
  const [deviceLabel, setDeviceLabel] = useState(detectDeviceLabel);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initialError);

  useEffect(() => {
    setError(initialError);
  }, [initialError]);

  const normalized = normalizePairingCode(code);
  const disabledByHost = status?.remoteEnabled === false;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || normalized.length < 6) return;
    setBusy(true);
    setError('');
    try {
      await onClaim(normalized, deviceLabel);
    } catch (err) {
      setError(formatClaimError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="remoteGate">
      <section className="remoteGateCard" aria-label="远程设备配对">
        <header className="remoteGateHead">
          <span className="remoteGateLogo" aria-hidden="true">
            <Orbit />
          </span>
          <div className="grow">
            <h1>连接 SIDERA 工作台</h1>
            <small>{status?.machineLabel ? `宿主机：${status.machineLabel}` : '请完成一次性设备配对以继续访问'}</small>
          </div>
        </header>

        {claiming ? (
          <div className="remoteGateClaiming" role="status" aria-live="polite">
            <p>正在验证配对链接并建立安全连接…</p>
            <small>一次性配对密钥已从地址栏清除。</small>
          </div>
        ) : disabledByHost ? (
          <div className="form">
            <Alert>宿主机尚未开启远程访问。请在 Mac 工作台左下角点击「手机远程与配对」开启后再刷新此页。</Alert>
            <button type="button" className="border remoteSubmitBtn" onClick={() => location.reload()}>
              重新检查
            </button>
          </div>
        ) : (
          <>
            <ol className="remoteSteps">
              <li>在 Mac 工作台左下角点击「手机远程与配对」并生成一次性配对码。</li>
              <li>用手机直接扫描二维码，或在下方输入 6 位配对码。</li>
            </ol>

            <form className="form" onSubmit={(e) => void submit(e)}>
              <label>
                6 位配对码
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  aria-label="6 位配对码"
                  placeholder="例如 482 915"
                  maxLength={12}
                  className="remoteCodeInput"
                  value={code}
                  disabled={busy}
                  onChange={(e) => setCode(e.target.value)}
                />
              </label>

              <label>
                设备备注名（可选）
                <input
                  type="text"
                  aria-label="设备备注名"
                  placeholder="例如 Android Chrome"
                  maxLength={80}
                  value={deviceLabel}
                  disabled={busy}
                  onChange={(e) => setDeviceLabel(e.target.value)}
                />
              </label>

              <Alert>{error}</Alert>

              <button type="submit" className="primary remoteSubmitBtn" disabled={busy || normalized.length < 6}>
                {busy ? '正在验证并连接…' : '验证并连接工作台'}
              </button>
            </form>

            <small className="remoteFootnote">
              <ShieldCheck aria-hidden="true" />
              会话凭据仅保存在当前浏览器的 HttpOnly Cookie 中，可随时在 Mac 端一键吊销。
            </small>
          </>
        )}
      </section>
    </main>
  );
}

export function RemoteAccessModal({ close: closeProp }: { readonly close?: () => void } = {}) {
  const app = useApp();
  const controller: RemoteAccessController | undefined = app?.remoteAccess;
  const close = closeProp ?? app?.close ?? (() => undefined);
  const status = controller?.status ?? app?.remote ?? null;
  const isLocal = status?.authMode === 'local_loopback' && !status.unsupported;
  const isPaired = status?.authMode === 'paired_device';

  const [savingSetting, setSavingSetting] = useState(false);
  const [devices, setDevices] = useState<RemoteDevice[]>([]);
  const [devicesLoading, setDevicesLoading] = useState(false);
  const [revokingId, setRevokingId] = useState('');
  const [pairing, setPairing] = useState<RemotePairing | null>(null);
  const [generating, setGenerating] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState('');
  const [loggingOut, setLoggingOut] = useState(false);

  const [customUrl, setCustomUrl] = useState(() => readStorage(CUSTOM_BASE_URL_KEY));
  const [choice, setChoice] = useState<string>(() => {
    const savedUrl = readStorage(CUSTOM_BASE_URL_KEY);
    const savedMode = readStorage(CUSTOM_BASE_MODE_KEY);
    if (savedUrl && savedMode !== 'preset') return CUSTOM_CHOICE_ID;
    return pickPreferredAddressUrl(status?.addresses ?? []);
  });

  const sortedAddresses = useMemo(() => sortAddresses(status?.addresses ?? []), [status?.addresses]);

  // Synchronize default address selection when detected addresses arrive.
  useEffect(() => {
    if (choice === CUSTOM_CHOICE_ID) return;
    const stillValid = sortedAddresses.some((addr) => addr.url === choice);
    if (!stillValid && sortedAddresses.length > 0) {
      setChoice(pickPreferredAddressUrl(sortedAddresses));
    }
  }, [sortedAddresses, choice]);

  const loadDevices = useCallback(async () => {
    setDevicesLoading(true);
    try {
      const data = await api('remote/devices');
      setDevices(Array.isArray(data?.items) ? data.items : []);
    } catch (err) {
      setError((err as Error).message || '无法加载已配对设备列表');
    } finally {
      setDevicesLoading(false);
    }
  }, []);

  const initialStatusRef = useRef(status);
  initialStatusRef.current = status;

  useEffect(() => {
    let live = true;
    const sync = async () => {
      if (initialStatusRef.current?.unsupported) return;
      const latest = controller?.reloadStatus ? await controller.reloadStatus() : await fetchRemoteStatus().catch(() => null);
      if (!live) return;
      const effective = latest ?? initialStatusRef.current;
      if (effective && effective.authMode === 'local_loopback' && !effective.unsupported) {
        await loadDevices();
      }
    };
    void sync();
    return () => {
      live = false;
    };
  }, [controller?.reloadStatus, loadDevices]);

  useEffect(() => {
    if (!pairing) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [pairing]);

  const updateSettings = async (patch: { readonly remoteEnabled?: boolean; readonly keepAwakeEnabled?: boolean }) => {
    if (savingSetting) return;
    setSavingSetting(true);
    setError('');
    try {
      const updated = (await api('remote/settings', patch, 'PATCH')) as RemoteStatus;
      controller?.setStatus(updated);
      if (patch.remoteEnabled !== undefined) {
        notice(updated.remoteEnabled ? '已开启远程访问' : '已关闭远程访问并断开远程会话');
      } else if (patch.keepAwakeEnabled !== undefined) {
        notice(updated.keepAwakeEnabled ? '已开启防空闲休眠保活' : '已关闭防空闲休眠保活');
      }
    } catch (err) {
      setError((err as Error).message || '更新远程设置失败');
    } finally {
      setSavingSetting(false);
    }
  };

  const activeBaseUrl = normalizeBaseUrl(choice === CUSTOM_CHOICE_ID ? customUrl : choice);
  const baseUrlValid = isValidHttpUrl(activeBaseUrl);

  const generatePairing = async () => {
    if (generating) return;
    if (!baseUrlValid) {
      setError('请输入有效的 http:// 或 https:// 访问地址后再生成配对码。');
      return;
    }
    setGenerating(true);
    setError('');
    try {
      const created = (await api('remote/pairings', { ttlSeconds: 300 })) as RemotePairing;
      setPairing(created);
      setNow(Date.now());
      if (status && !status.remoteEnabled && created.remoteEnabled) {
        controller?.setStatus({ ...status, remoteEnabled: true });
      }
      notice('已生成 5 分钟一次性配对码');
    } catch (err) {
      setError((err as Error).message || '生成配对码失败');
    } finally {
      setGenerating(false);
    }
  };

  const revokeDevice = async (deviceId: string) => {
    if (revokingId) return;
    setRevokingId(deviceId);
    setError('');
    try {
      await api('remote/devices/' + encodeURIComponent(deviceId), undefined, 'DELETE');
      setDevices((prev) => prev.filter((item) => item.deviceId !== deviceId));
      await controller?.reloadStatus();
      notice('已吊销该设备连接');
    } catch (err) {
      setError((err as Error).message || '吊销设备失败');
    } finally {
      setRevokingId('');
    }
  };

  const handleLogout = async () => {
    if (loggingOut || !controller) return;
    setLoggingOut(true);
    setError('');
    try {
      await controller.logout();
      close();
    } catch (err) {
      setError((err as Error).message || '退出远程连接失败');
    } finally {
      setLoggingOut(false);
    }
  };

  const addressOptions = useMemo(
    () => [
      ...sortedAddresses.map((addr) => ({
        id: addr.url,
        label: `${addressKindLabel(addr.kind)} · ${addr.address}`,
        hint: `${addr.url} (${addr.interface})`
      })),
      {
        id: CUSTOM_CHOICE_ID,
        label: '自定义外部 HTTPS 域名',
        hint: '适用于 Caddy / Rathole 等反向代理'
      }
    ],
    [sortedAddresses]
  );

  const remainingMs = pairing ? Date.parse(pairing.expiresAt) - now : 0;
  const pairingExpired = Boolean(pairing && remainingMs <= 0);
  const pairUrl = pairing && baseUrlValid ? `${activeBaseUrl}/#pair=${encodeURIComponent(pairing.pairingToken)}` : '';
  const qrRender = useMemo(() => {
    if (!pairUrl || pairingExpired) return null;
    try {
      const matrix = encodeQr(pairUrl);
      const quietZone = 4;
      return { total: matrix.size + quietZone * 2, path: qrToPath(matrix, quietZone), error: '' };
    } catch {
      return { total: 0, path: '', error: '配对链接超过二维码容量上限，请改用更短域名或直接复制下方链接。' };
    }
  }, [pairUrl, pairingExpired]);

  const isLoopbackListen =
    status?.listenHost === '127.0.0.1' || status?.listenHost === '::1' || status?.listenHost === 'localhost';

  return (
    <Modal
      title="手机远程与配对"
      sub={isPaired ? '当前设备已远程接入工作台' : '扫码配对安卓/移动设备，安全远程操控本机工作台'}
      close={close}
      wide
    >
      <div className="remoteModal form">
        <Alert>{error}</Alert>

        {status?.unsupported ? (
          <section className="remoteCard">
            <p>当前连接的后端尚未启用远程访问接口（<code>/api/remote/status</code> 返回 404），工作台正以本机模式正常运行。</p>
            <small>升级并启动支持远程访问的服务端后，即可在此生成手机扫码配对码。</small>
          </section>
        ) : isLocal && status ? (
          <>
            <section className="remoteCard">
              <div className="line wrap remoteCardHead">
                <Monitor aria-hidden="true" />
                <div className="grow">
                  <b>{status.machineLabel || 'SIDERA 本机'}</b>
                  {status.machineId && <code className="remoteId">{status.machineId}</code>}
                </div>
                <span className={'remoteBadge ' + (status.remoteEnabled ? 'ok' : 'muted')}>
                  {status.remoteEnabled ? '已开启远程' : '仅限本机'}
                </span>
              </div>

              <SwitchRow
                label="允许已配对设备远程访问"
                description="关闭后会立即拒绝外部/反代访问并断开所有已配对设备的实时连接。"
                checked={Boolean(status.remoteEnabled)}
                disabled={savingSetting}
                onToggle={(next) => void updateSettings({ remoteEnabled: next })}
              />

              <SwitchRow
                label="防止空闲休眠断网（Keep Mac Awake）"
                description={
                  status.keepAwakeSupported === false
                    ? '当前操作系统不支持托管 caffeinate 防休眠保活。'
                    : '开启后在后台运行 caffeinate -i 防止出门后 Mac 自动休眠断网。'
                }
                checked={Boolean(status.keepAwakeEnabled)}
                disabled={savingSetting || status.keepAwakeSupported === false}
                badge={status.keepAwakeActive ? '保活运行中' : undefined}
                onToggle={(next) => void updateSettings({ keepAwakeEnabled: next })}
              />

              {isLoopbackListen && (
                <div className="remoteHint" role="note">
                  当前监听 <code>{status.listenHost}</code>（适合本机反向隧道）；如需 Tailscale / 局域网手机直连，可以{' '}
                  <code>sidera serve --host 0.0.0.0 --remote</code> 启动。
                </div>
              )}
            </section>

            <section className="remoteCard">
              <div className="line wrap remoteCardHead">
                <QrCode aria-hidden="true" />
                <b className="grow">扫码配对新设备</b>
              </div>

              <label>
                配对访问地址
                <Pick
                  label="配对访问地址"
                  width={380}
                  options={addressOptions}
                  value={choice}
                  on={(next: string) => {
                    setChoice(next);
                    setError('');
                    if (next === CUSTOM_CHOICE_ID) {
                      writeStorage(CUSTOM_BASE_MODE_KEY, 'custom');
                    } else {
                      writeStorage(CUSTOM_BASE_MODE_KEY, 'preset');
                    }
                  }}
                />
              </label>

              {choice === CUSTOM_CHOICE_ID && (
                <label>
                  自定义外部访问地址
                  <input
                    type="url"
                    aria-label="自定义外部访问地址"
                    placeholder="https://sidera.example.com"
                    value={customUrl}
                    onChange={(e) => {
                      const val = e.target.value;
                      setCustomUrl(val);
                      writeStorage(CUSTOM_BASE_URL_KEY, val.trim());
                      writeStorage(CUSTOM_BASE_MODE_KEY, 'custom');
                    }}
                  />
                </label>
              )}

              <div className="line wrap">
                <button
                  type="button"
                  className="primary remoteGenBtn"
                  disabled={generating}
                  onClick={() => void generatePairing()}
                >
                  <QrCode aria-hidden="true" />
                  {generating ? '正在生成…' : '生成 5 分钟一次性配对码'}
                </button>
              </div>

              {pairing && (
                <div className="remotePairBox">
                  {pairingExpired ? (
                    <div className="remotePairExpired">
                      <b>此配对码已过期</b>
                      <small>一次性配对码 5 分钟后自动失效，请重新生成。</small>
                    </div>
                  ) : (
                    <>
                      <div className="remoteQrFrame">
                        {qrRender && qrRender.path ? (
                          <svg
                            xmlns="http://www.w3.org/2000/svg"
                            viewBox={`0 0 ${qrRender.total} ${qrRender.total}`}
                            shapeRendering="crispEdges"
                            role="img"
                            aria-label="设备配对二维码"
                            className="remoteQrSvg"
                          >
                            <rect width={qrRender.total} height={qrRender.total} fill="#ffffff" />
                            <path d={qrRender.path} fill="#111215" />
                          </svg>
                        ) : (
                          <small className="remoteQrFallback">
                            {qrRender?.error || '请输入有效的访问地址以预览二维码'}
                          </small>
                        )}
                      </div>

                      <div className="remotePairMeta grow">
                        <small>6 位数字配对码</small>
                        <strong className="remotePairCode" data-testid="pairing-code">
                          {formatPairingCode(pairing.pairingCode)}
                        </strong>
                        <small className="remoteCountdown">剩余有效时间 {formatCountdown(remainingMs)}</small>
                        <div className="line wrap remotePairActions">
                          <button
                            type="button"
                            className="border"
                            disabled={!pairUrl}
                            onClick={() =>
                              run(async () => {
                                await copyText(pairUrl);
                                notice('已复制配对链接');
                              })
                            }
                          >
                            <Copy aria-hidden="true" />
                            复制配对链接
                          </button>
                        </div>
                        <small>二维码在浏览器本地生成，密钥仅通过 #pair= 锚点传递，不经过代理日志。</small>
                      </div>
                    </>
                  )}
                </div>
              )}
            </section>

            <section className="remoteCard">
              <div className="line wrap remoteCardHead">
                <Smartphone aria-hidden="true" />
                <b className="grow">已配对设备（{devices.length}）</b>
                <Icon i={RefreshCw} label="刷新设备列表" disabled={devicesLoading} doIt={() => void loadDevices()} />
              </div>

              {devicesLoading && devices.length === 0 ? (
                <small>正在加载设备列表…</small>
              ) : devices.length === 0 ? (
                <small>暂无已配对的远程设备。</small>
              ) : (
                <ul className="remoteDeviceList">
                  {devices.map((device) => (
                    <li className="remoteDeviceRow" key={device.deviceId}>
                      <Smartphone aria-hidden="true" />
                      <div className="grow">
                        <div className="line wrap">
                          <b className="cut">{device.label}</b>
                          {device.current && <span className="remoteBadge ok">当前</span>}
                        </div>
                        <small>
                          {device.userAgentSummary || '远程浏览器'} · 最近活跃 {formatRelativeSeen(device.lastSeenAt)}
                        </small>
                      </div>
                      <button
                        type="button"
                        className="border remoteDangerBtn"
                        disabled={revokingId === device.deviceId}
                        onClick={() => void revokeDevice(device.deviceId)}
                      >
                        <Trash2 aria-hidden="true" />
                        {revokingId === device.deviceId ? '吊销中…' : '吊销'}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        ) : isPaired && status && controller ? (
          <>
            <section className="remoteCard">
              <div className="line wrap remoteCardHead">
                <ShieldCheck aria-hidden="true" />
                <div className="grow">
                  <p>
                    当前已通过配对设备连接至 <b>{status.machineLabel || 'SIDERA 宿主机'}</b>
                  </p>
                  {status.machineId && <code className="remoteId">{status.machineId}</code>}
                </div>
                <span className="remoteBadge ok">已连接</span>
              </div>
              <small>涉及宿主机访达/本地应用弹窗的按钮已在远程模式下自动隐藏，保护宿主机桌面不被阻塞。</small>
            </section>

            <section className="remoteCard">
              <div className="line wrap remoteCardHead">
                <Download aria-hidden="true" />
                <b className="grow">安装到手机桌面</b>
              </div>
              {controller.installed ? (
                <small>SIDERA 已安装为桌面应用，正在独立窗口中运行。</small>
              ) : controller.canInstall ? (
                <>
                  <button
                    type="button"
                    className="primary remoteGenBtn"
                    onClick={() => void controller.triggerInstall()}
                  >
                    <Download aria-hidden="true" />
                    安装 SIDERA 到手机桌面
                  </button>
                  <small>安装后可全屏运行，静态资源本地缓存，日常仅同步少量状态。</small>
                </>
              ) : typeof window !== 'undefined' && window.isSecureContext === false ? (
                <div className="remoteHint" role="note">
                  当前通过纯 <code>http://</code> 内网/IP 连接，安卓 Chrome 仅在 <code>https://</code> 下开放无地址栏独立 App 安装；当前可直接点浏览器右上角菜单{' '}
                  <b>「⋮ → 添加到主屏幕 → 创建快捷方式」</b> 生成桌面图标，或后续通过 HTTPS 域名 / Tailscale HTTPS（以及本机{' '}
                  <code>chrome://flags/#unsafely-treat-insecure-origin-as-secure</code>）获得完整独立全屏 PWA。
                </div>
              ) : (
                <small>在浏览器菜单点击「添加到主屏幕 / 安装应用」即可全屏使用。</small>
              )}
            </section>

            <section className="remoteCard">
              <div className="line wrap remoteCardHead">
                <Bell aria-hidden="true" />
                <b className="grow">消息提醒</b>
              </div>
              <SwitchRow
                label="需要我拍板时发送系统通知"
                description="当项目需求出现待确认方案、待确认合并或执行阻塞时推送提醒，点击直达对应项目。"
                checked={controller.notifyEnabled && controller.notifyPermission === 'granted'}
                disabled={controller.notifyPermission === 'unsupported'}
                onToggle={(next) => void controller.setNotifyEnabled(next)}
              />
              {controller.notifyPermission === 'denied' && (
                <div className="remoteHint warn" role="note">
                  通知权限已被拒绝，请在浏览器站点设置中重新允许通知。
                </div>
              )}
              {controller.notifyPermission === 'unsupported' && (
                <small>当前浏览器环境不支持系统通知（安卓建议通过 HTTPS 或已安装的 PWA 开启）。</small>
              )}
            </section>

            <section className="remoteCard">
              <button
                type="button"
                className="border remoteDangerBtn remoteGenBtn"
                disabled={loggingOut}
                onClick={() => void handleLogout()}
              >
                <LogOut aria-hidden="true" />
                {loggingOut ? '正在退出…' : '退出本设备远程连接'}
              </button>
              <small>退出后将吊销当前设备会话并返回扫码配对页。</small>
            </section>
          </>
        ) : (
          <section className="remoteCard">
            <small>正在读取远程访问状态…</small>
          </section>
        )}
      </div>

      <div className="modalFoot">
        <button type="button" onClick={close}>
          关闭
        </button>
      </div>
    </Modal>
  );
}

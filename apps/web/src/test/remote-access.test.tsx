// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import vm from 'node:vm';
import { parse, type AtRule, type Declaration, type Rule } from 'postcss';
import { act, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../panels/chats/workspace-terminal/WorkspaceTerminal', () => ({
  useTerminal: () => ({ quotes: [], setQuotes: vi.fn() }),
  TerminalProvider: ({ children }: any) => children,
  TerminalTrigger: () => null,
  TerminalDrawer: () => null
}));

vi.mock('../panels/chats/Drawer', () => ({
  useTree: () => [],
  Drawer: () => null
}));

vi.mock('../panels/task-space/TaskSpace', () => ({
  ProjectNav: () => null,
  TaskSpace: () => null
}));

import { Composer } from '../panels/chats/Composer';
import { api, Clip, copyText, ctx, id } from '../shared/core';
import { copyText as copyMenuText } from '../shared/ContextMenu';
import { Directory } from '../panels/chats/Directory';
import { Studio } from '../shell/StudioRouter';
import { Connections } from '../panels/connections/ConnectionsPanel';
import { encodeQr, qrToSvg, type QrMatrix } from '../panels/remote-access/qr';
import {
  CUSTOM_BASE_URL_KEY,
  NOTIFY_NEEDS_ME_KEY,
  REMOTE_AUTH_REQUIRED_EVENT,
  RemoteAccessModal,
  RemotePairingGate,
  RemoteRailButton,
  fetchRemoteStatus,
  useNeedsMeNotifications,
  useRemoteAccess,
  useResumeRefresh,
  type RemoteAccessController,
  type RemoteStatus
} from '../panels/remote-access/RemoteAccess';

const UI_ROOT = join(import.meta.dirname, '..', '..');
const PUBLIC_ROOT = join(UI_ROOT, 'public');
const MODULE_ROOT = join(UI_ROOT, 'src', 'panels', 'remote-access');

let container: HTMLDivElement;
let root: Root;
let notices: string[];
let noticeListener: (e: Event) => void;
let visibilityStateValue: DocumentVisibilityState = 'visible';

function setVisibility(next: DocumentVisibilityState) {
  visibilityStateValue = next;
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function render(node: ReactNode) {
  act(() => {
    flushSync(() => root.render(node));
  });
}

function click(el: Element | null | undefined) {
  expect(el).not.toBeNull();
  act(() => {
    flushSync(() => (el as HTMLElement).click());
  });
}

function setInputValue(input: HTMLInputElement | null | undefined, value: string) {
  expect(input).not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    flushSync(() => {
      setter.call(input, value);
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
  });
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function makeController(overrides: Partial<RemoteAccessController> = {}): RemoteAccessController {
  return {
    status: {
      authenticated: true,
      authMode: 'local_loopback',
      remoteEnabled: false,
      keepAwakeEnabled: false,
      keepAwakeActive: false,
      keepAwakeSupported: true,
      machineId: 'mch_0123456789abcdef',
      machineLabel: 'Studio Mac',
      currentDeviceId: null,
      listenHost: '127.0.0.1',
      listenPort: 4519,
      addresses: [
        { kind: 'lan', interface: 'en0', address: '192.168.1.20', url: 'http://192.168.1.20:4519', recommended: false },
        { kind: 'tailscale', interface: 'utun4', address: '100.88.1.2', url: 'http://100.88.1.2:4519', recommended: true },
        { kind: 'loopback', interface: 'lo0', address: '127.0.0.1', url: 'http://127.0.0.1:4519', recommended: false }
      ],
      pairedDevicesCount: 1
    },
    ready: true,
    authenticated: true,
    claiming: false,
    claimError: '',
    canInstall: false,
    installed: false,
    notifyEnabled: false,
    notifyPermission: 'default',
    openModal: vi.fn(),
    reloadStatus: vi.fn(async () => overrides.status ?? null),
    setStatus: vi.fn(),
    claimWithCode: vi.fn(async () => undefined),
    triggerInstall: vi.fn(async () => undefined),
    setNotifyEnabled: vi.fn(async () => undefined),
    logout: vi.fn(async () => undefined),
    onStreamError: vi.fn(),
    ...overrides
  };
}

function makeBaseApp(overrides: Record<string, any> = {}) {
  return {
    chats: [{ chatId: 'c1', title: 'Chat 1', directory: '/srv/project-a', roleId: 'role-mgr', revision: 1, status: 'active', settings: {} }],
    roles: [{ roleId: 'role-mgr', name: '项目总管', studioAuthority: true, permissionMode: 'full-access', runtimeConfigId: 'rc1', resources: [] }],
    configs: [{ runtimeConfigId: 'rc1', runtimeId: 'rt1', model: { providerId: 'openai', modelId: 'gpt-5' } }],
    rt: [{ runtimeId: 'rt1', kind: 'codex', version: '1.0.0', brand: { name: 'Codex' }, capabilities: { permissionModes: { constraints: { defaultMode: 'full-access', supportedModes: ['full-access'] } } } }],
    res: [],
    keys: [],
    mem: [],
    prefs: {},
    work: {},
    seed: {},
    unread: [],
    pulse: 0,
    dark: false,
    section: 'chats',
    key: '',
    path: 'chats',
    visit: {},
    refresh: vi.fn(async () => undefined),
    go: vi.fn(),
    fresh: vi.fn(),
    invalidate: vi.fn(),
    pop: vi.fn(),
    close: vi.fn(),
    mob: vi.fn(),
    setUnread: vi.fn(),
    command: vi.fn(),
    current: { chatId: 'c1', title: 'Chat 1', roleId: 'role-mgr', revision: 1, status: 'active', settings: {} },
    ...overrides
  };
}

// Independent GF(256) / ISO 18004 QR L-level verifier to confirm matrices decode back verbatim with 0 RS syndrome.
const DECODE_SPECS: Record<number, { ec: number; g1n: number; g1k: number; g2n: number; g2k: number; align: number[] }> = {
  1: { ec: 7, g1n: 1, g1k: 19, g2n: 0, g2k: 0, align: [] },
  2: { ec: 10, g1n: 1, g1k: 34, g2n: 0, g2k: 0, align: [6, 18] },
  3: { ec: 15, g1n: 1, g1k: 55, g2n: 0, g2k: 0, align: [6, 22] },
  4: { ec: 20, g1n: 1, g1k: 80, g2n: 0, g2k: 0, align: [6, 26] },
  5: { ec: 26, g1n: 1, g1k: 108, g2n: 0, g2k: 0, align: [6, 30] },
  6: { ec: 18, g1n: 2, g1k: 68, g2n: 0, g2k: 0, align: [6, 34] },
  7: { ec: 20, g1n: 2, g1k: 78, g2n: 0, g2k: 0, align: [6, 22, 38] },
  8: { ec: 24, g1n: 2, g1k: 97, g2n: 0, g2k: 0, align: [6, 24, 42] },
  9: { ec: 30, g1n: 2, g1k: 116, g2n: 0, g2k: 0, align: [6, 26, 46] },
  10: { ec: 18, g1n: 2, g1k: 68, g2n: 2, g2k: 69, align: [6, 28, 50] }
};

function gfMul(a: number, b: number): number {
  let r = 0;
  for (let i = 0; i < 8; i++) {
    if (b & (1 << i)) r ^= a;
    a = (a << 1) ^ (a & 0x80 ? 0x11d : 0);
  }
  return r;
}

function evalPoly(coeffs: number[], x: number): number {
  let acc = 0;
  for (const c of coeffs) acc = gfMul(acc, x) ^ c;
  return acc;
}

function decodeQrAndVerify(qr: QrMatrix): { format: number; mask: number; text: string } {
  const { size, version, modules } = qr;
  expect(size).toBe(17 + 4 * version);

  // Verify all three 7x7 finder patterns
  for (const [fx, fy] of [[0, 0], [size - 7, 0], [0, size - 7]]) {
    for (let dy = 0; dy < 7; dy++) {
      for (let dx = 0; dx < 7; dx++) {
        const ring = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
        expect(modules[fy + dy][fx + dx]).toBe(ring !== 2);
      }
    }
  }
  // Dark module
  expect(modules[size - 8][8]).toBe(true);

  // Read both copies of 15-bit format info
  const readBit = (x: number, y: number) => (modules[y][x] ? 1 : 0);
  let f1 = 0;
  for (let i = 0; i <= 5; i++) f1 |= readBit(8, i) << i;
  f1 |= readBit(8, 7) << 6;
  f1 |= readBit(8, 8) << 7;
  f1 |= readBit(7, 8) << 8;
  for (let i = 9; i < 15; i++) f1 |= readBit(14 - i, 8) << i;
  let f2 = 0;
  for (let i = 0; i < 8; i++) f2 |= readBit(size - 1 - i, 8) << i;
  for (let i = 8; i < 15; i++) f2 |= readBit(8, size - 15 + i) << i;
  expect(f1).toBe(f2);

  // Verify BCH(15,5) generator 0x537 on unmasked format
  const rawFmt = f1 ^ 0x5412;
  let rem = rawFmt;
  for (let i = 14; i >= 10; i--) {
    if (rem & (1 << i)) rem ^= 0x537 << (i - 10);
  }
  expect(rem).toBe(0);
  const ecLevel = rawFmt >>> 13;
  const mask = (rawFmt >>> 10) & 0b111;
  expect(ecLevel).toBe(0b01); // Level L

  // Mark function modules
  const fn = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  for (let i = 0; i < size; i++) {
    fn[6][i] = true;
    fn[i][6] = true;
    if (i >= 8 && i < size - 8) {
      expect(modules[6][i]).toBe(i % 2 === 0);
      expect(modules[i][6]).toBe(i % 2 === 0);
    }
  }
  for (let y = 0; y < 9; y++) for (let x = 0; x < 9; x++) fn[y][x] = true;
  for (let y = 0; y < 9; y++) for (let x = size - 8; x < size; x++) fn[y][x] = true;
  for (let y = size - 8; y < size; y++) for (let x = 0; x < 9; x++) fn[y][x] = true;
  const spec = DECODE_SPECS[version];
  for (let i = 0; i < spec.align.length; i++) {
    for (let j = 0; j < spec.align.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === spec.align.length - 1) || (i === spec.align.length - 1 && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) fn[spec.align[j] + dy][spec.align[i] + dx] = true;
    }
  }
  if (version >= 7) {
    let vb1 = 0;
    let vb2 = 0;
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      fn[a][b] = true;
      fn[b][a] = true;
      vb1 |= readBit(b, a) << i;
      vb2 |= readBit(a, b) << i;
    }
    expect(vb1).toBe(vb2);
    expect(vb1 >>> 12).toBe(version);
    if (version === 7) expect(vb1).toBe(0x07c94);
  }

  const unmask = (x: number, y: number) =>
    [
      (x + y) % 2 === 0,
      y % 2 === 0,
      x % 3 === 0,
      (x + y) % 3 === 0,
      (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
      ((x * y) % 2) + ((x * y) % 3) === 0,
      (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
      (((x + y) % 2) + ((x * y) % 3)) % 2 === 0
    ][mask];

  const bits: number[] = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        if (!fn[y][x]) bits.push((modules[y][x] !== unmask(x, y)) ? 1 : 0);
      }
    }
  }
  const totalCw = Math.floor(bits.length / 8);
  const cw: number[] = [];
  for (let i = 0; i < totalCw; i++) {
    let b = 0;
    for (let k = 0; k < 8; k++) b = (b << 1) | bits[i * 8 + k];
    cw.push(b);
  }

  const blockDataLens = [
    ...Array<number>(spec.g1n).fill(spec.g1k),
    ...Array<number>(spec.g2n).fill(spec.g2k)
  ];
  const dataBlocks: number[][] = blockDataLens.map(() => []);
  const ecBlocks: number[][] = blockDataLens.map(() => []);
  let idx = 0;
  for (let i = 0; i < Math.max(...blockDataLens); i++) {
    for (let b = 0; b < blockDataLens.length; b++) {
      if (i < blockDataLens[b]) dataBlocks[b].push(cw[idx++]);
    }
  }
  for (let i = 0; i < spec.ec; i++) {
    for (let b = 0; b < blockDataLens.length; b++) ecBlocks[b].push(cw[idx++]);
  }
  expect(idx).toBe(totalCw);

  // Check RS syndromes (must vanish at alpha^0 .. alpha^(ec-1))
  for (let b = 0; b < dataBlocks.length; b++) {
    const poly = [...dataBlocks[b], ...ecBlocks[b]];
    let rootVal = 1;
    for (let s = 0; s < spec.ec; s++) {
      expect(evalPoly(poly, rootVal)).toBe(0);
      rootVal = gfMul(rootVal, 2);
    }
  }

  const dataBytes = dataBlocks.flat();
  const dataBits: number[] = [];
  for (const byte of dataBytes) for (let k = 7; k >= 0; k--) dataBits.push((byte >>> k) & 1);
  const readN = (start: number, n: number) => {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | dataBits[start + i];
    return v;
  };
  expect(readN(0, 4)).toBe(0b0100); // Byte mode
  const countBits = version <= 9 ? 8 : 16;
  const len = readN(4, countBits);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = readN(4 + countBits + i * 8, 8);
  return { format: f1, mask, text: new TextDecoder().decode(out) };
}

function hexLuminance(hex: string): number {
  const clean = hex.replace('#', '');
  const rgb = [0, 2, 4].map((i) => {
    const c = parseInt(clean.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

function contrastRatio(a: string, b: string): number {
  const l1 = hexLuminance(a);
  const l2 = hexLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xffffffff) >>> 0;
}

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  sessionStorage.clear();
  visibilityStateValue = 'visible';
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visibilityStateValue
  });
  history.replaceState(null, '', '/');
  notices = [];
  noticeListener = (e: Event) => notices.push(String((e as CustomEvent).detail));
  window.addEventListener('notice', noticeListener);
  Element.prototype.scrollIntoView = vi.fn();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  window.removeEventListener('notice', noticeListener);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  act(() => {
    flushSync(() => root.unmount());
  });
  delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  container.remove();
});

describe('F2 local ISO/IEC 18004 QR encoder', () => {
  it('encodes pairing URLs across V1..V10 deterministically with valid RS codes and zero network calls', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const samples = [
      'A',
      'https://s.io/#pair=abc',
      'http://100.88.1.2:4519/#pair=' + 'x'.repeat(43), // ~72 bytes -> V4
      'http://100.88.1.2:4519/#pair=' + 'y'.repeat(51), // 80 bytes -> V5
      'https://mac.example.com/#pair=' + 'z'.repeat(120), // 150 bytes -> V7 (version info)
      'https://remote.example.com/sidera/#pair=' + 'k'.repeat(180), // 220 bytes -> V9
      'https://r.ex/#pair=' + 'm'.repeat(252), // 271 bytes -> V10 (16-bit count + mixed blocks)
      'SIDERA-测试-482915'
    ];

    for (const sample of samples) {
      const first = encodeQr(sample);
      const second = encodeQr(sample);
      expect(second.modules).toEqual(first.modules);
      expect(second.mask).toBe(first.mask);

      const decoded = decodeQrAndVerify(first);
      expect(decoded.text).toBe(sample);

      const svg = qrToSvg(first, { label: '配对码' });
      const expectedBox = first.size + 8;
      expect(svg).toContain(`viewBox="0 0 ${expectedBox} ${expectedBox}"`);
      expect(svg).toContain('shape-rendering="crispEdges"');
      expect(svg).toContain('aria-label="配对码"');
    }

    expect(encodeQr('http://100.88.1.2:4519/#pair=' + 'x'.repeat(43)).version).toBe(4);
    expect(encodeQr('http://100.88.1.2:4519/#pair=' + 'y'.repeat(51)).version).toBe(5);
    expect(encodeQr('https://mac.example.com/#pair=' + 'z'.repeat(120)).version).toBe(7);
    expect(encodeQr('https://r.ex/#pair=' + 'm'.repeat(252)).version).toBe(10);
    expect(() => encodeQr('')).toThrow(RangeError);
    expect(() => encodeQr('a'.repeat(272))).toThrow(RangeError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('F2 remote status 404 fallback, 401 gate, and #pair= auto-claim', () => {
  it('silently degrades GET /api/remote/status 404 to local_loopback with zero console.error', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })));

    const status = await fetchRemoteStatus();
    expect(status.authenticated).toBe(true);
    expect(status.authMode).toBe('local_loopback');
    expect(status.remoteEnabled).toBe(false);
    expect(status.unsupported).toBe(true);
    expect(errSpy).not.toHaveBeenCalled();
    expect(notices).toHaveLength(0);
  });

  it('sends credentials: same-origin and dispatches sidera:remote-auth-required on 401 remote_auth_required', async () => {
    const seenInit: RequestInit[] = [];
    const events: Event[] = [];
    const listener = (e: Event) => events.push(e);
    window.addEventListener(REMOTE_AUTH_REQUIRED_EVENT, listener);

    let mode = 'remote';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        if (init) seenInit.push(init);
        if (mode === 'remote') return jsonResponse({ error: 'remote_auth_required', message: '请配对' }, 401);
        if (mode === 'nested') return jsonResponse({ error: { code: 'remote_auth_required', message: '请配对' } }, 401);
        return jsonResponse({ error: 'other_error', message: 'nope' }, 401);
      })
    );

    await expect(api('chats')).rejects.toThrow('请配对');
    expect(seenInit[0].credentials).toBe('same-origin');
    expect(events).toHaveLength(1);

    mode = 'nested';
    await expect(api('chats')).rejects.toThrow('请配对');
    expect(events).toHaveLength(2);

    mode = 'other';
    await expect(api('chats')).rejects.toThrow('nope');
    expect(events).toHaveLength(2);

    window.removeEventListener(REMOTE_AUTH_REQUIRED_EVENT, listener);
  });

  it('erases #pair= from location.hash immediately before claim resolves and pairs seamlessly', async () => {
    history.replaceState(null, '', '/chats#pair=tok_secret_256bit');
    let resolveClaim: ((res: Response) => void) | undefined;
    const claimedBodies: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/remote/pairings/claim') {
          claimedBodies.push(JSON.parse(String(init?.body)));
          return new Promise<Response>((resolve) => {
            resolveClaim = resolve;
          });
        }
        if (url === '/api/remote/status') {
          return Promise.resolve(
            jsonResponse({
              ok: true,
              data: {
                authenticated: true,
                authMode: 'paired_device',
                remoteEnabled: true,
                machineId: 'mch_abc',
                machineLabel: 'Home Mac',
                currentDeviceId: 'dev_1'
              }
            })
          );
        }
        return Promise.resolve(jsonResponse({ ok: true, data: {} }));
      })
    );

    let latest!: RemoteAccessController;
    const onUnauth = vi.fn();
    function Harness() {
      latest = useRemoteAccess({ pop: vi.fn(), onUnauthenticated: onUnauth, onOpenProject: vi.fn() });
      return latest.claiming ? <RemotePairingGate status={latest.status} claiming onClaim={latest.claimWithCode} /> : <div id="ok" />;
    }

    render(<Harness />);
    // Hash must already be stripped while claim request is still pending!
    expect(location.hash).toBe('');
    expect(location.pathname).toBe('/chats');
    expect(claimedBodies).toHaveLength(1);
    expect(claimedBodies[0].token).toBe('tok_secret_256bit');
    expect(container.textContent).toContain('正在验证配对链接');

    resolveClaim!(
      jsonResponse({
        ok: true,
        data: { deviceId: 'dev_1', label: 'Android Chrome', expiresAt: '2027-01-15T00:00:00Z', machineId: 'mch_abc', machineLabel: 'Home Mac' }
      })
    );
    await flushMicrotasks();

    expect(latest.authenticated).toBe(true);
    expect(latest.status?.authMode).toBe('paired_device');
    expect(notices).toContain('设备配对成功');

    // Subsequent 401 event moves back to unauthenticated
    act(() => {
      window.dispatchEvent(new CustomEvent(REMOTE_AUTH_REQUIRED_EVENT));
    });
    await flushMicrotasks();
    expect(latest.authenticated).toBe(false);
    expect(onUnauth).toHaveBeenCalledTimes(1);
  });

  it('erases ?pair= query token from the address bar immediately before claim resolves and pairs seamlessly', async () => {
    history.replaceState(null, '', '/chats?keep=1&pair=tok_query_256bit#focus');
    let resolveClaim: ((res: Response) => void) | undefined;
    const claimedBodies: any[] = [];
    const fetchCalls: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = Object.fromEntries(
          Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])
        );
        fetchCalls.push({ url, headers });
        if (url === '/api/remote/pairings/claim') {
          claimedBodies.push(JSON.parse(String(init?.body)));
          return new Promise<Response>((resolve) => {
            resolveClaim = resolve;
          });
        }
        if (url === '/api/remote/status') {
          return Promise.resolve(
            jsonResponse({
              ok: true,
              data: {
                authenticated: true,
                authMode: 'paired_device',
                remoteEnabled: true,
                machineId: 'mch_abc',
                machineLabel: 'Home Mac',
                currentDeviceId: 'dev_1'
              }
            })
          );
        }
        return Promise.resolve(jsonResponse({ ok: true, data: {} }));
      })
    );

    let latest!: RemoteAccessController;
    const onUnauth = vi.fn();
    function Harness() {
      latest = useRemoteAccess({ pop: vi.fn(), onUnauthenticated: onUnauth, onOpenProject: vi.fn() });
      return latest.claiming ? <RemotePairingGate status={latest.status} claiming onClaim={latest.claimWithCode} /> : <div id="ok" />;
    }

    render(<Harness />);
    expect(location.pathname).toBe('/chats');
    expect(location.search).toBe('?keep=1');
    expect(location.hash).toBe('#focus');
    expect(claimedBodies).toHaveLength(1);
    expect(claimedBodies[0].token).toBe('tok_query_256bit');
    expect(container.textContent).toContain('正在验证配对链接');
    const claimCall = fetchCalls.find((call) => call.url === '/api/remote/pairings/claim');
    expect(claimCall?.headers['x-sidera-client']).toBe('ui');

    resolveClaim!(
      jsonResponse({
        ok: true,
        data: { deviceId: 'dev_1', label: 'Android Chrome', expiresAt: '2027-01-15T00:00:00Z', machineId: 'mch_abc', machineLabel: 'Home Mac' }
      })
    );
    await flushMicrotasks();

    expect(latest.authenticated).toBe(true);
    expect(latest.status?.authMode).toBe('paired_device');
    expect(notices).toContain('设备配对成功');
    const statusCall = fetchCalls.find((call) => call.url === '/api/remote/status');
    expect(statusCall?.headers['x-sidera-client']).toBe('ui');
  });

  it('submits manual 6-digit pairing code ignoring spaces/hyphens and shows disabled/429 feedback', async () => {
    const onClaim = vi.fn(async () => undefined);
    const status: RemoteStatus = {
      authenticated: false,
      authMode: 'unauthenticated',
      remoteEnabled: true,
      machineId: 'mch_1',
      machineLabel: 'Work MacBook'
    };

    render(<RemotePairingGate status={status} onClaim={onClaim} />);
    expect(container.textContent).toContain('Work MacBook');

    const codeInput = container.querySelector<HTMLInputElement>('input[aria-label="6 位配对码"]')!;
    const labelInput = container.querySelector<HTMLInputElement>('input[aria-label="设备备注名"]')!;
    const submitBtn = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submitBtn.disabled).toBe(true);

    setInputValue(codeInput, '482 - 915');
    setInputValue(labelInput, 'Pixel 9');
    expect(submitBtn.disabled).toBe(false);
    click(submitBtn);
    await flushMicrotasks();

    expect(onClaim).toHaveBeenCalledWith('482915', 'Pixel 9');

    // Rate limited 429 error feedback
    onClaim.mockRejectedValueOnce(Object.assign(new Error('rate'), { status: 429, code: 'pairing_rate_limited' }));
    click(submitBtn);
    await flushMicrotasks();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('配对尝试过于频繁');

    // Host disabled state
    render(<RemotePairingGate status={{ ...status, remoteEnabled: false }} onClaim={onClaim} />);
    expect(container.textContent).toContain('宿主机尚未开启远程访问');
    expect(container.querySelector('input[aria-label="6 位配对码"]')).toBeNull();
  });
});

describe('F2 RemoteAccessModal (Mac host & paired mobile views)', () => {
  it('supports settings toggles, Tailscale-first address pick, custom URL persistence, QR generation, and device revoke', async () => {
    let serverStatus: RemoteStatus = makeController().status!;
    let devices = [
      {
        deviceId: 'dev_1',
        label: 'Pixel 9 Pro',
        userAgentSummary: 'Android Chrome',
        createdAt: '2026-12-16T00:00:00Z',
        lastSeenAt: new Date().toISOString(),
        expiresAt: '2027-01-15T00:00:00Z',
        current: false
      }
    ];
    const patchBodies: any[] = [];
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/remote/status') return jsonResponse({ ok: true, data: serverStatus });
      if (url === '/api/remote/devices' && method === 'GET') return jsonResponse({ ok: true, data: { items: devices } });
      if (url === '/api/remote/settings' && method === 'PATCH') {
        const body = JSON.parse(String(init?.body));
        patchBodies.push(body);
        serverStatus = { ...serverStatus, ...body };
        return jsonResponse({ ok: true, data: serverStatus });
      }
      if (url === '/api/remote/pairings' && method === 'POST') {
        serverStatus = { ...serverStatus, remoteEnabled: true };
        return jsonResponse(
          {
            ok: true,
            data: {
              pairingId: 'pair_1',
              pairingToken: 'tok_abc123',
              pairingCode: '482915',
              expiresAt: new Date(Date.now() + 300_000).toISOString(),
              ttlSeconds: 300,
              remoteEnabled: true
            }
          },
          201
        );
      }
      if (url === '/api/remote/devices/dev_1' && method === 'DELETE') {
        devices = [];
        serverStatus = { ...serverStatus, pairedDevicesCount: 0 };
        return jsonResponse({ ok: true, data: { revoked: true, deviceId: 'dev_1' } });
      }
      return jsonResponse({ ok: true, data: {} });
    });
    vi.stubGlobal('fetch', fetchSpy);
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

    const setStatusSpy = vi.fn();
    const reloadSpy = vi.fn(async () => serverStatus);
    function ModalHarness() {
      const [status, setStatusState] = useState<RemoteStatus>(serverStatus);
      const ctrl = makeController({
        status,
        setStatus: (next) => {
          setStatusSpy(next);
          setStatusState(next);
        },
        reloadStatus: reloadSpy
      });
      return (
        <ctx.Provider value={makeBaseApp({ remote: status, remoteAccess: ctrl })}>
          <RemoteAccessModal />
        </ctx.Provider>
      );
    }

    render(<ModalHarness />);
    await flushMicrotasks(12);

    const modalText = document.querySelector('.remoteModal')!.textContent!;
    expect(modalText).toContain('Studio Mac');
    expect(modalText).toContain('mch_0123456789abcdef');
    expect(modalText).toContain('sidera serve --host 0.0.0.0 --remote');
    expect(modalText).toContain('Pixel 9 Pro');

    // Default address picker picks Tailscale over LAN
    const pickBtn = document.querySelector<HTMLButtonElement>('button[aria-label="配对访问地址"]')!;
    expect(pickBtn.textContent).toContain('Tailscale');
    expect(pickBtn.textContent).toContain('100.88.1.2');

    // Toggle remoteEnabled & keepAwakeEnabled (strict allowed keys)
    click(document.querySelector('button[role="switch"][aria-label="允许已配对设备远程访问"]'));
    await flushMicrotasks();
    click(document.querySelector('button[role="switch"][aria-label="防止空闲休眠断网（Keep Mac Awake）"]'));
    await flushMicrotasks();
    expect(patchBodies).toEqual([{ remoteEnabled: true }, { keepAwakeEnabled: true }]);
    expect(setStatusSpy).toHaveBeenCalledTimes(2);

    // Switch to custom external HTTPS domain and verify persistence
    click(pickBtn);
    const customOpt = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((b) =>
      b.textContent?.includes('自定义外部 HTTPS 域名')
    );
    click(customOpt);
    const customInput = document.querySelector<HTMLInputElement>('input[aria-label="自定义外部访问地址"]')!;
    setInputValue(customInput, 'https://mac.example.com/');
    expect(localStorage.getItem(CUSTOM_BASE_URL_KEY)).toBe('https://mac.example.com/');

    // Generate 5-min pairing code -> local SVG + 6-digit code + copy link
    const genBtn = [...document.querySelectorAll<HTMLButtonElement>('.remoteModal button')].find((b) =>
      b.textContent?.includes('生成 5 分钟一次性配对码')
    );
    click(genBtn);
    await flushMicrotasks();

    expect(document.querySelector('[data-testid="pairing-code"]')?.textContent).toBe('482 915');
    expect(document.querySelector('svg[aria-label="设备配对二维码"] path')?.getAttribute('d')).toBeTruthy();

    const copyBtn = [...document.querySelectorAll<HTMLButtonElement>('.remoteModal button')].find((b) =>
      b.textContent?.includes('复制配对链接')
    );
    click(copyBtn);
    await flushMicrotasks();
    expect(writeText).toHaveBeenCalledWith('https://mac.example.com/#pair=tok_abc123');

    // Verify no external QR API calls
    expect(fetchSpy.mock.calls.every(([u]) => String(u).startsWith('/api/'))).toBe(true);

    // Revoke device
    const revokeBtn = [...document.querySelectorAll<HTMLButtonElement>('.remoteDeviceRow button')].find((b) =>
      b.textContent?.includes('吊销')
    );
    click(revokeBtn);
    await flushMicrotasks();
    expect(document.querySelector('.remoteModal')!.textContent).toContain('暂无已配对的远程设备');

    // Remount modal and verify custom HTTPS URL is restored from localStorage
    render(null);
    render(<ModalHarness />);
    await flushMicrotasks(12);
    expect(document.querySelector<HTMLInputElement>('input[aria-label="自定义外部访问地址"]')?.value).toBe(
      'https://mac.example.com/'
    );
  });

  it('handles paired_device view, notification toggle, needs_me dedup, logout, and rail button dot', async () => {
    const requestPermission = vi.fn(async () => 'granted' as NotificationPermission);
    const showNotification = vi.fn(async (_title: string, _opts?: { body?: string }) => undefined);
    class FakeNotification {
      static permission: NotificationPermission = 'default';
      static requestPermission = requestPermission;
      constructor(public title: string, public opts?: any) {}
      close() {}
    }
    vi.stubGlobal('Notification', FakeNotification);
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        getRegistration: vi.fn(async () => ({ showNotification })),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      }
    });

    const pairedStatus: RemoteStatus = {
      authenticated: true,
      authMode: 'paired_device',
      remoteEnabled: true,
      machineId: 'mch_home',
      machineLabel: 'Home Studio',
      currentDeviceId: 'dev_9'
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/remote/status') return jsonResponse({ ok: true, data: pairedStatus });
        if (url === '/api/remote/logout') return jsonResponse({ ok: true, data: { loggedOut: true } });
        return jsonResponse({ ok: true, data: {} });
      })
    );

    const onUnauth = vi.fn();
    let ctrl!: RemoteAccessController;
    const closeSpy = vi.fn();
    function Harness() {
      ctrl = useRemoteAccess({ pop: vi.fn(), onUnauthenticated: onUnauth, onOpenProject: vi.fn() });
      return (
        <ctx.Provider value={makeBaseApp({ remote: ctrl.status, remoteAccess: ctrl, close: closeSpy })}>
          <RemoteRailButton />
          {ctrl.ready && <RemoteAccessModal />}
        </ctx.Provider>
      );
    }

    render(<Harness />);
    await flushMicrotasks();

    expect(container.querySelector('.remoteRailDot')).not.toBeNull();
    const modalText = document.querySelector('.remoteModal')!.textContent!;
    expect(modalText).toContain('Home Studio');
    expect(modalText).toContain('添加到主屏幕');

    // Capture beforeinstallprompt and trigger install
    const promptSpy = vi.fn(async () => undefined);
    const installEvt = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
      prompt: promptSpy,
      userChoice: Promise.resolve({ outcome: 'accepted' as const })
    });
    act(() => {
      window.dispatchEvent(installEvt);
    });
    const installBtn = [...document.querySelectorAll<HTMLButtonElement>('.remoteModal button')].find((b) =>
      b.textContent?.includes('安装 SIDERA 到手机桌面')
    );
    click(installBtn);
    await flushMicrotasks();
    expect(promptSpy).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.remoteModal')!.textContent).toContain('已安装为桌面应用');

    // Toggle notifications on
    click(document.querySelector('button[role="switch"][aria-label="需要我拍板时发送系统通知"]'));
    await flushMicrotasks();
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(NOTIFY_NEEDS_ME_KEY)).toBe('true');

    // Logout
    const logoutBtn = [...document.querySelectorAll<HTMLButtonElement>('.remoteModal button')].find((b) =>
      b.textContent?.includes('退出本设备远程连接')
    );
    click(logoutBtn);
    await flushMicrotasks();
    expect(onUnauth).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    // Test useNeedsMeNotifications seeding & revision deduplication
    FakeNotification.permission = 'granted';
    let summaries = [{ projectKey: '/srv/app', displayName: 'app', needsMe: 1 }];
    let demands = [{ demandId: 'd1', title: '旧需求', status: 'awaiting_plan', revision: 1 }];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/task-space/summaries') return jsonResponse({ ok: true, data: summaries });
        if (url.startsWith('/api/task-space/board')) return jsonResponse({ ok: true, data: { demands, tasks: [] } });
        return jsonResponse({ ok: true, data: {} });
      })
    );

    function NotifyHarness({ pulse }: { pulse: number }) {
      useNeedsMeNotifications({ enabled: true, taskPulse: pulse, onOpenProject: vi.fn() });
      return null;
    }
    render(<NotifyHarness pulse={0} />);
    await flushMicrotasks();
    expect(showNotification).not.toHaveBeenCalled(); // Initial seed stays silent

    // New demand enters awaiting_merge -> notifies once
    summaries = [{ projectKey: '/srv/app', displayName: 'app', needsMe: 2 }];
    demands = [
      { demandId: 'd1', title: '旧需求', status: 'awaiting_plan', revision: 1 },
      { demandId: 'd2', title: '登录改造', status: 'awaiting_merge', revision: 3 }
    ];
    render(<NotifyHarness pulse={1} />);
    await flushMicrotasks();
    expect(showNotification).toHaveBeenCalledTimes(1);
    expect(showNotification.mock.calls[0]?.[1]?.body).toContain('登录改造');

    // Same revision repeated -> deduplicated, no second notification
    render(<NotifyHarness pulse={2} />);
    await flushMicrotasks();
    expect(showNotification).toHaveBeenCalledTimes(1);
  });

  it('hides host Finder picker buttons when paired_device while keeping web browsing intact', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith('/api/workspace-directories')) {
          return jsonResponse({
            ok: true,
            data: { homeDirectory: '/srv', currentPath: '/srv', parentPath: '/', directories: [{ name: 'project-a', path: '/srv/project-a' }] }
          });
        }
        return jsonResponse({ ok: true, data: [] });
      })
    );

    const pairedRemote: RemoteStatus = {
      authenticated: true,
      authMode: 'paired_device',
      remoteEnabled: true,
      machineId: 'mch_1',
      machineLabel: 'Mac'
    };
    const localRemote: RemoteStatus = { ...pairedRemote, authMode: 'local_loopback' };

    // Directory modal
    render(
      <ctx.Provider value={makeBaseApp({ remote: pairedRemote })}>
        <Directory value="" change={vi.fn()} />
      </ctx.Provider>
    );
    await flushMicrotasks();
    expect(document.body.textContent).not.toContain('从访达选择');
    expect(document.body.textContent).toContain('最近使用');
    expect(document.body.textContent).toContain('浏览目录');
    const browseTab = [...document.querySelectorAll<HTMLButtonElement>('.modal button')].find((b) =>
      b.textContent?.includes('浏览目录')
    );
    click(browseTab);
    await flushMicrotasks();
    expect(document.body.textContent).toContain('project-a');

    // Local loopback keeps Finder button
    render(
      <ctx.Provider value={makeBaseApp({ remote: localRemote })}>
        <Directory value="" change={vi.fn()} />
      </ctx.Provider>
    );
    await flushMicrotasks();
    expect(document.body.textContent).toContain('从访达选择');

    // Studio ScanSkills hides local picker on paired_device
    let capturedPopup: ReactNode = null;
    const pop = vi.fn((node: ReactNode) => {
      capturedPopup = node;
    });
    render(
      <ctx.Provider value={makeBaseApp({ section: 'skills', remote: pairedRemote, pop })}>
        <Studio />
      </ctx.Provider>
    );
    click(document.querySelector('button[aria-label="从本机导入技能"]'));
    expect(capturedPopup).not.toBeNull();
    render(
      <ctx.Provider value={makeBaseApp({ section: 'skills', remote: pairedRemote })}>
        {capturedPopup}
      </ctx.Provider>
    );
    await flushMicrotasks();
    expect(document.body.textContent).not.toContain('选择本地技能目录');

    // Systems MCP Connection hides cwd folder picker on paired_device
    capturedPopup = null;
    render(
      <ctx.Provider value={makeBaseApp({ section: 'connections', remote: pairedRemote, pop })}>
        <Connections />
      </ctx.Provider>
    );
    const addMcpBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('新建 MCP 服务')
    );
    click(addMcpBtn);
    render(
      <ctx.Provider value={makeBaseApp({ section: 'connections', remote: pairedRemote })}>
        {capturedPopup}
      </ctx.Provider>
    );
    await flushMicrotasks();
    expect(document.querySelector('button[aria-label="选择目录"]')).toBeNull();
  });
});

describe('F2 background zero-polling and resume refresh', () => {
  it('pauses Composer 4s inbox and 8s presence polling when hidden, releases idle once, and resumes on visible', async () => {
    vi.useFakeTimers();
    const calls: { url: string; body: any }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ url, body });
        if (url.startsWith('/api/cli/orchestration/inbox?')) {
          return jsonResponse({ ok: true, data: { parkedCount: 2, runningDispatchesCount: 1 } });
        }
        return jsonResponse({ ok: true, data: {} });
      })
    );

    const inboxCount = () => calls.filter((c) => c.url.startsWith('/api/cli/orchestration/inbox?')).length;
    const presenceCalls = () => calls.filter((c) => c.url === '/api/cli/orchestration/presence');

    render(
      <ctx.Provider value={makeBaseApp()}>
        <Composer
          data={{ inputs: [], records: [] }}
          draft="working on plan"
          write={vi.fn()}
          editDir={vi.fn()}
          attach={[]}
          setAttach={vi.fn()}
          dir=""
          reload={vi.fn()}
          bottom={false}
          jump={vi.fn()}
        />
      </ctx.Provider>
    );
    await flushMicrotasks();

    expect(inboxCount()).toBe(1);
    expect(presenceCalls().map((c) => c.body)).toEqual([{ chatId: 'c1', active: true, reason: 'typing' }]);

    // Go hidden -> 1 idle release, then strictly 0 requests over 32s
    setVisibility('hidden');
    await flushMicrotasks();
    expect(presenceCalls().at(-1)?.body).toEqual({ chatId: 'c1', active: false, reason: 'idle' });

    const inboxWhileHiddenStart = inboxCount();
    const presenceWhileHiddenStart = presenceCalls().length;
    await act(async () => {
      vi.advanceTimersByTime(32_000);
    });
    await flushMicrotasks();
    expect(inboxCount()).toBe(inboxWhileHiddenStart);
    expect(presenceCalls()).toHaveLength(presenceWhileHiddenStart);

    // Return to visible -> immediate inbox reload + immediate typing presence, then 4s cadence resumes
    setVisibility('visible');
    await flushMicrotasks();
    expect(inboxCount()).toBe(inboxWhileHiddenStart + 1);
    expect(presenceCalls().at(-1)?.body).toEqual({ chatId: 'c1', active: true, reason: 'typing' });

    await act(async () => {
      vi.advanceTimersByTime(4_000);
    });
    await flushMicrotasks();
    expect(inboxCount()).toBe(inboxWhileHiddenStart + 2);
  });

  it('triggers useResumeRefresh only when hidden longer than 5s', () => {
    vi.useFakeTimers();
    const onResume = vi.fn();
    function Harness() {
      useResumeRefresh(true, onResume);
      return null;
    }
    render(<Harness />);

    setVisibility('hidden');
    vi.advanceTimersByTime(3_000);
    setVisibility('visible');
    expect(onResume).not.toHaveBeenCalled();

    setVisibility('hidden');
    vi.advanceTimersByTime(6_000);
    setVisibility('visible');
    expect(onResume).toHaveBeenCalledTimes(1);
  });
});

describe('F2 PWA assets, SW cache safety, WCAG AA contrast, and static redlines', () => {
  it('ships valid manifest.webmanifest, index.html meta tags, and PNG IHDR icons', () => {
    const manifest = JSON.parse(readFileSync(join(PUBLIC_ROOT, 'manifest.webmanifest'), 'utf8'));
    expect(manifest.name).toBe('SIDERA 工作台');
    expect(manifest.short_name).toBe('SIDERA');
    expect(manifest.start_url).toBe('/');
    expect(manifest.scope).toBe('/');
    expect(manifest.display).toBe('standalone');
    expect(manifest.background_color).toBe('#16171b');
    expect(manifest.theme_color).toBe('#16171b');
    expect(manifest.icons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' }),
        expect.objectContaining({ src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' }),
        expect.objectContaining({ src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }),
        expect.objectContaining({ src: '/icons/sidera-icon.svg', type: 'image/svg+xml' })
      ])
    );

    const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    for (const [file, expected] of [['icon-192.png', 192], ['icon-512.png', 512]] as const) {
      const buf = readFileSync(join(PUBLIC_ROOT, 'icons', file));
      expect(buf.subarray(0, 8).equals(pngSig)).toBe(true);
      expect(buf.subarray(12, 16).toString('ascii')).toBe('IHDR');
      expect(buf.readUInt32BE(16)).toBe(expected);
      expect(buf.readUInt32BE(20)).toBe(expected);
      expect(buf.readUInt32BE(29)).toBe(crc32(buf.subarray(12, 29)));
    }

    const svg = readFileSync(join(PUBLIC_ROOT, 'icons', 'sidera-icon.svg'), 'utf8');
    expect(svg).toContain('<svg');
    expect(svg).toContain('viewBox="0 0 512 512"');

    const html = readFileSync(join(UI_ROOT, 'index.html'), 'utf8');
    expect(html).toContain('rel="manifest" href="/manifest.webmanifest"');
    expect(html).toContain('href="/icons/sidera-icon.svg"');
    expect(html).toContain('rel="apple-touch-icon" href="/icons/icon-192.png"');
    expect(html).toContain('name="theme-color" content="#fdfcfb" media="(prefers-color-scheme: light)"');
    expect(html).toContain('name="theme-color" content="#16171b" media="(prefers-color-scheme: dark)"');
    expect(html).toContain('name="mobile-web-app-capable" content="yes"');
  });

  it('enforces Cache-First only for same-origin static assets and never caches /api/*, SSE, or HTML in sw.js', async () => {
    const swCode = readFileSync(join(PUBLIC_ROOT, 'sw.js'), 'utf8');
    const listeners = new Map<string, (e: any) => void>();
    const store = new Map<string, Map<string, Response>>();
    store.set('sidera-static-v0', new Map());
    const openCache = async (name: string) => {
      if (!store.has(name)) store.set(name, new Map());
      const bucket = store.get(name)!;
      return {
        match: async (req: Request) => bucket.get(req.url),
        put: async (req: Request, res: Response) => {
          bucket.set(req.url, res);
        }
      };
    };
    const fakeFetch = vi.fn(async (req: Request) => {
      if (req.url.includes('offline')) throw new Error('offline');
      const res = new Response('ok:' + req.url, { status: 200 });
      Object.defineProperty(res, 'type', { value: 'basic' });
      return res;
    });
    const fakeClients = {
      claim: vi.fn(async () => undefined),
      matchAll: vi.fn<() => Promise<any[]>>(async () => []),
      openWindow: vi.fn(async () => undefined)
    };
    const sandbox: any = {
      URL,
      Response,
      fetch: fakeFetch,
      caches: {
        open: openCache,
        keys: async () => [...store.keys()],
        delete: async (k: string) => store.delete(k)
      },
      self: {
        location: { origin: 'https://sidera.local' },
        skipWaiting: vi.fn(async () => undefined),
        clients: fakeClients,
        addEventListener: (type: string, fn: (e: any) => void) => listeners.set(type, fn)
      }
    };
    vm.runInNewContext(swCode, sandbox);

    const runWait = async (type: string, extra: Record<string, any> = {}) => {
      const waits: Promise<any>[] = [];
      let responded: Promise<Response> | undefined;
      listeners.get(type)!({
        waitUntil: (p: Promise<any>) => waits.push(p),
        respondWith: (p: Promise<Response>) => {
          responded = p;
        },
        ...extra
      });
      await Promise.all(waits);
      return responded ? await responded : undefined;
    };

    // activate removes old cache
    await runWait('activate');
    expect(store.has('sidera-static-v0')).toBe(false);

    const makeReq = (url: string, opts: { method?: string; accept?: string; mode?: string } = {}) =>
      ({
        url,
        method: opts.method ?? 'GET',
        mode: opts.mode ?? 'cors',
        headers: new Headers(opts.accept ? { accept: opts.accept } : {})
      }) as unknown as Request;

    // /api/*, SSE, POST, cross-origin are strictly untouched (not intercepted)
    for (const req of [
      makeReq('https://sidera.local/api/chats'),
      makeReq('https://sidera.local/api/remote/status'),
      makeReq('https://sidera.local/api/ui-events', { accept: 'text/event-stream' }),
      makeReq('https://sidera.local/assets/app.js', { method: 'POST' }),
      makeReq('https://cdn.example.com/assets/app.js')
    ]) {
      const res = await runWait('fetch', { request: req });
      expect(res).toBeUndefined();
    }

    // Static asset is cached and served Cache-First on second fetch
    const assetReq = makeReq('https://sidera.local/assets/index-abc.js');
    const first = await runWait('fetch', { request: assetReq });
    expect(await first!.text()).toBe('ok:https://sidera.local/assets/index-abc.js');
    expect(fakeFetch).toHaveBeenCalledTimes(1);
    const second = await runWait('fetch', { request: assetReq });
    expect(await second!.text()).toBe('ok:https://sidera.local/assets/index-abc.js');
    expect(fakeFetch).toHaveBeenCalledTimes(1);

    // Navigation HTML is never cached; offline returns 503 HTML hint
    const navOnline = await runWait('fetch', { request: makeReq('https://sidera.local/', { mode: 'navigate' }) });
    expect(navOnline?.status).toBe(200);
    const navOffline = await runWait('fetch', { request: makeReq('https://sidera.local/offline', { mode: 'navigate' }) });
    expect(navOffline?.status).toBe(503);
    expect(await navOffline!.text()).toContain('暂时无法连接 SIDERA');

    const cachedUrls = [...(store.get('sidera-static-v1')?.keys() ?? [])];
    expect(cachedUrls).toEqual(['https://sidera.local/assets/index-abc.js']);
    expect(cachedUrls.some((u) => u.includes('/api/'))).toBe(false);

    // notificationclick opens window when none exists, focuses + posts message when existing
    const close = vi.fn();
    await runWait('notificationclick', {
      notification: { close, data: { url: '/?project=%2Fsrv%2Fapp', projectKey: '/srv/app' } }
    });
    expect(close).toHaveBeenCalledTimes(1);
    expect(fakeClients.openWindow).toHaveBeenCalledWith('/?project=%2Fsrv%2Fapp');

    const existingClient = { url: 'https://sidera.local/chats', focus: vi.fn(async () => undefined), postMessage: vi.fn() };
    fakeClients.matchAll.mockResolvedValueOnce([existingClient]);
    await runWait('notificationclick', {
      notification: { close, data: { url: '/?project=%2Fsrv%2Fapp', projectKey: '/srv/app' } }
    });
    expect(existingClient.postMessage).toHaveBeenCalledWith({
      type: 'sidera:notification-click',
      projectKey: '/srv/app',
      url: '/?project=%2Fsrv%2Fapp'
    });
    expect(existingClient.focus).toHaveBeenCalledTimes(1);
  });

  it('meets WCAG AA >= 4.5:1 on all remote.css light/dark token pairs, preserves media order, and obeys static redlines', () => {
    const css = readFileSync(join(MODULE_ROOT, 'remote.css'), 'utf8');
    const ast = parse(css);
    const topNodes = ast.nodes.filter((n) => n.type !== 'comment');

    // Every base rule must come before the first @media rule; prefers-reduced-motion must be last
    let seenMedia = false;
    for (const node of topNodes) {
      if (node.type === 'atrule' && (node as AtRule).name === 'media') seenMedia = true;
      else expect(seenMedia).toBe(false);
    }
    const last = topNodes.at(-1) as AtRule;
    expect(last.type).toBe('atrule');
    expect(last.name).toBe('media');
    expect(last.params.replace(/\s+/g, '')).toBe('(prefers-reduced-motion:reduce)');

    const extractTokens = (matcher: (sel: string) => boolean) => {
      const tokens: Record<string, string> = {};
      ast.walkRules((rule: Rule) => {
        if (rule.parent?.type !== 'root' || !matcher(rule.selector)) return;
        rule.walkDecls((decl: Declaration) => {
          if (decl.prop.startsWith('--rm-')) tokens[decl.prop] = decl.value.trim();
        });
      });
      return tokens;
    };

    const light = extractTokens((s) => s.includes('.remoteGate') && !s.includes('.dark'));
    const dark = extractTokens((s) => s.includes('.dark .remoteGate'));
    for (const palette of [light, dark]) {
      for (const tone of ['ok', 'warn', 'bad', 'muted']) {
        const bg = palette[`--rm-${tone}-bg`];
        const ink = palette[`--rm-${tone}-ink`];
        expect(bg).toMatch(/^#[0-9a-f]{6}$/i);
        expect(ink).toMatch(/^#[0-9a-f]{6}$/i);
        expect(contrastRatio(ink, bg)).toBeGreaterThanOrEqual(4.5);
      }
    }
    expect(contrastRatio('#111215', '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#4e4e57', '#ffffff')).toBeGreaterThanOrEqual(4.5);

    // Static redlines across all new source/public files
    const personalPath = new RegExp(`/${'Users'}/${'aitejiu'}`, 'i');
    for (const rel of [
      'src/panels/remote-access/qr.ts',
      'src/panels/remote-access/RemoteAccess.tsx',
      'src/panels/remote-access/remote.css',
      'public/sw.js',
      'public/manifest.webmanifest',
      'index.html'
    ]) {
      const content = readFileSync(join(UI_ROOT, rel), 'utf8');
      expect(content).not.toMatch(/<select[\s>]/i);
      expect(content).not.toMatch(/(?<![.\w$])(?:window\.|globalThis\.|self\.)?(?:confirm|alert|prompt)\s*\(/);
      expect(content).not.toMatch(/transition\s*:\s*all\b/i);
      expect(content).not.toMatch(personalPath);
    }
  });
});

function collectProdSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectProdSourceFiles(full));
    } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('F4 plain-HTTP non-secure-context fallbacks (UUID, clipboard, desktop install guidance)', () => {
  it('generates RFC 4122 v4 UUIDs via getRandomValues (and Math.random fallback) when crypto.randomUUID is unavailable', () => {
    const v4Re = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const backendRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    const realCrypto = globalThis.crypto;

    // 1. Plain HTTP Chrome: crypto.randomUUID is undefined, crypto.getRandomValues is present
    vi.stubGlobal('crypto', {
      getRandomValues: realCrypto.getRandomValues.bind(realCrypto)
    });
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const next = id();
      expect(next).toMatch(v4Re);
      expect(next).toMatch(backendRe);
      seen.add(next);
    }
    expect(seen.size).toBe(50);

    // 2. Minimal environment without getRandomValues -> Math.random fallback
    vi.stubGlobal('crypto', {});
    const fallbackSeen = new Set<string>();
    for (let i = 0; i < 10; i++) {
      const next = id();
      expect(next).toMatch(v4Re);
      expect(next).toMatch(backendRe);
      fallbackSeen.add(next);
    }
    expect(fallbackSeen.size).toBe(10);
  });

  it('falls back to off-screen textarea + execCommand when navigator.clipboard is unavailable or rejects, and cleans up DOM', async () => {
    const clipboardDesc = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const execDesc = Object.getOwnPropertyDescriptor(document, 'execCommand');
    let observedTextarea: {
      value: string;
      readOnly: boolean;
      position: string;
      opacity: string;
    } | null = null;

    try {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
      const execSpy = vi.fn(() => {
        const ta = document.body.querySelector('textarea');
        if (ta) {
          observedTextarea = {
            value: ta.value,
            readOnly: ta.readOnly,
            position: ta.style.position,
            opacity: ta.style.opacity
          };
        }
        return true;
      });
      Object.defineProperty(document, 'execCommand', { configurable: true, value: execSpy });

      await expect(copyText('hello')).resolves.toBeUndefined();
      expect(execSpy).toHaveBeenCalledWith('copy');
      expect(observedTextarea).toEqual({
        value: 'hello',
        readOnly: true,
        position: 'fixed',
        opacity: '0'
      });
      expect(document.body.querySelectorAll('textarea')).toHaveLength(0);

      // ContextMenu.copyText and <Clip /> also work on plain HTTP without navigator.clipboard
      await expect(copyMenuText('menu-copy')).resolves.toBeUndefined();
      expect(notices.at(-1)).toBe('已复制');

      render(<Clip text="clip-copy" />);
      click(container.querySelector('button'));
      await flushMicrotasks();
      expect(notices.at(-1)).toBe('已复制');
      expect(document.body.querySelectorAll('textarea')).toHaveLength(0);

      // Missing clipboard + execCommand returning false -> explicit Chinese error + DOM cleaned up
      const failExec = vi.fn(() => false);
      Object.defineProperty(document, 'execCommand', { configurable: true, value: failExec });
      await expect(copyText('hello')).rejects.toThrow('当前浏览器环境不支持自动复制，请长按手动复制');
      expect(document.body.querySelectorAll('textarea')).toHaveLength(0);

      // Clipboard rejection also falls back to execCommand
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: vi.fn(async () => { throw new Error('denied'); }) }
      });
      Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn(() => true) });
      await expect(copyText('fallback-after-reject')).resolves.toBeUndefined();
      expect(document.body.querySelectorAll('textarea')).toHaveLength(0);
    } finally {
      if (clipboardDesc) Object.defineProperty(navigator, 'clipboard', clipboardDesc);
      else delete (navigator as any).clipboard;
      if (execDesc) Object.defineProperty(document, 'execCommand', execDesc);
      else delete (document as any).execCommand;
    }
  });

  it('renders plain-HTTP shortcut install guidance on paired mobile view when window.isSecureContext is false', () => {
    const secureDesc = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
    const pairedStatus: RemoteStatus = {
      authenticated: true,
      authMode: 'paired_device',
      remoteEnabled: true,
      machineId: 'mch_http',
      machineLabel: 'Studio Mac',
      currentDeviceId: 'dev_http'
    };

    try {
      Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false });
      const ctrl = makeController({ status: pairedStatus, canInstall: false, installed: false });
      render(
        <ctx.Provider value={makeBaseApp({ remote: pairedStatus, remoteAccess: ctrl })}>
          <RemoteAccessModal />
        </ctx.Provider>
      );

      const modalText = document.querySelector('.remoteModal')!.textContent!;
      expect(modalText).toContain('http://');
      expect(modalText).toContain('https://');
      expect(modalText).toContain('添加到主屏幕');
      expect(modalText).toContain('创建快捷方式');
      expect(modalText).toContain('Tailscale HTTPS');
      expect(modalText).toContain('chrome://flags/#unsafely-treat-insecure-origin-as-secure');

      Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
      render(
        <ctx.Provider value={makeBaseApp({ remote: pairedStatus, remoteAccess: ctrl })}>
          <RemoteAccessModal />
        </ctx.Provider>
      );
      const secureText = document.querySelector('.remoteModal')!.textContent!;
      expect(secureText).toContain('在浏览器菜单点击「添加到主屏幕 / 安装应用」即可全屏使用。');
      expect(secureText).not.toContain('unsafely-treat-insecure-origin-as-secure');
    } finally {
      if (secureDesc) Object.defineProperty(window, 'isSecureContext', secureDesc);
      else delete (window as any).isSecureContext;
    }
  });

  it('keeps zero bare crypto.randomUUID() or navigator.clipboard.writeText() calls across ui-redesign production code', () => {
    const srcRoot = join(UI_ROOT, 'src');
    const prodFiles = collectProdSourceFiles(srcRoot);
    expect(prodFiles.length).toBeGreaterThan(10);

    for (const filePath of prodFiles) {
      const rel = relative(srcRoot, filePath).replace(/\\/g, '/');
      const content = readFileSync(filePath, 'utf8');
      if (rel === 'shared/core.tsx') {
        expect(content.match(/randomUUID\s*\(/g) ?? []).toHaveLength(1);
        expect(content.match(/clipboard\??\.writeText\s*\(/g) ?? []).toHaveLength(1);
        continue;
      }
      expect(content, `${rel} must not call randomUUID directly`).not.toMatch(/randomUUID\s*\(/);
      expect(content, `${rel} must not call navigator.clipboard.writeText directly`).not.toMatch(
        /navigator\.clipboard(?:\?\.|\.)writeText\s*\(/
      );
    }
  });
});

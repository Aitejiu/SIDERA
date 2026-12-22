// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'postcss';
import { act, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../panels/chats/workspace-terminal/WorkspaceTerminal', () => ({
  useTerminal: () => ({ quotes: [], setQuotes: vi.fn(), rememberNative: vi.fn() }),
  TerminalProvider: ({ children }: any) => children,
  TerminalTrigger: () => null,
  TerminalDrawer: () => null
}));

vi.mock('../panels/chats/Chat', () => ({
  Todo: () => null
}));

vi.mock('../panels/chats/Stream', () => ({
  Rich: () => null
}));

import { ctx, setActiveMachineScope } from '../shared/core';
import { ContextHost } from '../shared/ContextMenu';
import { Composer } from '../panels/chats/Composer';
import { Drawer } from '../panels/chats/Drawer';
import { PeerMachineModal, PeerRailButton } from '../panels/peer-share/PeerMachineModal';
import { TransferDock } from '../panels/peer-share/TransferDock';
import { ComposerUploads, clearPendingUploadsStash, useComposerUploads } from '../panels/peer-share/ComposerUploads';
import {
  WorkspaceDirectoryUpload,
  WorkspacePreviewActions,
  WorkspaceShareModal,
  downloadWorkspaceEntry,
  hasOnlineShareTargets
} from '../panels/peer-share/WorkspaceFileShare';
import {
  applyServerJobUpdate,
  beginTransfer,
  cancelTransfer,
  clearTransfers,
  confirmRelayTransfer,
  decodeJoinCode,
  encodeJoinCode,
  ensureScopeBaselineBeforeSend,
  fetchServerJobs,
  getTransferSnapshot,
  getTransferTask,
  markSendDispatched,
  progressTransfer,
  requestRelayConfirm,
  setTransferCancel,
  updateTransfer
} from '../shared/upload-client';
import type { FederationController, FederationMachine, FederationStatus } from '../shared/federation-context';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let notices: string[];
let noticeListener: (event: Event) => void;
let visibilityValue: DocumentVisibilityState = 'visible';
const originalCreateObjectURL = (URL as any).createObjectURL;
const originalRevokeObjectURL = (URL as any).revokeObjectURL;
let originalCanvasToBlob: any;
let originalCanvasGetContext: any;

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers }
  });
}

function renderNode(node: ReactNode) {
  act(() => {
    flushSync(() => root.render(node));
  });
}

async function flush(rounds = 16) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function click(el: Element | null | undefined) {
  expect(el).not.toBeNull();
  act(() => {
    flushSync(() => (el as HTMLElement).click());
  });
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement | null | undefined, value: string) {
  expect(el).not.toBeNull();
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  act(() => {
    flushSync(() => {
      setter.call(el, value);
      el!.dispatchEvent(new Event('input', { bubbles: true }));
    });
  });
}

function buttonByText(scope: ParentNode, text: string): HTMLButtonElement {
  const button = [...scope.querySelectorAll<HTMLButtonElement>('button')].find((el) =>
    (el.textContent || '').includes(text)
  );
  expect(button, `button containing "${text}"`).toBeTruthy();
  return button!;
}

function buttonExact(scope: ParentNode, text: string): HTMLButtonElement {
  const button = [...scope.querySelectorAll<HTMLButtonElement>('button')].find(
    (el) => (el.textContent || '').trim() === text
  );
  expect(button, `button exact "${text}"`).toBeTruthy();
  return button!;
}

function selectFiles(input: any, files: File[]) {
  expect(input).not.toBeNull();
  Object.defineProperty(input, 'files', { configurable: true, value: files });
  act(() => {
    flushSync(() => {
      input!.dispatchEvent(new Event('change', { bubbles: true }));
    });
  });
}

/** Simulates Chromium's live FileList that becomes empty when input.value = ''. */
function selectFilesWithLiveList(input: any, files: File[]) {
  expect(input).not.toBeNull();
  let valueState = '';
  let liveFiles: File[] = files;
  Object.defineProperty(input, 'value', {
    configurable: true,
    get: () => valueState,
    set: (next: string) => {
      valueState = next;
      if (next === '') liveFiles = [];
    }
  });
  Object.defineProperty(input, 'files', {
    configurable: true,
    get: () => liveFiles
  });
  act(() => {
    flushSync(() => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
  });
}

function makeFile(name: string, type = '', bytes = 16) {
  return new File([new Uint8Array(bytes)], name, { type });
}

function stubImageDecode() {
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async () => ({ width: 40, height: 20, close: vi.fn() }))
  );
  (HTMLCanvasElement.prototype as any).getContext = vi.fn(() => ({ drawImage: vi.fn() }));
  (HTMLCanvasElement.prototype as any).toBlob = vi.fn(function (callback: any) {
    callback(new Blob([new Uint8Array(16)], { type: 'image/png' }));
  });
}

class FakeXHR {
  static instances: FakeXHR[] = [];
  static plans: Array<(xhr: FakeXHR) => void> = [];
  static responder: ((xhr: FakeXHR) => void) | undefined;
  static reset(responder?: (xhr: FakeXHR) => void) {
    FakeXHR.instances = [];
    FakeXHR.plans = [];
    FakeXHR.responder = responder ?? defaultXhrResponder;
  }
  method = '';
  url = '';
  headers: Record<string, string> = {};
  withCredentials = false;
  upload: { onprogress?: (event: { loaded: number; total: number }) => void } = {};
  status = 0;
  statusText = '';
  responseText = '';
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  aborted = false;
  sentBody: any = undefined;

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(key: string, value: string) {
    this.headers[key] = value;
  }

  send(body: any) {
    this.sentBody = body;
    FakeXHR.instances.push(this);
    const plan = FakeXHR.plans.shift();
    (plan || FakeXHR.responder)?.(this);
  }

  abort() {
    this.aborted = true;
    this.onabort?.();
  }

  progress(loaded: number, total: number) {
    this.upload.onprogress?.({ loaded, total });
  }

  respond(status: number, body: any) {
    this.status = status;
    this.statusText = status >= 400 ? 'Error' : 'OK';
    this.responseText = typeof body === 'string' ? body : JSON.stringify(body);
    this.onload?.();
  }
}

class MockEventSource extends EventTarget {
  static instances: MockEventSource[] = [];
  url: string;
  closed = false;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  constructor(url: string) {
    super();
    this.url = url;
    MockEventSource.instances.push(this);
  }
  close() {
    this.closed = true;
  }
  emit(room: string, payload: unknown) {
    const event = new MessageEvent(room, { data: JSON.stringify(payload) });
    if (room === 'message' && this.onmessage) this.onmessage(event);
    this.dispatchEvent(event);
  }
}

interface RecordedCall {
  url: string;
  method: string;
  body: any;
  init?: RequestInit;
}

function stubFetch(
  handler: (url: string, method: string, body: any, init?: RequestInit) => Response | Promise<Response> | undefined
) {
  const calls: RecordedCall[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      let body: any;
      if (typeof init?.body === 'string') {
        try {
          body = JSON.parse(init.body);
        } catch {
          body = init.body;
        }
      } else if (init?.body instanceof File) {
        body = init.body;
      }
      calls.push({ url, method, body, init });
      const response = await handler(url, method, body, init);
      if (response) return response;
      return jsonResponse({ ok: true, data: { models: [] } });
    })
  );
  return calls;
}

function uploadResponseFor(filename: string, overrides: Record<string, any> = {}) {
  const date = '2026-12-16';
  return {
    uploadId: 'up-' + filename,
    chatId: 'c1',
    filename,
    savedPath: '/repo/project/.sidera-uploads/' + date + '/' + filename,
    relativePath: '.sidera-uploads/' + date + '/' + filename,
    inWorkspace: true,
    sizeBytes: 16,
    sha256: 'abc',
    mimeType: 'application/octet-stream',
    kind: 'document',
    downloadPath:
      'chats/c1/workspace-download?path=' + encodeURIComponent('.sidera-uploads/' + date + '/' + filename),
    ...overrides
  };
}

function defaultXhrResponder(xhr: FakeXHR) {
  const filename = decodeURIComponent(xhr.headers['X-Filename'] || 'file.bin');
  xhr.respond(201, { data: uploadResponseFor(filename) });
}

function makeMachine(
  overrides: Partial<FederationMachine> & { readonly machineId: string; readonly label: string }
): FederationMachine {
  return {
    hostname: overrides.machineId,
    platform: 'darwin',
    isSelf: false,
    online: true,
    hasSnapshot: false,
    ...overrides
  } as FederationMachine;
}

function makeFed(overrides: Partial<FederationController> = {}): FederationController {
  const self =
    overrides.selfMachine ??
    makeMachine({
      machineId: 'mch_self',
      label: '主机甲',
      platform: 'darwin',
      isSelf: true,
      online: true,
      endpoints: [{ kind: 'overlay_ip', url: 'http://100.64.0.1:4519' }]
    });
  const remoteOnline = makeMachine({
    machineId: 'mch_remote',
    label: '书房电脑',
    platform: 'darwin',
    online: true,
    endpoints: [
      { kind: 'overlay_ip', url: 'http://100.64.0.2:4519' },
      { kind: 'lan', url: 'http://192.168.1.2:4519' }
    ]
  });
  const remoteOffline = makeMachine({
    machineId: 'mch_offline',
    label: '机房主机',
    platform: 'linux',
    online: false,
    hasSnapshot: true,
    endpoints: []
  });
  const machines = overrides.machines ?? [self, remoteOnline, remoteOffline];
  const status: FederationStatus =
    overrides.status ?? {
      self,
      uplink: {
        configured: false,
        enabled: false,
        connected: false,
        hubUrl: null,
        hubMachineId: null,
        hubMachineLabel: null,
        lastConnectedAt: null,
        lastError: null
      },
      machines,
      traffic: {
        monthKey: '2026-12',
        relayApiBytes: 0,
        relayTransferBytes: 0,
        relayTotalBytes: 12288,
        p2pTransferBytes: 0,
        softSingleLimitBytes: 20 * 1024 * 1024,
        hardMonthlyLimitBytes: 20 * 1024 * 1024 * 1024
      }
    };
  return {
    supported: true,
    ready: true,
    status,
    machines,
    selfMachine: self,
    activeMachineId: null,
    activeMachine: self,
    activeScopeKey: 'self',
    isRemoteMachine: false,
    isOfflineSnapshot: false,
    snapshotAt: null,
    outbox: [],
    transfers: [],
    openModal: vi.fn(),
    reloadStatus: vi.fn(async () => status),
    selectMachine: vi.fn(),
    loadOutbox: vi.fn(async () => []),
    queueOutbox: vi.fn(async () => null),
    createEnrollment: vi.fn(),
    connectUplink: vi.fn(async () => status),
    disconnectUplink: vi.fn(async () => undefined),
    removeMachine: vi.fn(async () => undefined),
    loadTransfers: vi.fn(async () => []),
    sendWorkspaceFile: vi.fn(),
    uploadFileToMachine: vi.fn(),
    syncCatalog: vi.fn(),
    updateTrafficLimits: vi.fn(async () => undefined),
    ...overrides
  } as FederationController;
}

function makeTestApp(overrides: Record<string, any> = {}) {
  const role = { roleId: 'r1', name: '助手', runtimeConfigId: 'rc1', resources: [] };
  const cfg = { runtimeConfigId: 'rc1', runtimeId: 'rt1', model: { providerId: 'p', modelId: 'm1' } };
  const rt = { runtimeId: 'rt1', capabilities: { permissionModes: { constraints: {} } } };
  return {
    chats: [],
    work: {},
    roles: [role],
    rt: [rt],
    res: [],
    configs: [cfg],
    seed: {},
    unread: [],
    running: '',
    refresh: vi.fn(async () => undefined),
    refreshChats: vi.fn(async () => undefined),
    go: vi.fn(),
    fresh: vi.fn(),
    pop: vi.fn(),
    close: vi.fn(),
    setUnread: vi.fn(),
    mob: vi.fn(),
    command: vi.fn(),
    theme: 0,
    setTheme: vi.fn(),
    width: 0,
    setWidth: 0,
    dark: false,
    pulse: 0,
    invalidate: vi.fn(),
    sidebar: true,
    side: vi.fn(),
    view: 0,
    setView: vi.fn(),
    tabs: [],
    setTabs: vi.fn(),
    remote: null,
    remoteAccess: null,
    federation: undefined,
    current: undefined,
    ...overrides
  };
}

function makeComposerApp(
  currentOverrides: Record<string, any> = {},
  appOverrides: Record<string, any> = {}
) {
  return makeTestApp({
    ...appOverrides,
    current: {
      chatId: 'c1',
      title: '会话',
      roleId: 'r1',
      revision: 1,
      status: 'active',
      queuePaused: false,
      settings: {},
      directory: '/repo/project',
      ...currentOverrides
    }
  });
}

function renderComposer(
  app: any,
  options: {
    readonly draft?: string;
    readonly dir?: string;
    readonly withDock?: boolean;
    readonly key?: string;
  } = {}
) {
  const write = vi.fn();
  const reload = vi.fn();
  const jump = vi.fn();
  renderNode(
    <ctx.Provider value={{
      ...app,
      useComposerUploadsHook: useComposerUploads,
      renderComposerUploads: (props: any) => <ComposerUploads {...props} />
    }}>
      <Composer
        key={options.key}
        data={{ inputs: [], records: [] }}
        draft={options.draft ?? ''}
        write={write}
        editDir={vi.fn()}
        attach={[]}
        setAttach={vi.fn()}
        dir={options.dir ?? '/repo/project'}
        reload={reload}
        bottom={false}
        jump={jump}
      />
      {options.withDock ? <TransferDock /> : null}
    </ctx.Provider>
  );
  return { write, reload, jump };
}

function makeDrawerApp(overrides: Record<string, any> = {}) {
  const fed = overrides.federation ?? makeFed();
  return makeTestApp({
    current: {
      chatId: 'c1',
      title: '会话',
      roleId: 'r1',
      revision: 1,
      status: 'active',
      queuePaused: false,
      settings: {},
      directory: '/repo/project'
    },
    apps: [],
    work: { c1: {} },
    federation: fed,
    pop: vi.fn(),
    ...overrides
  });
}

function renderDrawerNode(
  app: any,
  drawer: any,
  extra: Partial<{ dir: string; preview: any; last: any; setAttach: any; open: any }> = {}
) {
  renderNode(
    <ctx.Provider value={{
      ...app,
      workspaceShareTools: {
        WorkspaceDirectoryUpload,
        WorkspacePreviewActions,
        WorkspaceShareModal,
        downloadWorkspaceEntry,
        hasOnlineShareTargets
      }
    }}>
      <Drawer
        drawer={drawer}
        open={extra.open ?? vi.fn()}
        dir={extra.dir ?? '/repo/project'}
        preview={extra.preview ?? vi.fn()}
        last={extra.last ?? null}
        setAttach={extra.setAttach ?? vi.fn()}
      />
      <ContextHost />
    </ctx.Provider>
  );
}

function dragEvent(type: string, files: File[], extra: Record<string, any> = {}) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', {
    value: { types: ['Files'], files, dropEffect: '', ...extra }
  });
  return event;
}

function relativeLuminance(hex: string): number {
  const clean = hex.replace('#', '');
  const parts = [0, 2, 4].map((idx) => {
    const channel = parseInt(clean.slice(idx, idx + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * parts[0] + 0.7152 * parts[1] + 0.0722 * parts[2];
}

function contrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const [bright, dark] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (bright + 0.05) / (dark + 0.05);
}

/** Equivalent validation to @sidera/chat normalizeProjectRefs (DTO shape). */
function assertRealProjectRefs(refs: any): void {
  expect(Array.isArray(refs)).toBe(true);
  expect(refs.length).toBeLessThanOrEqual(20);
  for (const ref of refs) {
    expect(ref && typeof ref === 'object' && !Array.isArray(ref)).toBe(true);
    const keys = Object.keys(ref);
    expect(keys.every((key) => ['relativePath', 'lineStart', 'lineEnd'].includes(key))).toBe(true);
    expect(typeof ref.relativePath).toBe('string');
    expect(ref.relativePath.length).toBeGreaterThan(0);
    expect(ref.relativePath.includes('\\')).toBe(false);
    expect(ref.relativePath.startsWith('/')).toBe(false);
    const hasStart = ref.lineStart !== undefined;
    const hasEnd = ref.lineEnd !== undefined;
    expect(hasStart).toBe(hasEnd);
    if (hasStart) {
      expect(Number.isInteger(ref.lineStart) && ref.lineStart >= 1).toBe(true);
      expect(Number.isInteger(ref.lineEnd) && ref.lineEnd >= ref.lineStart).toBe(true);
    }
  }
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  setActiveMachineScope(null);
  if (typeof Element !== 'undefined' && typeof (Element.prototype as any).scrollIntoView !== 'function') {
    (Element.prototype as any).scrollIntoView = vi.fn();
  }
  clearTransfers();
  clearPendingUploadsStash();
  FakeXHR.reset();
  MockEventSource.instances = [];
  visibilityValue = 'visible';
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visibilityValue
  });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn(async () => undefined) }
  });
  vi.stubGlobal('XMLHttpRequest', FakeXHR);
  vi.stubGlobal('EventSource', MockEventSource);
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async () => {
      throw new Error('decode_unavailable');
    })
  );
  (URL as any).createObjectURL = vi.fn((file: any) => 'blob:preview-' + (file?.name || 'file'));
  (URL as any).revokeObjectURL = vi.fn();
  originalCanvasToBlob = HTMLCanvasElement.prototype.toBlob;
  originalCanvasGetContext = HTMLCanvasElement.prototype.getContext;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  notices = [];
  noticeListener = (event: Event) => {
    notices.push((event as CustomEvent<string>).detail);
  };
  window.addEventListener('notice', noticeListener);
});

afterEach(() => {
  window.removeEventListener('notice', noticeListener);
  act(() => {
    flushSync(() => root.render(null));
  });
  container.remove();
  setActiveMachineScope(null);
  clearTransfers();
  clearPendingUploadsStash();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.querySelectorAll('.modal,.shade,.popup,.desktopMenu').forEach((el) => el.remove());
  if (originalCreateObjectURL === undefined) delete (URL as any).createObjectURL;
  else (URL as any).createObjectURL = originalCreateObjectURL;
  if (originalRevokeObjectURL === undefined) delete (URL as any).revokeObjectURL;
  else (URL as any).revokeObjectURL = originalRevokeObjectURL;
  if (originalCanvasToBlob) HTMLCanvasElement.prototype.toBlob = originalCanvasToBlob;
  if (originalCanvasGetContext) HTMLCanvasElement.prototype.getContext = originalCanvasGetContext;
});

describe('Composer mobile/full-format uploads', () => {
  it('multi-selects .jpg/.heic/.pdf/.zip on phone, previews, enables empty-draft send, streams with % MB/s and aborts on cancel', async () => {
    const calls = stubFetch(() => undefined);
    let nowMs = 100_000;
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    renderComposer(makeComposerApp(), { draft: '', dir: '/repo/project', withDock: true });

    const sendButton = container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
    expect(sendButton.disabled).toBe(true);

    // '+' menu exposes the two choices
    click(container.querySelector('button[aria-label="添加附件或引用"]'));
    const plusItems = [...document.querySelectorAll('.popup .peerPlusItem')];
    expect(plusItems.map((el) => el.textContent).join('|')).toContain('拍照 / 选图片');
    expect(plusItems.map((el) => el.textContent).join('|')).toContain('上传文档或文件');
    click(container.querySelector('button[aria-label="添加附件或引用"]'));

    const imageInput = container.querySelector<HTMLInputElement>('input[aria-label="拍照或选择图片"]')!;
    const docInput = container.querySelector<HTMLInputElement>('input[aria-label="选择文档或大文件"]')!;
    expect(imageInput.accept).toBe('image/*,.heic,.heif');
    expect(imageInput.multiple).toBe(true);
    expect(docInput.hasAttribute('accept')).toBe(false);
    expect(docInput.multiple).toBe(true);

    // Desktop drag-and-drop into .compose
    const compose = container.querySelector('.compose')!;
    const dropFile = makeFile('dragged.png', 'image/png', 20);
    act(() => {
      flushSync(() => compose.dispatchEvent(dragEvent('dragover', [dropFile])));
    });
    expect(compose.querySelector('.peerDropOverlay')?.textContent).toContain('松手即可上传图片或文件');
    act(() => {
      flushSync(() => compose.dispatchEvent(dragEvent('drop', [dropFile])));
    });
    expect(container.querySelectorAll('.peerUploadCard')).toHaveLength(1);
    click(container.querySelector('button[aria-label="移除 dragged.png"]'));
    expect(container.querySelectorAll('.peerUploadCard')).toHaveLength(0);
    expect((URL as any).revokeObjectURL).toHaveBeenCalledWith('blob:preview-dragged.png');

    selectFiles(imageInput, [
      makeFile('photo.jpg', 'image/jpeg', 30),
      makeFile('scan.heic', 'image/heic', 40)
    ]);
    selectFiles(docInput, [
      makeFile('report.pdf', 'application/pdf', 50),
      makeFile('archive.zip', 'application/zip', 60)
    ]);
    const cards = [...container.querySelectorAll('.peerUploadCard')];
    expect(cards).toHaveLength(4);
    expect(cards[0].querySelector('.peerUploadThumb')).not.toBeNull();
    expect(cards[1].querySelector('.peerUploadThumb')).not.toBeNull();
    expect(cards[2].querySelector('.peerUploadThumb')).toBeNull();
    expect(container.textContent).toContain('photo.jpg');
    expect(container.textContent).toContain('scan.heic');
    expect(container.textContent).toContain('report.pdf');
    expect(container.textContent).toContain('archive.zip');
    expect((URL as any).createObjectURL).toHaveBeenCalledTimes(3);
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.disabled).toBe(false);

    const held: FakeXHR[] = [];
    FakeXHR.responder = (xhr) => {
      held.push(xhr);
    };
    click(container.querySelector('button[aria-label="发送"]'));
    await flush(10);
    expect(held).toHaveLength(1);
    const first = held[0];
    expect(first.method).toBe('POST');
    expect(first.url).toContain('/api/chats/c1/workspace-uploads');
    expect(first.withCredentials).toBe(true);
    expect(first.headers['Content-Type']).toBe('application/x-sidera-stream');
    expect(first.headers['X-Filename']).toBe(encodeURIComponent('photo.jpg'));

    nowMs += 1000;
    act(() => {
      first.progress(2 * 1024 * 1024, 4 * 1024 * 1024);
    });
    await flush(2);
    const cardText = container.querySelector('.peerUploadCard')?.textContent || '';
    expect(cardText).toContain('50%');
    expect(cardText).toContain('MB/s');
    const dock = container.querySelector('.transferDock')!;
    expect(dock.textContent).toContain('photo.jpg');
    expect(dock.textContent).toContain('50%');
    expect(dock.textContent).toContain('2.00 MB/s');

    // Cancel from the card -> xhr.abort() and no /inputs POST
    click(container.querySelector('button[aria-label="取消上传 photo.jpg"]'));
    await flush(10);
    expect(first.aborted).toBe(true);
    expect(container.querySelector('.peerUploadCard')?.textContent).toContain('已取消');
    expect(calls.some((call) => call.url === '/api/chats/c1/inputs')).toBe(false);
    expect(dateSpy).toHaveBeenCalled();
  });

  it('streams workspace uploads and aligns projectRefs with the real @sidera/chat DTO (small text only; @refs for all)', async () => {
    FakeXHR.responder = (xhr) => {
      const filename = decodeURIComponent(xhr.headers['X-Filename'] || 'file');
      if (filename === 'photo.png') {
        xhr.respond(201, { data: uploadResponseFor(filename, { kind: 'image', mimeType: 'image/png', sizeBytes: 30 }) });
      } else if (filename === 'report.pdf') {
        xhr.respond(201, { data: uploadResponseFor(filename, { kind: 'document', mimeType: 'application/pdf', sizeBytes: 50 }) });
      } else {
        xhr.respond(201, { data: uploadResponseFor(filename, { kind: 'text', mimeType: 'text/plain', sizeBytes: 40 }) });
      }
    };
    const calls = stubFetch((url, method) => {
      if (url === '/api/chats/c1/inputs' && method === 'POST') {
        return jsonResponse({ ok: true, data: { inputId: 'in-1', status: 'queued' } }, 202);
      }
      return undefined;
    });
    const { write, reload, jump } = renderComposer(makeComposerApp(), {
      draft: '请查看 @src/a.ts 和 @src/b.ts:3-5',
      dir: '/repo/project'
    });
    selectFiles(container.querySelector('input[aria-label="拍照或选择图片"]'), [
      makeFile('photo.png', 'image/png', 30)
    ]);
    selectFiles(container.querySelector('input[aria-label="选择文档或大文件"]'), [
      makeFile('report.pdf', 'application/pdf', 50),
      makeFile('notes.txt', 'text/plain', 40)
    ]);
    click(container.querySelector('button[aria-label="发送"]'));
    await flush(60);
    expect(FakeXHR.instances).toHaveLength(3);
    expect(FakeXHR.instances[0].headers['X-Filename']).toBe('photo.png');
    expect(FakeXHR.instances[1].headers['X-Filename']).toBe('report.pdf');
    expect(FakeXHR.instances[2].headers['X-Filename']).toBe('notes.txt');
    const inputs = calls.filter((call) => call.url === '/api/chats/c1/inputs' && call.method === 'POST');
    expect(inputs).toHaveLength(1);
    const body = inputs[0].body;
    expect(body.text).toContain('请查看 @src/a.ts 和 @src/b.ts:3-5');
    expect(body.text).toContain('@.sidera-uploads/2026-12-16/photo.png');
    expect(body.text).toContain('@.sidera-uploads/2026-12-16/report.pdf');
    expect(body.text).toContain('@.sidera-uploads/2026-12-16/notes.txt');
    assertRealProjectRefs(body.projectRefs);
    expect(body.projectRefs).toEqual(
      expect.arrayContaining([
        { relativePath: 'src/a.ts' },
        { relativePath: 'src/b.ts', lineStart: 3, lineEnd: 5 },
        { relativePath: '.sidera-uploads/2026-12-16/notes.txt' }
      ])
    );
    expect(body.projectRefs).toHaveLength(3);
    expect(body.projectRefs.some((ref: any) => /\.(png|pdf)$/i.test(ref.relativePath))).toBe(false);
    expect(body.attachmentIds).toBeUndefined();
    expect(container.querySelectorAll('.peerUploadCard')).toHaveLength(0);
    expect(write).toHaveBeenCalledWith('');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(jump).toHaveBeenCalledTimes(1);
  });

  it('appends savedPath notes for chats without a workspace and lets empty draft send with attachments', async () => {
    FakeXHR.responder = (xhr) => {
      xhr.respond(201, {
        data: uploadResponseFor('note.pdf', {
          filename: 'note.pdf',
          savedPath: '/data/chat-uploads/c1/2026-12-16/note.pdf',
          relativePath: null,
          inWorkspace: false,
          sizeBytes: 1234,
          mimeType: 'application/pdf'
        })
      });
    };
    const calls = stubFetch((url, method) => {
      if (url === '/api/chats/c1/inputs' && method === 'POST') {
        return jsonResponse({ ok: true, data: { inputId: 'in-note', status: 'queued' } }, 202);
      }
      return undefined;
    });
    const { write } = renderComposer(makeComposerApp({ directory: undefined }), { draft: '', dir: '' });
    selectFiles(container.querySelector('input[aria-label="选择文档或大文件"]'), [
      makeFile('note.pdf', 'application/pdf', 5)
    ]);
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.disabled).toBe(false);
    click(container.querySelector('button[aria-label="发送"]'));
    await flush(40);
    expect(FakeXHR.instances).toHaveLength(1);
    const inputs = calls.filter((call) => call.url === '/api/chats/c1/inputs' && call.method === 'POST');
    expect(inputs).toHaveLength(1);
    expect(inputs[0].body.text).toContain(
      '[已上传文件: note.pdf (1.2 KB, application/pdf) 路径: /data/chat-uploads/c1/2026-12-16/note.pdf]'
    );
    expect(inputs[0].body.projectRefs).toBeUndefined();
    expect(write).toHaveBeenCalledWith('');
    expect(container.querySelectorAll('.peerUploadCard')).toHaveLength(0);
  });

  it('falls back to legacy /attachments when workspace-uploads returns 404', async () => {
    FakeXHR.responder = (xhr) => {
      xhr.respond(404, { error: 'not_found', message: 'Route not found' });
    };
    const calls = stubFetch((url, method) => {
      if (url === '/api/chats/c1/attachments' && method === 'POST') {
        return jsonResponse(
          {
            ok: true,
            data: { attachmentId: 'att-legacy', filename: 'photo.png', contentType: 'image/png', sizeBytes: 16 }
          },
          201
        );
      }
      if (url === '/api/chats/c1/inputs' && method === 'POST') {
        return jsonResponse({ ok: true, data: { inputId: 'in-legacy', status: 'queued' } }, 202);
      }
      return undefined;
    });
    const { write } = renderComposer(makeComposerApp(), { draft: '看图' });
    selectFiles(container.querySelector('input[aria-label="拍照或选择图片"]'), [
      makeFile('photo.png', 'image/png', 16)
    ]);
    click(container.querySelector('button[aria-label="发送"]'));
    await flush(40);
    expect(FakeXHR.instances).toHaveLength(1);
    expect(calls.some((call) => call.url === '/api/chats/c1/attachments' && call.method === 'POST')).toBe(true);
    const inputs = calls.filter((call) => call.url === '/api/chats/c1/inputs' && call.method === 'POST');
    expect(inputs).toHaveLength(1);
    expect(inputs[0].body.attachmentIds).toEqual(['att-legacy']);
    expect(write).toHaveBeenCalledWith('');
    expect(container.querySelectorAll('.peerUploadCard')).toHaveLength(0);
  });

  it('auto-retries POST /inputs without attachmentIds when the current model is non-visual', async () => {
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 40, height: 20, close: vi.fn() }))
    );
    (HTMLCanvasElement.prototype as any).getContext = vi.fn(() => ({ drawImage: vi.fn() }));
    (HTMLCanvasElement.prototype as any).toBlob = vi.fn(function (callback: any) {
      callback(new Blob([new Uint8Array(16)], { type: 'image/png' }));
    });
    FakeXHR.responder = (xhr) => {
      const filename = decodeURIComponent(xhr.headers['X-Filename'] || 'photo.png');
      xhr.respond(201, {
        data: uploadResponseFor(filename, { filename: 'photo.png', mimeType: 'image/png', kind: 'image' })
      });
    };
    let inputAttempts = 0;
    const calls = stubFetch((url, method) => {
      if (url === '/api/chats/c1/attachments' && method === 'POST') {
        return jsonResponse(
          {
            ok: true,
            data: { attachmentId: 'att-vision', filename: 'photo.png', contentType: 'image/png', sizeBytes: 16 }
          },
          201
        );
      }
      if (url === '/api/chats/c1/inputs' && method === 'POST') {
        inputAttempts += 1;
        if (inputAttempts === 1) {
          return jsonResponse(
            { error: 'attachment_image_unsupported', message: '当前智能体使用非视觉模型，不支持图片附件' },
            400
          );
        }
        return jsonResponse({ ok: true, data: { inputId: 'in-retry', status: 'queued' } }, 202);
      }
      return undefined;
    });
    const { write } = renderComposer(makeComposerApp(), { draft: '看图' });
    selectFiles(container.querySelector('input[aria-label="拍照或选择图片"]'), [
      makeFile('photo.png', 'image/png', 16)
    ]);
    click(container.querySelector('button[aria-label="发送"]'));
    await flush(50);
    expect(FakeXHR.instances).toHaveLength(1);
    const inputs = calls.filter((call) => call.url === '/api/chats/c1/inputs' && call.method === 'POST');
    expect(inputs).toHaveLength(2);
    expect(inputs[0].body.attachmentIds).toEqual(['att-vision']);
    expect(inputs[0].body.inputId).toBe(inputs[1].body.inputId);
    expect('attachmentIds' in inputs[1].body).toBe(false);
    expect(inputs[1].body.text).toContain('@.sidera-uploads/2026-12-16/photo.png');
    expect(calls.some((call) => call.url === '/api/chats/c1/attachments' && call.method === 'POST')).toBe(true);
    expect(write).toHaveBeenCalledWith('');
    expect(container.querySelectorAll('.peerUploadCard')).toHaveLength(0);
  });
});

describe('Drawer workspace share, download & directory upload', () => {
  it('offers download/share in file & folder context menus and preview bar, and sends workspace_relative + inbox payloads', async () => {
    const calls = stubFetch((url, method) => {
      if (url.startsWith('/api/chats/c1/workspace/tree?')) {
        return jsonResponse({
          ok: true,
          data: {
            entries: [
              { path: 'assets', name: 'assets', kind: 'directory', expandable: true },
              { path: 'report.pdf', name: 'report.pdf', kind: 'file', sizeBytes: 123 }
            ]
          }
        });
      }
      if (url.startsWith('/api/chats/c1/workspace/file-preview?')) {
        return jsonResponse({ ok: true, data: { content: 'print(1)' } });
      }
      if (url === '/api/peer-transfer/send' && method === 'POST') {
        const count = calls.filter((call) => call.url === '/api/peer-transfer/send').length;
        return jsonResponse(
          {
            ok: true,
            data: {
              job: {
                jobId: 'job-send-' + count,
                status: 'active',
                filename: 'report.pdf',
                sizeBytes: 123,
                transferredBytes: 0,
                routeUsed: 'overlay_p2p'
              }
            }
          },
          201
        );
      }
      return undefined;
    });
    const anchors: Array<{ href: string; download: string }> = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      anchors.push({ href: this.getAttribute('href') || '', download: this.download || '' });
    });
    const app = makeDrawerApp();
    renderDrawerNode(app, { tab: 0 });
    await flush(12);

    const treeButtons = [...container.querySelectorAll<HTMLButtonElement>('.tree button')];
    const fileButton = treeButtons.find((el) => el.textContent?.includes('report.pdf'))!;
    const folderButton = treeButtons.find((el) => el.textContent?.includes('assets'))!;
    expect(fileButton).toBeTruthy();
    expect(folderButton).toBeTruthy();

    const openMenu = async (el: Element) => {
      act(() => {
        flushSync(() => {
          el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 24, clientY: 24 }));
        });
      });
      await flush(3);
    };

    await openMenu(fileButton);
    const menu = document.querySelector('.desktopMenu')!;
    expect(menu.textContent).toContain('下载到当前设备');
    expect(menu.textContent).toContain('发送到其他机器…');
    click(buttonByText(menu, '下载到当前设备'));
    await flush(2);
    expect(anchors.at(-1)).toEqual({
      href: '/api/chats/c1/workspace-download?path=report.pdf',
      download: 'report.pdf'
    });

    await openMenu(folderButton);
    click(buttonByText(document.querySelector('.desktopMenu')!, '下载到当前设备'));
    await flush(2);
    expect(anchors.at(-1)).toEqual({
      href: '/api/chats/c1/workspace-download?path=assets&archive=tar.gz',
      download: 'assets.tar.gz'
    });

    // Preview top bar actions
    renderDrawerNode(app, { tab: 0, file: 'report.pdf' });
    await flush(10);
    const previewDownload = document.querySelector<HTMLButtonElement>('button[aria-label="下载到当前设备"]');
    expect(previewDownload).not.toBeNull();
    click(previewDownload);
    await flush(2);
    expect(anchors.at(-1)?.href).toBe('/api/chats/c1/workspace-download?path=report.pdf');
    const previewShare = document.querySelector<HTMLButtonElement>('button[aria-label="发送到其他机器"]');
    expect(previewShare).not.toBeNull();
    click(previewShare);
    await flush(4);

    expect(document.querySelector('.modal')?.textContent).toContain('发送到其他机器');
    expect(document.querySelector('.peerShareModal')?.textContent).toContain('report.pdf');
    expect(document.querySelector('button[aria-label="目标机器"]')?.textContent).toContain('书房电脑');
    const placementBtn = buttonByText(document.querySelector('.peerShareModal')!, '同步到对方同名项目路径');
    expect(placementBtn.getAttribute('aria-checked')).toBe('true');
    const dirInput = document.querySelector<HTMLInputElement>('input[aria-label="对方机器上的工作区路径"]')!;
    expect(dirInput.value).toBe('/repo/project');
    click(buttonExact(document.querySelector('.peerShareModal')!, '发送'));
    await flush(20);

    const sendCalls = calls.filter((call) => call.url === '/api/peer-transfer/send' && call.method === 'POST');
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0].body).toEqual({
      sourceChatId: 'c1',
      sourcePath: 'report.pdf',
      targetMachineId: 'mch_remote',
      placement: 'workspace_relative',
      targetDirectory: '/repo/project',
      targetRelativePath: 'report.pdf',
      confirmRelay: false
    });
    expect(document.querySelector('.modal')).toBeNull();
    const sendSnapshot = getTransferSnapshot().find((task) => task.serverJobId === 'job-send-1');
    expect(sendSnapshot).toBeTruthy();
    expect(sendSnapshot!.kind).toBe('send');
    expect(sendSnapshot!.channel).toBe('tailscale');

    // Reopen and choose inbox placement
    click(document.querySelector<HTMLButtonElement>('button[aria-label="发送到其他机器"]'));
    await flush(4);
    click(buttonByText(document.querySelector('.peerShareModal')!, '放入对方收件箱'));
    expect(buttonByText(document.querySelector('.peerShareModal')!, '放入对方收件箱').getAttribute('aria-checked')).toBe('true');
    click(buttonExact(document.querySelector('.peerShareModal')!, '发送'));
    await flush(20);
    const allSendCalls = calls.filter((call) => call.url === '/api/peer-transfer/send' && call.method === 'POST');
    expect(allSendCalls).toHaveLength(2);
    expect(allSendCalls[1].body).toEqual({
      sourceChatId: 'c1',
      sourcePath: 'report.pdf',
      targetMachineId: 'mch_remote',
      placement: 'inbox',
      confirmRelay: false
    });
    expect('targetDirectory' in allSendCalls[1].body).toBe(false);
  });

  it('uploads files directly into the expanded workspace subdirectory and refreshes the file tree, with Chinese error on unsupported backend', async () => {
    let treeCalls = 0;
    stubFetch((url) => {
      if (url.startsWith('/api/chats/c1/workspace/tree?')) {
        treeCalls += 1;
        const path = new URL(url, 'http://localhost').searchParams.get('path') || '';
        if (path === 'src') {
          return jsonResponse({
            ok: true,
            data: { entries: [{ path: 'src/logo.png', name: 'logo.png', kind: 'file', sizeBytes: 10 }] }
          });
        }
        return jsonResponse({
          ok: true,
          data: { entries: [{ path: 'src', name: 'src', kind: 'directory', expandable: true }] }
        });
      }
      return undefined;
    });
    renderDrawerNode(makeDrawerApp(), { tab: 0 });
    await flush(12);
    const uploadButton = container.querySelector<HTMLButtonElement>('button[aria-label="上传文件"]');
    expect(uploadButton).not.toBeNull();
    expect(uploadButton!.textContent).toContain('上传文件');
    const folderButton = [...container.querySelectorAll<HTMLButtonElement>('.tree button')].find((el) =>
      el.textContent?.includes('src')
    )!;
    click(folderButton);
    await flush(20);
    expect(treeCalls).toBeGreaterThanOrEqual(3);
    const treeCallsBeforeUpload = treeCalls;
    const uploadInput = container.querySelector<HTMLInputElement>('input[aria-label="选择要上传到工作区的文件"]')!;
    selectFiles(uploadInput, [makeFile('logo.png', 'image/png', 12)]);
    await flush(30);
    expect(FakeXHR.instances).toHaveLength(1);
    expect(FakeXHR.instances[0].url).toBe('/api/chats/c1/workspace-uploads?targetSubdir=src');
    expect(FakeXHR.instances[0].headers['X-Filename']).toBe('logo.png');
    expect(treeCalls).toBeGreaterThan(treeCallsBeforeUpload);
    expect(notices).toContain('文件已上传到工作区');

    FakeXHR.responder = (xhr) => {
      xhr.respond(404, { error: 'not_found', message: 'Route not found' });
    };
    const uploadInput2 = container.querySelector<HTMLInputElement>('input[aria-label="选择要上传到工作区的文件"]')!;
    selectFiles(uploadInput2, [makeFile('fail.pdf', 'application/pdf', 4)]);
    await flush(30);
    expect(container.querySelector('.peerDirUpload [role="alert"]')?.textContent).toContain(
      '当前服务端暂不支持工作区直传'
    );
  });
});

describe('Peer machine management modal & rail entry', () => {
  it('PeerRailButton opens the machine management modal while still providing quick switch items', async () => {
    const fed = makeFed();
    renderNode(
      <ctx.Provider value={makeTestApp({ federation: fed })}>
        <PeerRailButton />
      </ctx.Provider>
    );
    const rail = container.querySelector<HTMLButtonElement>('button.fedRailBtn');
    expect(rail).not.toBeNull();
    click(rail);
    await flush(2);
    expect(fed.openModal).toHaveBeenCalledWith(0);
    expect(document.querySelectorAll('.fedPopItem')).toHaveLength(3);
  });

  it('renders zero-jargon machine cards, inline rename fallback, inline remove confirmation and traffic guard', async () => {
    const fed = makeFed();
    const calls = stubFetch((url, method) => {
      if (url === '/api/federation/machines/mch_remote' && method === 'PATCH') {
        return jsonResponse({ error: 'not_found', message: 'Route not found' }, 404);
      }
      if (url === '/api/federation/traffic-limits' && method === 'PATCH') {
        return jsonResponse({ ok: true, data: {} });
      }
      return undefined;
    });
    renderNode(
      <ctx.Provider value={makeTestApp({ federation: fed })}>
        <PeerMachineModal />
      </ctx.Provider>
    );
    await flush(4);
    const modal = document.querySelector('.peerModal')!;
    expect(modal).not.toBeNull();
    expect(document.querySelector('.modal h2')?.textContent).toBe('机器管理');
    const bodyText = document.body.textContent || '';
    for (const forbidden of [
      '中枢节点',
      '工作节点',
      '反向隧道',
      'Uplink',
      'Hub',
      'Spoke',
      '同步智能体与技能'
    ]) {
      expect(bodyText.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
    expect(document.querySelector('select')).toBeNull();
    expect(modal.querySelectorAll('.peerMachineCard')).toHaveLength(3);
    expect(modal.querySelector('button[aria-label="添加机器"]')).not.toBeNull();

    const remoteCard = modal.querySelector('[data-machine-id="mch_remote"]')!;
    expect(remoteCard.textContent).toContain('书房电脑');
    expect(remoteCard.textContent).toContain('在线');
    expect(remoteCard.textContent).toContain('Tailscale');
    expect(remoteCard.textContent).toContain('局域网');
    expect(remoteCard.textContent).toContain('发送文件');
    expect(remoteCard.querySelector('input[type=file][aria-label="空投文件到 书房电脑"]')).not.toBeNull();
    const selfCard = modal.querySelector('[data-machine-id="mch_self"]')!;
    expect(selfCard.textContent).toContain('本机');
    expect(selfCard.textContent).toContain('macOS');

    // Rename with 404 fallback stored locally
    click(modal.querySelector('button[aria-label="重命名 书房电脑"]'));
    const renameInput = modal.querySelector<HTMLInputElement>('input[aria-label="机器名称 书房电脑"]');
    expect(renameInput).not.toBeNull();
    setInputValue(renameInput, '书房主力机');
    click(buttonExact(modal, '保存'));
    await flush(12);
    const patchCall = calls.find(
      (call) => call.url === '/api/federation/machines/mch_remote' && call.method === 'PATCH'
    );
    expect(patchCall?.body).toEqual({ label: '书房主力机' });
    expect(localStorage.getItem('astra:peer-machine-label:mch_remote')).toBe('书房主力机');
    expect(modal.querySelector('[data-machine-id="mch_remote"]')?.textContent).toContain('书房主力机');
    expect(fed.reloadStatus).toHaveBeenCalled();

    // Inline remove confirmation (two steps, no browser confirm)
    const offlineCard = modal.querySelector('[data-machine-id="mch_offline"]')!;
    click(buttonExact(offlineCard, '移除'));
    expect(offlineCard.textContent).toContain('确认移除「机房主机」？');
    expect(offlineCard.querySelector('[role="region"][aria-label="确认移除 机房主机"]')).not.toBeNull();
    click(buttonExact(offlineCard, '取消'));
    expect(offlineCard.textContent).not.toContain('确认移除「机房主机」？');
    click(buttonExact(offlineCard, '移除'));
    click(buttonExact(offlineCard, '确认移除'));
    await flush(12);
    expect(fed.removeMachine).toHaveBeenCalledWith('mch_offline');

    // Collapsible traffic protection
    expect(modal.textContent).toContain('（Tailscale 与局域网直连计 0 流量）');
    click(buttonByText(modal, '中转流量保护'));
    const softInput = modal.querySelector<HTMLInputElement>('input[aria-label="单次提醒阈值（MB）"]')!;
    const hardInput = modal.querySelector<HTMLInputElement>('input[aria-label="月度上限（GB）"]')!;
    expect(softInput.value).toBe('20');
    expect(hardInput.value).toBe('20');
    setInputValue(hardInput, '30');
    click(buttonExact(modal, '保存流量保护'));
    await flush(12);
    const limitCall = calls.find(
      (call) => call.url === '/api/federation/traffic-limits' && call.method === 'PATCH'
    );
    expect(limitCall?.body).toEqual({
      softSingleLimitBytes: 20 * 1024 * 1024,
      hardMonthlyLimitBytes: 30 * 1024 * 1024 * 1024
    });
    expect(notices).toContain('已更新中转流量保护');
  });

  it('mints and copies single-line join codes and accepts pasted codes', async () => {
    const fed = makeFed();
    const calls = stubFetch((url, method) => {
      if (url === '/api/peer-transfer/join/mint-code' && method === 'POST') {
        return jsonResponse(
          {
            ok: true,
            data: {
              joinCode: 'sidera-join://normal-code',
              urls: ['http://100.64.0.5:4519'],
              selfLabel: '办公电脑',
              expiresAt: '2026-12-16T12:10:00.000Z'
            }
          },
          201
        );
      }
      if (url === '/api/peer-transfer/join/accept-code' && method === 'POST') {
        return jsonResponse({
          ok: true,
          data: { connectedUrl: 'http://100.64.0.9:4519', peerLabel: '客厅主机', status: {} }
        });
      }
      return undefined;
    });
    renderNode(
      <ctx.Provider value={makeTestApp({ federation: fed })}>
        <PeerMachineModal />
      </ctx.Provider>
    );
    await flush(4);
    click(document.querySelector('button[aria-label="添加机器"]'));
    const panel = document.querySelector('.peerAddPanel')!;
    expect(panel.textContent).toContain('单行互联口令');
    click(buttonByText(panel, '生成本机互联口令'));
    await flush(12);
    expect(calls.some((call) => call.url === '/api/peer-transfer/join/mint-code' && call.method === 'POST')).toBe(
      true
    );
    expect(document.querySelector('.peerJoinCode')?.textContent).toBe('sidera-join://normal-code');
    click(buttonByText(document.querySelector('.peerJoinResult')!, '复制口令'));
    await flush(2);
    expect((navigator as any).clipboard.writeText).toHaveBeenCalledWith('sidera-join://normal-code');
    expect(notices).toContain('已复制互联口令');

    const pasteInput = document.querySelector<HTMLInputElement>('input[aria-label="粘贴互联口令"]')!;
    setInputValue(pasteInput, 'sidera-join://normal-code');
    click(buttonExact(document.querySelector('.peerAddPanel')!, '连接机器'));
    await flush(12);
    const acceptCall = calls.find(
      (call) => call.url === '/api/peer-transfer/join/accept-code' && call.method === 'POST'
    );
    expect(acceptCall?.body).toEqual({ joinCode: 'sidera-join://normal-code', machineLabel: '主机甲' });
    expect(notices).toContain('已连接「客厅主机」');
    expect(pasteInput.value).toBe('');
    expect(fed.reloadStatus).toHaveBeenCalled();
  });

  it('falls back to client codec + legacy endpoints when join APIs return 404 and rejects expired codes', async () => {
    const fed = makeFed();
    const calls = stubFetch((url, method) => {
      if (url === '/api/peer-transfer/join/mint-code' && method === 'POST') {
        return jsonResponse({ error: 'not_found' }, 404);
      }
      if (url === '/api/federation/enrollments' && method === 'POST') {
        return jsonResponse(
          { ok: true, data: { enrollmentToken: 'tok-1', expiresAt: '2026-12-16T12:20:00.000Z' } },
          201
        );
      }
      if (url === '/api/peer-transfer/join/accept-code' && method === 'POST') {
        return jsonResponse({ error: 'not_found' }, 404);
      }
      if (url === '/api/federation/uplink/connect' && method === 'POST') {
        return jsonResponse({ ok: true, data: { self: { machineId: 'mch_self' } } });
      }
      return undefined;
    });
    renderNode(
      <ctx.Provider value={makeTestApp({ federation: fed })}>
        <PeerMachineModal />
      </ctx.Provider>
    );
    await flush(4);
    click(document.querySelector('button[aria-label="添加机器"]'));
    click(buttonByText(document.querySelector('.peerAddPanel')!, '生成本机互联口令'));
    await flush(12);
    const joinCode = document.querySelector('.peerJoinCode')?.textContent || '';
    expect(joinCode.startsWith('sidera-join://')).toBe(true);
    const parsed = decodeJoinCode(joinCode);
    expect(parsed.v).toBe(1);
    expect(parsed.t).toBe('tok-1');
    expect(parsed.l).toBe('主机甲');
    expect(parsed.u).toContain('http://100.64.0.1:4519');

    const pasted = encodeJoinCode({
      v: 1,
      u: ['http://100.64.0.9:4519'],
      t: 'tok-2',
      l: '远端主机',
      exp: new Date(Date.now() + 600_000).toISOString()
    });
    const pasteInput = document.querySelector<HTMLInputElement>('input[aria-label="粘贴互联口令"]')!;
    setInputValue(pasteInput, pasted);
    click(buttonExact(document.querySelector('.peerAddPanel')!, '连接机器'));
    await flush(20);
    const connectCall = calls.find(
      (call) => call.url === '/api/federation/uplink/connect' && call.method === 'POST'
    );
    expect(connectCall?.body).toEqual({
      hubUrl: 'http://100.64.0.9:4519',
      enrollmentToken: 'tok-2',
      machineLabel: '主机甲'
    });
    expect(notices.some((note) => note.includes('已连接「远端主机」'))).toBe(true);
    expect(fed.reloadStatus).toHaveBeenCalled();

    const expired = encodeJoinCode({
      v: 1,
      u: ['http://100.64.0.9:4519'],
      t: 'tok-3',
      l: '远端主机',
      exp: new Date(Date.now() - 1000).toISOString()
    });
    const pasteInput2 = document.querySelector<HTMLInputElement>('input[aria-label="粘贴互联口令"]')!;
    setInputValue(pasteInput2, expired);
    click(buttonExact(document.querySelector('.peerAddPanel')!, '连接机器'));
    await flush(12);
    expect(document.querySelector('.peerError')?.textContent).toContain('互联口令已过期');
    expect(
      calls.filter((call) => call.url === '/api/federation/uplink/connect' && call.method === 'POST')
    ).toHaveLength(1);
  });

  it('shows SSH host join only to desktop local owners, validates hostnames and submits one-click trust', async () => {
    const fed = makeFed();
    const calls = stubFetch((url) => {
      if (url === '/api/peer-transfer/join/ssh') {
        return jsonResponse({
          ok: true,
          data: {
            sshHost: 'user@mybox',
            direction: 'local_to_remote',
            peerMachineId: 'mch_new',
            peerLabel: '新机器',
            endpointUsed: 'http://100.64.0.10:4520'
          }
        });
      }
      return undefined;
    });
    renderNode(
      <ctx.Provider
        value={makeTestApp({
          federation: fed,
          remoteAccess: { status: { authMode: 'local_loopback' } }
        })}
      >
        <PeerMachineModal />
      </ctx.Provider>
    );
    await flush(4);
    click(document.querySelector('button[aria-label="添加机器"]'));
    const panel = document.querySelector('.peerAddPanel')!;
    click(buttonByText(panel, 'SSH 主机直连'));
    const hostInput = document.querySelector<HTMLInputElement>('input[aria-label="SSH 主机名"]')!;
    expect(hostInput).not.toBeNull();
    setInputValue(hostInput, '-oProxyCommand=bad');
    click(buttonByText(document.querySelector('.peerAddPanel')!, '一键互信接入'));
    await flush(8);
    expect(document.querySelector('.peerError')?.textContent).toContain('SSH 主机名格式不正确');
    expect(calls).toHaveLength(0);

    const hostInput2 = document.querySelector<HTMLInputElement>('input[aria-label="SSH 主机名"]')!;
    const portInput = document.querySelector<HTMLInputElement>('input[aria-label="SSH 端口"]')!;
    setInputValue(hostInput2, 'user@mybox');
    setInputValue(portInput, '4520');
    click(buttonByText(document.querySelector('.peerAddPanel')!, '一键互信接入'));
    await flush(12);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('/api/peer-transfer/join/ssh');
    expect(calls[0].method).toBe('POST');
    expect(calls[0].body).toEqual({ sshHost: 'user@mybox', remotePort: 4520 });
    expect(notices).toContain('已与「新机器」建立互信');
    expect(fed.reloadStatus).toHaveBeenCalled();

    // Paired device (phone) hides SSH entry
    renderNode(null);
    renderNode(
      <ctx.Provider
        value={makeTestApp({
          federation: makeFed(),
          remoteAccess: { status: { authMode: 'paired_device' } }
        })}
      >
        <PeerMachineModal />
      </ctx.Provider>
    );
    await flush(4);
    click(document.querySelector('button[aria-label="添加机器"]'));
    const phonePanel = document.querySelector('.peerAddPanel')!;
    expect(phonePanel.textContent).toContain('单行互联口令');
    expect(phonePanel.textContent).not.toContain('SSH 主机直连');
  });

  it('drags a file onto an online machine card to air-drop, highlights drop target and confirms 409 relay in TransferDock', async () => {
    let phase: 'confirm' | 'success' = 'confirm';
    FakeXHR.responder = (xhr) => {
      if (phase === 'confirm') {
        xhr.respond(409, {
          error: 'relay_confirmation_required',
          sizeBytes: 50 * 1024 * 1024,
          softSingleLimitBytes: 20 * 1024 * 1024,
          message: '需要确认走中转'
        });
      } else {
        xhr.respond(201, {
          data: {
            job: {
              jobId: 'job-air-1',
              status: 'completed',
              routeUsed: 'overlay_p2p',
              filename: 'notes.pdf',
              sizeBytes: 5,
              transferredBytes: 5
            }
          }
        });
      }
    };
    const fed = makeFed();
    renderNode(
      <ctx.Provider value={makeTestApp({ federation: fed })}>
        <PeerMachineModal />
        <TransferDock />
      </ctx.Provider>
    );
    await flush(4);
    const card = document.querySelector('[data-machine-id="mch_remote"]')!;
    const file = makeFile('notes.pdf', 'application/pdf', 5);
    act(() => {
      flushSync(() => card.dispatchEvent(dragEvent('dragover', [file])));
    });
    expect(card.className).toContain('peerDropTarget');
    act(() => {
      flushSync(() => card.dispatchEvent(dragEvent('drop', [file])));
    });
    await flush(16);
    expect(FakeXHR.instances).toHaveLength(1);
    const first = FakeXHR.instances[0];
    expect(first.url).toContain(
      '/api/peer-transfer/upload-to-machine?targetMachineId=mch_remote&confirmRelay=0'
    );
    expect(first.headers['Content-Type']).toBe('application/x-sidera-stream');
    expect(first.headers['X-Filename']).toBe(encodeURIComponent('notes.pdf'));
    expect(first.withCredentials).toBe(true);
    const dock = container.querySelector('.transferDock')!;
    expect(dock.textContent).toContain('notes.pdf');
    expect(dock.textContent).toContain('超过直传/免确认阈值，确认走中转继续发送');
    expect(dock.textContent).toContain('确认走中转继续发送');

    phase = 'success';
    click(buttonByText(dock, '确认走中转继续发送'));
    await flush(20);
    expect(FakeXHR.instances).toHaveLength(2);
    expect(FakeXHR.instances[1].url).toContain('confirmRelay=1');
    expect(dock.textContent).toContain('已完成');
    expect(dock.textContent).toContain('Tailscale 0流量');
    expect(notices).toContain('已发送 notes.pdf 到「书房电脑」');
  });
});

describe('TransferDock', () => {
  it('keeps zero connections while idle, shows live local speed/cancel, and gates server SSE by active jobs & visibility', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    renderNode(<TransferDock />);
    expect(container.querySelector('.transferDock')).toBeNull();
    expect(MockEventSource.instances).toHaveLength(0);
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, data: { jobs: [] } }));
    await ensureScopeBaselineBeforeSend('/api/');
    fetchMock.mockClear();

    let taskId = '';
    let cancelled = false;
    act(() => {
      taskId = beginTransfer({
        kind: 'upload',
        name: 'bundle.zip',
        targetLabel: '当前对话',
        total: 1000,
        channel: 'direct'
      });
      setTransferCancel(taskId, () => {
        cancelled = true;
      });
      progressTransfer(taskId, 500, 1000, 2 * 1024 * 1024);
    });
    expect(container.querySelector('.transferDock')?.textContent).toContain('bundle.zip');
    expect(container.querySelector('.transferDock')?.textContent).toContain('50%');
    expect(container.querySelector('.transferDock')?.textContent).toContain('2.00 MB/s');
    expect(container.querySelector('.transferDock')?.textContent).toContain('直连');
    expect(MockEventSource.instances).toHaveLength(0);
    click(container.querySelector('button[aria-label="取消传输 bundle.zip"]'));
    expect(cancelled).toBe(true);
    expect(container.querySelector('.transferDock')?.textContent).toContain('已取消');
    click(container.querySelector('button[aria-label="关闭 bundle.zip"]'));
    expect(container.querySelector('.transferDock')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    act(() => {
      const sendId = beginTransfer({
        kind: 'send',
        name: 'report.pdf',
        sourceName: 'report.pdf',
        direction: 'send',
        targetMachineId: 'mch_remote',
        targetLabel: '书房电脑',
        scopePrefix: '/api/',
        channel: 'auto'
      });
      markSendDispatched(sendId);
    });
    expect(MockEventSource.instances).toHaveLength(1);
    expect(MockEventSource.instances[0].url).toBe('/api/peer-transfer/events');
    act(() => {
      MockEventSource.instances[0].emit('job.updated', {
        jobId: 'job-sse-1',
        direction: 'send',
        targetMachineId: 'mch_remote',
        targetLabel: '书房电脑',
        filename: 'report.pdf',
        createdAt: new Date().toISOString(),
        status: 'running',
        sizeBytes: 100,
        transferredBytes: 60,
        bytesPerSecond: 1024 * 1024,
        routeUsed: 'lan_p2p',
        error: null,
        errorCode: null,
        savedPath: null,
        kind: 'file'
      });
    });
    await flush(2);
    const dock = container.querySelector('.transferDock')!;
    expect(dock.textContent).toContain('report.pdf');
    expect(dock.textContent).toContain('60%');
    expect(dock.textContent).toContain('1.00 MB/s');
    expect(dock.textContent).toContain('局域网直连');
    expect(getTransferSnapshot().some((task) => task.serverJobId === 'job-sse-1')).toBe(true);

    visibilityValue = 'hidden';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(MockEventSource.instances[0].closed).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockImplementation(async (input: any, init?: any) => {
      if (String(input) === '/api/peer-transfer/jobs' && (init?.method ?? 'GET') === 'GET') {
        return jsonResponse({ ok: true, data: { jobs: [] } });
      }
      return jsonResponse({ ok: true, data: {} });
    });
    visibilityValue = 'visible';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await flush(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/peer-transfer/jobs');
    expect(MockEventSource.instances).toHaveLength(2);
    expect(MockEventSource.instances[1].url).toBe('/api/peer-transfer/events');
    act(() => {
      MockEventSource.instances[1].emit('job.updated', {
        jobId: 'job-sse-1',
        direction: 'send',
        targetMachineId: 'mch_remote',
        targetLabel: '书房电脑',
        filename: 'report.pdf',
        status: 'completed',
        sizeBytes: 100,
        transferredBytes: 100,
        bytesPerSecond: 0,
        routeUsed: 'lan_p2p',
        error: null,
        errorCode: null,
        savedPath: null,
        kind: 'file'
      });
    });
    await flush(2);
    expect(container.querySelector('.transferDock')?.textContent).toContain('已完成');
    expect(MockEventSource.instances[1].closed).toBe(true);
  });
});

describe('I2 R2 regression — picker, contracts, scope & batches', () => {
  it('snapshots live FileList before clearing input value for image/document/mixed and re-selected files', async () => {
    const calls = stubFetch((url, method) => {
      if (url === '/api/chats/c1/inputs' && method === 'POST') {
        return jsonResponse({ ok: true, data: { inputId: 'in-live', status: 'queued' } }, 202);
      }
      return undefined;
    });
    const { write } = renderComposer(makeComposerApp(), { draft: '', dir: '/repo/project' });
    const imageInput = container.querySelector<HTMLInputElement>('input[aria-label="拍照或选择图片"]')!;
    const docInput = container.querySelector<HTMLInputElement>('input[aria-label="选择文档或大文件"]')!;
    const jpg = makeFile('live.jpg', 'image/jpeg', 18);
    selectFilesWithLiveList(imageInput, [jpg]);
    expect(container.querySelectorAll('.peerUploadCard')).toHaveLength(1);
    click(container.querySelector('button[aria-label="移除 live.jpg"]'));
    expect(container.querySelectorAll('.peerUploadCard')).toHaveLength(0);
    selectFilesWithLiveList(imageInput, [jpg, makeFile('live2.jpg', 'image/jpeg', 20)]);
    expect(container.querySelectorAll('.peerUploadCard')).toHaveLength(2);
    selectFilesWithLiveList(docInput, [
      makeFile('mix.pdf', 'application/pdf', 22),
      makeFile('notes.md', 'text/markdown', 24)
    ]);
    expect(container.querySelectorAll('.peerUploadCard')).toHaveLength(4);
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.disabled).toBe(false);
    click(container.querySelector('button[aria-label="发送"]'));
    await flush(60);
    expect(FakeXHR.instances).toHaveLength(4);
    expect(calls.filter((call) => call.url === '/api/chats/c1/inputs' && call.method === 'POST')).toHaveLength(1);
    expect(write).toHaveBeenCalledWith('');
    expect(container.querySelectorAll('.peerUploadCard')).toHaveLength(0);
  });

  it('keeps binary/PDF and >64KiB text out of projectRefs while keeping @relativePath refs, and caps small text snapshots at 192KiB', async () => {
    const kinds: Record<string, string> = {
      'big.txt': 'text',
      'bin.pdf': 'document',
      'a.txt': 'text',
      'b.txt': 'text',
      'c.txt': 'text',
      'd.txt': 'text'
    };
    const sizes: Record<string, number> = {
      'big.txt': 64 * 1024 + 1,
      'bin.pdf': 50,
      'a.txt': 60 * 1024,
      'b.txt': 60 * 1024,
      'c.txt': 60 * 1024,
      'd.txt': 60 * 1024
    };
    FakeXHR.responder = (xhr) => {
      const filename = decodeURIComponent(xhr.headers['X-Filename'] || 'file');
      xhr.respond(201, {
        data: uploadResponseFor(filename, {
          kind: kinds[filename] || 'document',
          sizeBytes: sizes[filename] || 16,
          mimeType: filename.endsWith('.pdf') ? 'application/pdf' : 'text/plain'
        })
      });
    };
    const calls = stubFetch((url, method) => {
      if (url === '/api/chats/c1/inputs' && method === 'POST') {
        return jsonResponse({ ok: true, data: { inputId: 'in-budget', status: 'queued' } }, 202);
      }
      return undefined;
    });
    const { write } = renderComposer(makeComposerApp(), { draft: '', dir: '/repo/project' });
    selectFiles(container.querySelector('input[aria-label="选择文档或大文件"]'), [
      makeFile('big.txt', 'text/plain', 16),
      makeFile('bin.pdf', 'application/pdf', 16),
      makeFile('a.txt', 'text/plain', 16),
      makeFile('b.txt', 'text/plain', 16),
      makeFile('c.txt', 'text/plain', 16),
      makeFile('d.txt', 'text/plain', 16)
    ]);
    click(container.querySelector('button[aria-label="发送"]'));
    await flush(120);
    expect(FakeXHR.instances).toHaveLength(6);
    const inputs = calls.filter((call) => call.url === '/api/chats/c1/inputs' && call.method === 'POST');
    expect(inputs).toHaveLength(1);
    const body = inputs[0].body;
    for (const filename of ['big.txt', 'bin.pdf', 'a.txt', 'b.txt', 'c.txt', 'd.txt']) {
      expect(body.text).toContain(`@.sidera-uploads/2026-12-16/${filename}`);
    }
    assertRealProjectRefs(body.projectRefs);
    expect(body.projectRefs.map((ref: any) => ref.relativePath)).toEqual([
      '.sidera-uploads/2026-12-16/a.txt',
      '.sidera-uploads/2026-12-16/b.txt',
      '.sidera-uploads/2026-12-16/c.txt'
    ]);
    expect(write).toHaveBeenCalledWith('');
  });

  it('strips only auto upload projectRefs and reuses the same inputId when project_ref budget is rejected', async () => {
    FakeXHR.responder = (xhr) => {
      const filename = decodeURIComponent(xhr.headers['X-Filename'] || 'notes.txt');
      xhr.respond(201, {
        data: uploadResponseFor(filename, { kind: 'text', mimeType: 'text/plain', sizeBytes: 4096 })
      });
    };
    let attempts = 0;
    const inputIds: string[] = [];
    const calls = stubFetch((url, method, body) => {
      if (url === '/api/chats/c1/inputs' && method === 'POST') {
        attempts += 1;
        inputIds.push(body.inputId);
        if (attempts === 1) {
          return jsonResponse(
            { error: 'project_ref_total_too_large', message: 'Selected project text budget exceeded' },
            400
          );
        }
        return jsonResponse({ ok: true, data: { inputId: body.inputId, status: 'queued' } }, 202);
      }
      return undefined;
    });
    const { write } = renderComposer(makeComposerApp(), {
      draft: '请看 @docs/spec.md:2-4',
      dir: '/repo/project'
    });
    selectFiles(container.querySelector('input[aria-label="选择文档或大文件"]'), [
      makeFile('notes.txt', 'text/plain', 16)
    ]);
    click(container.querySelector('button[aria-label="发送"]'));
    await flush(60);
    const inputs = calls.filter((call) => call.url === '/api/chats/c1/inputs' && call.method === 'POST');
    expect(inputs).toHaveLength(2);
    expect(inputIds).toHaveLength(2);
    expect(inputIds[0]).toBe(inputIds[1]);
    expect(inputs[0].body.projectRefs).toEqual([
      { relativePath: 'docs/spec.md', lineStart: 2, lineEnd: 4 },
      { relativePath: '.sidera-uploads/2026-12-16/notes.txt' }
    ]);
    expect(inputs[1].body.projectRefs).toEqual([
      { relativePath: 'docs/spec.md', lineStart: 2, lineEnd: 4 }
    ]);
    expect(inputs[1].body.text).toContain('@.sidera-uploads/2026-12-16/notes.txt');
    expect(write).toHaveBeenCalledWith('');
    expect(container.querySelectorAll('.peerUploadCard')).toHaveLength(0);
  });

  it('falls back to legacy /attachments for PNG on old server 415 json_required and rejects PDF with clear Chinese upgrade guidance', async () => {
    FakeXHR.responder = (xhr) => {
      xhr.respond(415, { error: 'json_required', message: 'Writes must use application/json.' });
    };
    const calls = stubFetch((url, method) => {
      if (url === '/api/chats/c1/attachments' && method === 'POST') {
        return jsonResponse(
          {
            ok: true,
            data: { attachmentId: 'att-old', filename: 'photo.png', contentType: 'image/png', sizeBytes: 16 }
          },
          201
        );
      }
      if (url === '/api/chats/c1/inputs' && method === 'POST') {
        return jsonResponse({ ok: true, data: { inputId: 'in-old', status: 'queued' } }, 202);
      }
      return undefined;
    });
    const { write } = renderComposer(makeComposerApp(), { draft: '看图', dir: '/repo/project' });
    selectFiles(container.querySelector('input[aria-label="拍照或选择图片"]'), [
      makeFile('photo.png', 'image/png', 16)
    ]);
    click(container.querySelector('button[aria-label="发送"]'));
    await flush(50);
    expect(calls.some((call) => call.url === '/api/chats/c1/attachments' && call.method === 'POST')).toBe(
      true
    );
    const inputs = calls.filter((call) => call.url === '/api/chats/c1/inputs' && call.method === 'POST');
    expect(inputs).toHaveLength(1);
    expect(inputs[0].body.attachmentIds).toEqual(['att-old']);
    expect(write).toHaveBeenCalledWith('');
    expect(notices.every((note) => !note.includes('Writes must use application/json'))).toBe(true);

    renderNode(null as any);
    await flush(2);
    const pdfCalls = stubFetch(() => undefined);
    renderComposer(makeComposerApp(), { draft: '', dir: '/repo/project' });
    selectFiles(container.querySelector('input[aria-label="选择文档或大文件"]'), [
      makeFile('report.pdf', 'application/pdf', 16)
    ]);
    click(container.querySelector('button[aria-label="发送"]'));
    await flush(40);
    expect(pdfCalls.some((call) => call.url.includes('/attachments'))).toBe(false);
    expect(pdfCalls.some((call) => call.url.includes('/inputs'))).toBe(false);
    expect(
      notices.some((note) =>
        note.includes(
          '当前目标机器服务尚未升级流式上传接口，暂仅支持上传图片；请升级服务后再上传文档或大文件。'
        )
      )
    ).toBe(true);
    expect(notices.every((note) => !note.includes('Writes must use application/json'))).toBe(true);
  });

  it('does not silently strip a legacy-only image attachment on non-visual rejection; keeps draft/cards and shows Chinese reason', async () => {
    FakeXHR.responder = (xhr) => {
      xhr.respond(415, { error: 'json_required', message: 'Writes must use application/json.' });
    };
    const calls = stubFetch((url, method) => {
      if (url === '/api/chats/c1/attachments' && method === 'POST') {
        return jsonResponse(
          {
            ok: true,
            data: { attachmentId: 'att-old', filename: 'photo.png', contentType: 'image/png', sizeBytes: 16 }
          },
          201
        );
      }
      if (url === '/api/chats/c1/inputs' && method === 'POST') {
        return jsonResponse(
          { error: 'attachment_image_unsupported', message: 'The selected runtime/model does not support image input.' },
          400
        );
      }
      return undefined;
    });
    const { write } = renderComposer(makeComposerApp(), { draft: '看这张图', dir: '/repo/project' });
    selectFiles(container.querySelector('input[aria-label="拍照或选择图片"]'), [
      makeFile('photo.png', 'image/png', 16)
    ]);
    click(container.querySelector('button[aria-label="发送"]'));
    await flush(50);
    const inputs = calls.filter((call) => call.url === '/api/chats/c1/inputs' && call.method === 'POST');
    expect(inputs).toHaveLength(1);
    expect(inputs[0].body.attachmentIds).toEqual(['att-old']);
    expect(write).not.toHaveBeenCalled();
    expect(container.querySelectorAll('.peerUploadCard')).toHaveLength(1);
    expect(container.querySelector('.peerUploadCard')?.textContent).toContain(
      '当前角色/模型不支持直接读取图片附件'
    );
    expect(
      notices.some((note) =>
        note.includes(
          '当前角色/模型不支持直接读取图片附件，且旧版服务未启用工作区文件落盘，请切换支持视觉的模型或升级服务端。'
        )
      )
    ).toBe(true);
  });

  it('does not strip attachments or retry on unrelated 400 invalid_request', async () => {
    stubImageDecode();
    FakeXHR.responder = (xhr) => {
      const filename = decodeURIComponent(xhr.headers['X-Filename'] || 'photo.png');
      xhr.respond(201, {
        data: uploadResponseFor(filename, { filename: 'photo.png', kind: 'image', mimeType: 'image/png', sizeBytes: 16 })
      });
    };
    const calls = stubFetch((url, method) => {
      if (url === '/api/chats/c1/attachments' && method === 'POST') {
        return jsonResponse(
          {
            ok: true,
            data: { attachmentId: 'att-v', filename: 'photo.png', contentType: 'image/png', sizeBytes: 16 }
          },
          201
        );
      }
      if (url === '/api/chats/c1/inputs' && method === 'POST') {
        return jsonResponse({ error: 'invalid_request', message: 'bad request' }, 400);
      }
      return undefined;
    });
    const { write } = renderComposer(makeComposerApp(), { draft: '图', dir: '/repo/project' });
    selectFiles(container.querySelector('input[aria-label="拍照或选择图片"]'), [
      makeFile('photo.png', 'image/png', 16)
    ]);
    click(container.querySelector('button[aria-label="发送"]'));
    await flush(50);
    const inputs = calls.filter((call) => call.url === '/api/chats/c1/inputs' && call.method === 'POST');
    expect(inputs).toHaveLength(1);
    expect(inputs[0].body.attachmentIds).toEqual(['att-v']);
    expect(write).not.toHaveBeenCalled();
    expect(container.querySelectorAll('.peerUploadCard')).toHaveLength(1);
  });

  it('reuses the created /chats/new chat and uploaded outcomes after the second file fails, without creating a second chat', async () => {
    let xhrIndex = 0;
    FakeXHR.responder = (xhr) => {
      xhrIndex += 1;
      if (xhrIndex === 1) {
        xhr.respond(201, { data: uploadResponseFor('first.txt', { filename: 'first.txt', sizeBytes: 16 }) });
        return;
      }
      if (xhrIndex === 2) {
        xhr.respond(500, { error: 'upload_failed', message: 'upload broke' });
        return;
      }
      xhr.respond(201, { data: uploadResponseFor('second.txt', { filename: 'second.txt', sizeBytes: 18 }) });
    };
    let chatCreates = 0;
    const calls = stubFetch((url, method) => {
      if (url === '/api/chats' && method === 'POST') {
        chatCreates += 1;
        return jsonResponse({ ok: true, data: { chatId: 'c-new', revision: 1 } }, 201);
      }
      if (url === '/api/chats/c-new/inputs' && method === 'POST') {
        return jsonResponse({ ok: true, data: { inputId: 'in-new', status: 'queued' } }, 202);
      }
      return undefined;
    });
    const app = makeTestApp({ current: undefined });
    const { write } = renderComposer(app, { draft: '请发两个文件', dir: '/repo/project' });
    selectFiles(container.querySelector('input[aria-label="选择文档或大文件"]'), [
      makeFile('first.txt', 'text/plain', 16),
      makeFile('second.txt', 'text/plain', 18)
    ]);
    click(container.querySelector('button[aria-label="发送"]'));
    await flush(60);
    expect(chatCreates).toBe(1);
    expect(FakeXHR.instances).toHaveLength(2);
    expect(write).not.toHaveBeenCalled();
    expect(calls.some((call) => call.url === '/api/chats/c-new/inputs')).toBe(false);
    click(container.querySelector('button[aria-label="发送"]'));
    await flush(60);
    expect(chatCreates).toBe(1);
    expect(FakeXHR.instances).toHaveLength(3);
    expect(FakeXHR.instances[2].url).toContain('/api/chats/c-new/workspace-uploads');
    expect(FakeXHR.instances[2].headers['X-Filename']).toBe('second.txt');
    const inputs = calls.filter((call) => call.url === '/api/chats/c-new/inputs' && call.method === 'POST');
    expect(inputs).toHaveLength(1);
    expect(inputs[0].body.text).toContain('@.sidera-uploads/2026-12-16/first.txt');
    expect(inputs[0].body.text).toContain('@.sidera-uploads/2026-12-16/second.txt');
    expect(write).toHaveBeenCalledWith('');
    expect(app.go).toHaveBeenCalledWith('chats/c-new');
  });

  it('isolates queue snapshots: removed queued items are skipped and items added mid-send survive clearSubmitted', async () => {
    const held: FakeXHR[] = [];
    FakeXHR.plans.push((xhr) => held.push(xhr));
    FakeXHR.responder = (xhr) => {
      const filename = decodeURIComponent(xhr.headers['X-Filename'] || 'a.txt');
      xhr.respond(201, { data: uploadResponseFor(filename, { filename, sizeBytes: 16 }) });
    };
    const calls = stubFetch((url, method) => {
      if (url === '/api/chats/c1/inputs' && method === 'POST') {
        return jsonResponse({ ok: true, data: { inputId: 'in-queue', status: 'queued' } }, 202);
      }
      return undefined;
    });
    const { write } = renderComposer(makeComposerApp(), { draft: '', dir: '/repo/project' });
    selectFiles(container.querySelector('input[aria-label="选择文档或大文件"]'), [
      makeFile('a.txt', 'text/plain', 16),
      makeFile('b.txt', 'text/plain', 16)
    ]);
    click(container.querySelector('button[aria-label="发送"]'));
    await flush(6);
    expect(held).toHaveLength(1);
    click(container.querySelector('button[aria-label="移除 b.txt"]'));
    selectFiles(container.querySelector('input[aria-label="选择文档或大文件"]'), [
      makeFile('c.txt', 'text/plain', 16)
    ]);
    act(() => {
      held[0].respond(201, {
        data: uploadResponseFor('a.txt', { filename: 'a.txt', kind: 'text', sizeBytes: 16 })
      });
    });
    await flush(60);
    expect(FakeXHR.instances).toHaveLength(1);
    const inputs = calls.filter((call) => call.url === '/api/chats/c1/inputs' && call.method === 'POST');
    expect(inputs).toHaveLength(1);
    expect(inputs[0].body.text).toContain('@.sidera-uploads/2026-12-16/a.txt');
    expect(inputs[0].body.text).not.toContain('b.txt');
    expect(inputs[0].body.text).not.toContain('c.txt');
    expect(write).toHaveBeenCalledWith('');
    const remaining = container.querySelectorAll('.peerUploadCard');
    expect(remaining).toHaveLength(1);
    expect(remaining[0].textContent).toContain('c.txt');
  });

  it('locks the captured scope prefix across await for uploads, attachments and inputs after switching machine scope', async () => {
    stubImageDecode();
    const held: FakeXHR[] = [];
    FakeXHR.plans.push((xhr) => held.push(xhr));
    FakeXHR.responder = (xhr) => {
      const filename = decodeURIComponent(xhr.headers['X-Filename'] || 'photo.png');
      xhr.respond(201, {
        data: uploadResponseFor(filename, { filename, kind: 'image', mimeType: 'image/png', sizeBytes: 16 })
      });
    };
    const calls = stubFetch((url, method) => {
      if (url.endsWith('/attachments') && method === 'POST') {
        return jsonResponse(
          {
            ok: true,
            data: { attachmentId: 'att-scope', filename: 'photo.png', contentType: 'image/png', sizeBytes: 16 }
          },
          201
        );
      }
      if (url.endsWith('/inputs') && method === 'POST') {
        return jsonResponse({ ok: true, data: { inputId: 'in-scope', status: 'queued' } }, 202);
      }
      return undefined;
    });
    const { write } = renderComposer(makeComposerApp(), { draft: '看图', dir: '/repo/project' });
    selectFiles(container.querySelector('input[aria-label="拍照或选择图片"]'), [
      makeFile('photo.png', 'image/png', 16),
      makeFile('photo2.png', 'image/png', 16)
    ]);
    click(container.querySelector('button[aria-label="发送"]'));
    await flush(6);
    expect(held).toHaveLength(1);
    act(() => {
      setActiveMachineScope('mch_remote_mid');
    });
    act(() => {
      held[0].respond(201, {
        data: uploadResponseFor('photo.png', {
          filename: 'photo.png',
          kind: 'image',
          mimeType: 'image/png',
          sizeBytes: 16
        })
      });
    });
    await flush(90);
    expect(FakeXHR.instances).toHaveLength(2);
    expect(FakeXHR.instances[0].url.startsWith('/api/chats/c1/workspace-uploads')).toBe(true);
    expect(FakeXHR.instances[1].url).toBe('/api/chats/c1/workspace-uploads');
    expect(calls.some((call) => call.url === '/api/chats/c1/attachments' && call.method === 'POST')).toBe(
      true
    );
    expect(calls.some((call) => call.url === '/api/chats/c1/inputs' && call.method === 'POST')).toBe(
      true
    );
    expect(calls.every((call) => !call.url.includes('/api/m/mch_remote_mid'))).toBe(true);
    expect(write).not.toHaveBeenCalled();
  });

  it('excludes the currently viewed remote source machine from Drawer/Share targets while keeping host self selectable', async () => {
    setActiveMachineScope('mch_remote');
    const baseFed = makeFed();
    const remoteMachine = baseFed.machines.find((machine) => machine.machineId === 'mch_remote')!;
    const remoteFed = {
      ...baseFed,
      activeMachineId: 'mch_remote',
      activeMachine: remoteMachine,
      isRemoteMachine: true
    } as FederationController;
    stubFetch((url) => {
      if (url.includes('/workspace/tree?')) {
        return jsonResponse({
          ok: true,
          data: {
            entries: [{ path: 'report.pdf', name: 'report.pdf', kind: 'file', sizeBytes: 123 }]
          }
        });
      }
      if (url.includes('/workspace/file-preview?')) {
        return jsonResponse({ ok: true, data: { content: 'print(1)' } });
      }
      return undefined;
    });
    renderDrawerNode(makeDrawerApp({ federation: remoteFed }), { tab: 0, file: 'report.pdf' });
    await flush(12);
    const shareButton = document.querySelector<HTMLButtonElement>('button[aria-label="发送到其他机器"]');
    expect(shareButton).not.toBeNull();
    click(shareButton);
    await flush(6);
    const pick = document.querySelector<HTMLButtonElement>('button[aria-label="目标机器"]');
    expect(pick).not.toBeNull();
    expect(pick!.textContent).toContain('主机甲');
    expect(pick!.textContent).not.toContain('书房电脑');
  });

  it('hides SSH one-click join tab when viewing a remote machine scope', async () => {
    const baseFed = makeFed();
    const remoteMachine = baseFed.machines.find((machine) => machine.machineId === 'mch_remote')!;
    const remoteFed = {
      ...baseFed,
      activeMachineId: 'mch_remote',
      activeMachine: remoteMachine,
      isRemoteMachine: true
    } as FederationController;
    renderNode(
      <ctx.Provider
        value={makeTestApp({
          federation: remoteFed,
          remoteAccess: { status: { authMode: 'local_loopback' } }
        })}
      >
        <PeerMachineModal />
      </ctx.Provider>
    );
    await flush(4);
    click(document.querySelector('button[aria-label="添加机器"]'));
    const panel = document.querySelector('.peerAddPanel')!;
    expect(panel.textContent).toContain('单行互联口令');
    expect(panel.textContent).not.toContain('SSH 主机直连');
  });
});

describe('I2 R2 regression — share modal non-blocking, legacy honesty, SSE & cancellation', () => {
  it('closes the share modal non-blockingly after 250ms while streaming continues in TransferDock', async () => {
    let sendSignal: AbortSignal | undefined;
    stubFetch((url, method, _body, init) => {
      if (url === '/api/peer-transfer/send' && method === 'POST') {
        sendSignal = init?.signal || undefined;
        return new Promise<Response>(() => undefined);
      }
      return undefined;
    });
    const close = vi.fn();
    renderNode(
      <ctx.Provider value={makeTestApp({ federation: makeFed() })}>
        <WorkspaceShareModal
          sourcePath="report.pdf"
          sourceChatId="c1"
          directory="/repo/project"
          close={close}
        />
        <TransferDock />
      </ctx.Provider>
    );
    click(buttonExact(document.querySelector('.peerShareModal')!, '发送'));
    await flush(6);
    expect(close).not.toHaveBeenCalled();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 290));
    });
    expect(close).toHaveBeenCalledTimes(1);
    const task = getTransferSnapshot().find((entry) => entry.kind === 'send')!;
    expect(task.streamingStarted).toBe(true);
    expect(task.status).toBe('active');
    expect(sendSignal).toBeDefined();
    expect(MockEventSource.instances.length).toBeGreaterThanOrEqual(1);
  });

  it('aborts the in-flight send before jobId on cancel, lands honest unconfirmed warning after two empty GETs, and never lets late completion claim the task', async () => {
    let capturedSignal: AbortSignal | undefined;
    let jobsGets = 0;
    const calls = stubFetch((url, method, _body, init) => {
      if (url === '/api/peer-transfer/send' && method === 'POST') {
        capturedSignal = init?.signal || undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      if (url === '/api/peer-transfer/jobs' && method === 'GET') {
        jobsGets += 1;
        return jsonResponse({ ok: true, data: { jobs: [] } });
      }
      return undefined;
    });
    renderNode(
      <ctx.Provider value={makeTestApp({ federation: makeFed() })}>
        <WorkspaceShareModal
          sourcePath="report.pdf"
          sourceChatId="c1"
          directory="/repo/project"
          close={vi.fn()}
        />
        <TransferDock />
      </ctx.Provider>
    );
    click(buttonExact(document.querySelector('.peerShareModal')!, '发送'));
    await flush(6);
    const task = getTransferSnapshot().find((entry) => entry.kind === 'send')!;
    expect(task.targetMachineId).toBe('mch_remote');
    expect(task.sourceName).toBe('report.pdf');
    expect(task.direction).toBe('send');
    expect(task.streamingStarted).toBe(true);
    expect(MockEventSource.instances.filter((source) => !source.closed).length).toBeGreaterThanOrEqual(1);
    click(container.querySelector('button[aria-label="取消传输 report.pdf"]'));
    expect(getTransferTask(task.id)?.status).toBe('active');
    expect(getTransferTask(task.id)?.cancelling).toBe(true);
    expect(getTransferTask(task.id)?.cancelRequested).toBe(true);
    await flush(10);
    expect(capturedSignal?.aborted).toBe(true);
    expect(jobsGets).toBe(2);
    expect(getTransferTask(task.id)?.status).toBe('active');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await flush(6);
    expect(jobsGets).toBe(3);
    const warned = getTransferTask(task.id)!;
    expect(warned.status).toBe('error');
    expect(warned.error).toBe('取消请求已发出，但未能确认服务端任务状态，请检查目标机器。');
    expect(warned.status).not.toBe('cancelled');
    expect(
      calls.filter((call) => call.url === '/api/peer-transfer/jobs' && call.method === 'GET')
    ).toHaveLength(3);
    expect(
      notices.some((note) => note.includes('取消请求已发出，但未能确认服务端任务状态'))
    ).toBe(true);
    act(() => {
      applyServerJobUpdate({
        jobId: 'late-job',
        direction: 'send',
        targetMachineId: 'mch_remote',
        filename: 'report.pdf',
        sourcePath: 'report.pdf',
        sourceChatId: 'c1',
        createdAt: new Date().toISOString(),
        status: 'completed',
        sizeBytes: 100,
        transferredBytes: 100,
        routeUsed: 'overlay_p2p'
      });
    });
    expect(getTransferTask(task.id)?.status).toBe('error');
    expect(getTransferTask(task.id)?.error).toBe(warned.error);
    expect(notices.some((note) => note.includes('发送失败'))).toBe(false);
  });

  it('does not silently fall back to legacy inbox for workspace_relative route-missing 404', async () => {
    const calls = stubFetch((url, method) => {
      if (url === '/api/peer-transfer/send' && method === 'POST') {
        return jsonResponse({ error: 'not_found', message: 'Route not found' }, 404);
      }
      return undefined;
    });
    renderNode(
      <ctx.Provider value={makeTestApp({ federation: makeFed() })}>
        <WorkspaceShareModal
          sourcePath="report.pdf"
          sourceChatId="c1"
          directory="/repo/project"
          close={vi.fn()}
        />
      </ctx.Provider>
    );
    click(buttonExact(document.querySelector('.peerShareModal')!, '发送'));
    await flush(30);
    expect(calls.some((call) => call.url.includes('federation/transfers'))).toBe(false);
    expect(document.querySelector('.peerShareModal .peerError')?.textContent).toContain(
      '无法同步到对方同名项目路径'
    );
    expect(document.querySelector('.peerShareModal .peerError')?.textContent).toContain('升级');
  });

  it('falls back to legacy federation/transfers only for local-host inbox file sends and reports business 404 directly', async () => {
    const calls = stubFetch((url, method) => {
      if (url === '/api/peer-transfer/send' && method === 'POST') {
        return jsonResponse({ error: 'not_found', message: 'Route not found' }, 404);
      }
      if (url === '/api/federation/transfers' && method === 'POST') {
        return jsonResponse(
          { ok: true, data: { transfer: { transferId: 't-legacy', routeUsed: 'lan_p2p' } } },
          201
        );
      }
      return undefined;
    });
    renderNode(
      <ctx.Provider value={makeTestApp({ federation: makeFed() })}>
        <WorkspaceShareModal
          sourcePath="report.pdf"
          sourceChatId="c1"
          directory="/repo/project"
          close={vi.fn()}
        />
      </ctx.Provider>
    );
    click(buttonByText(document.querySelector('.peerShareModal')!, '放入对方收件箱'));
    click(buttonExact(document.querySelector('.peerShareModal')!, '发送'));
    await flush(40);
    const legacyCall = calls.find(
      (call) => call.url === '/api/federation/transfers' && call.method === 'POST'
    );
    expect(legacyCall).toBeTruthy();
    expect(legacyCall?.body).toMatchObject({
      toMachineId: 'mch_remote',
      sourcePath: 'report.pdf',
      confirmRelay: false
    });
    const task = getTransferSnapshot().find((entry) => entry.kind === 'send')!;
    expect(task.status).toBe('done');
    expect(task.channel).toBe('lan');
    expect(notices.some((note) => note.includes('已发送 report.pdf'))).toBe(true);

    renderNode(null as any);
    await flush(2);
    const businessCalls = stubFetch((url, method) => {
      if (url === '/api/peer-transfer/send' && method === 'POST') {
        return jsonResponse({ error: 'chat_not_found', message: 'Chat not found.' }, 404);
      }
      return undefined;
    });
    renderNode(
      <ctx.Provider value={makeTestApp({ federation: makeFed() })}>
        <WorkspaceShareModal
          sourcePath="report.pdf"
          sourceChatId="missing-chat"
          directory="/repo/project"
          close={vi.fn()}
        />
      </ctx.Provider>
    );
    click(buttonExact(document.querySelector('.peerShareModal')!, '发送'));
    await flush(30);
    expect(businessCalls.some((call) => call.url.includes('federation/transfers'))).toBe(false);
    expect(document.querySelector('.peerShareModal .peerError')?.textContent).toContain(
      'Chat not found.'
    );
  });

  it('shows early 409 inline confirmation inside the modal with zero SSE, then retries with confirmRelay=true', async () => {
    let attempts = 0;
    const calls = stubFetch((url, method) => {
      if (url === '/api/peer-transfer/send' && method === 'POST') {
        attempts += 1;
        if (attempts === 1) {
          return jsonResponse(
            {
              error: 'relay_confirmation_required',
              message: '需要确认中转',
              sizeBytes: 52_428_800,
              softSingleLimitBytes: 20_971_520
            },
            409
          );
        }
        return jsonResponse(
          {
            ok: true,
            data: {
              job: {
                jobId: 'job-confirmed',
                direction: 'send',
                targetMachineId: 'mch_remote',
                filename: 'report.pdf',
                status: 'completed',
                sizeBytes: 123,
                transferredBytes: 123,
                routeUsed: 'overlay_p2p'
              }
            }
          },
          201
        );
      }
      return undefined;
    });
    renderNode(
      <ctx.Provider value={makeTestApp({ federation: makeFed() })}>
        <WorkspaceShareModal
          sourcePath="report.pdf"
          sourceChatId="c1"
          directory="/repo/project"
          close={vi.fn()}
        />
        <TransferDock />
      </ctx.Provider>
    );
    click(buttonExact(document.querySelector('.peerShareModal')!, '发送'));
    await flush(14);
    expect(MockEventSource.instances.filter((source) => !source.closed)).toHaveLength(0);
    expect(getTransferSnapshot().find((entry) => entry.kind === 'send')?.streamingStarted).toBe(false);
    const modal = document.querySelector('.peerShareModal')!;
    expect(modal.textContent).toContain('超过直传/免确认阈值，确认走中转继续发送');
    click(buttonByText(modal, '确认走中转继续发送'));
    await flush(30);
    expect(attempts).toBe(2);
    const sendBodies = calls
      .filter((call) => call.url === '/api/peer-transfer/send' && call.method === 'POST')
      .map((call) => call.body);
    expect(sendBodies[0].confirmRelay).toBe(false);
    expect(sendBodies[1].confirmRelay).toBe(true);
    const task = getTransferSnapshot().find((entry) => entry.kind === 'send')!;
    expect(task.status).toBe('done');
    expect(task.channel).toBe('tailscale');
  });

  it('does not open SSE while confirm_relay waits for confirmation; opens only after confirm', async () => {
    renderNode(<TransferDock />);
    let confirmed = false;
    act(() => {
      const taskId = beginTransfer({
        kind: 'send',
        name: 'big.iso',
        sourceName: 'big.iso',
        direction: 'send',
        targetMachineId: 'mch_remote',
        targetLabel: '书房电脑',
        scopePrefix: '/api/',
        streamingStarted: false,
        channel: 'auto'
      });
      requestRelayConfirm(
        taskId,
        { sizeBytes: 50 * 1024 * 1024, softSingleLimitBytes: 20 * 1024 * 1024, message: '需要确认' },
        () => {
          confirmed = true;
          updateTransfer(taskId, { streamingStarted: true });
        }
      );
    });
    expect(MockEventSource.instances).toHaveLength(0);
    const dock = container.querySelector('.transferDock')!;
    expect(dock.textContent).toContain('超过直传/免确认阈值，确认走中转继续发送');
    click(buttonByText(dock, '确认走中转继续发送'));
    expect(confirmed).toBe(true);
    expect(MockEventSource.instances).toHaveLength(1);
  });

  it('binds concurrent send events only by exact unique (direction, targetMachineId, filename) and keeps native SSE reconnect on error', async () => {
    stubFetch((url, method) => {
      if (url === '/api/peer-transfer/jobs' && method === 'GET') {
        return jsonResponse({ ok: true, data: { jobs: [] } });
      }
      return undefined;
    });
    renderNode(<TransferDock />);
    await ensureScopeBaselineBeforeSend('/api/');
    let idA = '';
    let idB = '';
    act(() => {
      idA = beginTransfer({
        kind: 'send',
        name: 'a.txt',
        sourceName: 'a.txt',
        direction: 'send',
        targetMachineId: 'mch_x',
        targetLabel: '目标',
        scopePrefix: '/api/',
        channel: 'auto'
      });
      idB = beginTransfer({
        kind: 'send',
        name: 'b.txt',
        sourceName: 'b.txt',
        direction: 'send',
        targetMachineId: 'mch_x',
        targetLabel: '目标',
        scopePrefix: '/api/',
        channel: 'auto'
      });
      markSendDispatched(idA);
      markSendDispatched(idB);
    });
    expect(MockEventSource.instances).toHaveLength(1);
    const source = MockEventSource.instances[0] as any;
    source.onerror?.(new Event('error'));
    expect(source.closed).toBe(false);
    act(() => {
      MockEventSource.instances[0].emit('job.updated', {
        jobId: 'job-b',
        direction: 'send',
        targetMachineId: 'mch_x',
        filename: 'b.txt',
        targetLabel: '目标',
        createdAt: new Date().toISOString(),
        status: 'running',
        sizeBytes: 100,
        transferredBytes: 40,
        bytesPerSecond: 1024 * 1024,
        routeUsed: 'overlay_p2p'
      });
    });
    expect(getTransferTask(idB)?.serverJobId).toBe('job-b');
    expect(getTransferTask(idA)?.serverJobId).toBeUndefined();
    expect(getTransferSnapshot()).toHaveLength(2);
    act(() => {
      applyServerJobUpdate({
        jobId: 'job-other',
        direction: 'send',
        targetMachineId: 'mch_x',
        filename: 'c.txt',
        status: 'completed',
        sizeBytes: 10,
        transferredBytes: 10
      });
      applyServerJobUpdate({
        jobId: 'job-air',
        direction: 'upload_to_machine',
        targetMachineId: 'mch_x',
        filename: 'a.txt',
        status: 'completed',
        sizeBytes: 10,
        transferredBytes: 10
      });
    });
    expect(getTransferTask(idA)?.serverJobId).toBeUndefined();
    expect(getTransferSnapshot()).toHaveLength(2);
    expect(
      getTransferSnapshot().some(
        (task) => task.serverJobId === 'job-other' || task.serverJobId === 'job-air'
      )
    ).toBe(false);
    act(() => {
      MockEventSource.instances[0].emit('job.updated', {
        jobId: 'job-a',
        direction: 'send',
        targetMachineId: 'mch_x',
        filename: 'a.txt',
        targetLabel: '目标',
        createdAt: new Date().toISOString(),
        status: 'running',
        sizeBytes: 100,
        transferredBytes: 20,
        bytesPerSecond: 1024 * 1024,
        routeUsed: 'lan_p2p'
      });
    });
    expect(getTransferTask(idA)?.serverJobId).toBe('job-a');
    expect(getTransferTask(idB)?.serverJobId).toBe('job-b');
  });

  it('on hidden->visible reconciles GET /peer-transfer/jobs once, applies completed jobs and closes SSE', async () => {
    let jobsCalls = 0;
    const jobs = [
      {
        jobId: 'job-hide',
        direction: 'send',
        targetMachineId: 'mch_x',
        filename: 'report.pdf',
        targetLabel: '目标',
        status: 'completed',
        sizeBytes: 100,
        transferredBytes: 100,
        bytesPerSecond: 0,
        routeUsed: 'overlay_p2p',
        error: null,
        errorCode: null,
        savedPath: null,
        kind: 'file'
      }
    ];
    const calls = stubFetch((url, method) => {
      if (url === '/api/peer-transfer/jobs' && method === 'GET') {
        jobsCalls += 1;
        return jsonResponse({ ok: true, data: { jobs } });
      }
      return undefined;
    });
    renderNode(<TransferDock />);
    act(() => {
      const hideId = beginTransfer({
        id: 'task-hide',
        kind: 'send',
        name: 'report.pdf',
        sourceName: 'report.pdf',
        direction: 'send',
        targetMachineId: 'mch_x',
        targetLabel: '目标',
        serverJobId: 'job-hide',
        scopePrefix: '/api/',
        channel: 'auto'
      });
      markSendDispatched(hideId);
    });
    expect(MockEventSource.instances).toHaveLength(1);
    visibilityValue = 'hidden';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(MockEventSource.instances[0]?.closed).toBe(true);
    expect(jobsCalls).toBe(0);
    visibilityValue = 'visible';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await flush(12);
    expect(jobsCalls).toBe(1);
    expect(
      calls.filter((call) => call.url === '/api/peer-transfer/jobs' && call.method === 'GET')
    ).toHaveLength(1);
    expect(getTransferTask('task-hide')?.status).toBe('done');
    expect(getTransferTask('task-hide')?.percent).toBe(100);
    expect(MockEventSource.instances).toHaveLength(2);
    expect(MockEventSource.instances[1]?.closed).toBe(true);
    expect(container.querySelector('.transferDock')?.textContent).toContain('已完成');
  });

  it('keeps truthful active state and reports failure when server cancel POST fails', async () => {
    const calls = stubFetch((url, method) => {
      if (url === '/api/peer-transfer/jobs/job-fail/cancel' && method === 'POST') {
        return jsonResponse({ error: 'internal_error', message: 'cancel failed' }, 500);
      }
      return undefined;
    });
    renderNode(<TransferDock />);
    act(() => {
      const failId = beginTransfer({
        id: 'task-cancel-fail',
        kind: 'send',
        name: 'report.pdf',
        sourceName: 'report.pdf',
        direction: 'send',
        targetMachineId: 'mch_x',
        targetLabel: '目标',
        serverJobId: 'job-fail',
        scopePrefix: '/api/',
        channel: 'auto'
      });
      markSendDispatched(failId);
    });
    click(container.querySelector('button[aria-label="取消传输 report.pdf"]'));
    await flush(10);
    expect(
      calls.some(
        (call) => call.url === '/api/peer-transfer/jobs/job-fail/cancel' && call.method === 'POST'
      )
    ).toBe(true);
    expect(getTransferTask('task-cancel-fail')?.status).toBe('active');
    expect(getTransferTask('task-cancel-fail')?.cancelling).toBe(false);
    expect(notices.some((note) => note.includes('取消传输失败'))).toBe(true);
    expect(MockEventSource.instances[0]?.closed).toBe(false);
  });

  it('keeps air-drop cancelled terminal after xhr.abort (never flips to error)', async () => {
    const held: FakeXHR[] = [];
    FakeXHR.responder = (xhr) => {
      held.push(xhr);
    };
    renderNode(
      <ctx.Provider value={makeTestApp({ federation: makeFed() })}>
        <PeerMachineModal />
        <TransferDock />
      </ctx.Provider>
    );
    await flush(4);
    const card = document.querySelector('[data-machine-id="mch_remote"]')!;
    act(() => {
      flushSync(() => card.dispatchEvent(dragEvent('drop', [makeFile('abort.pdf', 'application/pdf', 5)])));
    });
    await flush(10);
    expect(held).toHaveLength(1);
    const task = getTransferSnapshot().find((entry) => entry.kind === 'airdrop')!;
    expect(task.status).toBe('active');
    click(container.querySelector('button[aria-label="取消传输 abort.pdf"]'));
    await flush(12);
    expect(held[0].aborted).toBe(true);
    expect(getTransferTask(task.id)?.status).toBe('cancelled');
    expect(container.querySelector('.transferDock')?.textContent).toContain('已取消');
    expect(container.querySelector('.transferDock')?.textContent).not.toContain('传输失败');
  });
});

describe('I2 R3 regression — config retry, upload handoff, cancel reconcile & attribution isolation', () => {
  it('re-executes /chats/new settings PUT on retry and never posts inputs until settings succeed once', async () => {
    let chatCreates = 0;
    let settingsPuts = 0;
    let inputPosts = 0;
    const calls = stubFetch((url, method) => {
      if (url.includes('/auth-status')) {
        return jsonResponse({
          ok: true,
          data: {
            models: [
              { providerId: 'p', modelId: 'm1', displayName: 'M1', efforts: [] },
              { providerId: 'p', modelId: 'm2', displayName: 'M2', efforts: [] }
            ]
          }
        });
      }
      if (url === '/api/chats' && method === 'POST') {
        chatCreates += 1;
        return jsonResponse({ ok: true, data: { chatId: 'c-new', revision: 1 } }, 201);
      }
      if (url === '/api/chats/c-new/settings' && method === 'PUT') {
        settingsPuts += 1;
        if (settingsPuts <= 2) {
          return jsonResponse({ error: 'internal_error', message: 'settings write failed' }, 500);
        }
        return jsonResponse({ ok: true, data: { chatId: 'c-new', revision: 2 } });
      }
      if (url === '/api/chats/c-new/inputs' && method === 'POST') {
        inputPosts += 1;
        return jsonResponse({ ok: true, data: { inputId: 'in-new', status: 'queued' } }, 202);
      }
      return undefined;
    });
    const app = makeTestApp({ current: undefined });
    renderComposer(app, { draft: '请用新模型', dir: '/repo/project' });
    await flush(10);
    click(container.querySelector('button[aria-label="选择模型"]'));
    const popup = document.body.querySelector('.popup')!;
    const m2 = [...popup.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      (button.textContent || '').includes('M2')
    )!;
    expect(m2).toBeTruthy();
    click(m2);
    await flush(6);

    click(container.querySelector('button[aria-label="发送"]'));
    await flush(20);
    expect(chatCreates).toBe(1);
    expect(settingsPuts).toBe(1);
    expect(inputPosts).toBe(0);

    click(container.querySelector('button[aria-label="发送"]'));
    await flush(20);
    expect(chatCreates).toBe(1);
    expect(settingsPuts).toBe(2);
    expect(inputPosts).toBe(0);

    click(container.querySelector('button[aria-label="发送"]'));
    await flush(30);
    expect(chatCreates).toBe(1);
    expect(settingsPuts).toBe(3);
    expect(inputPosts).toBe(1);
    const puts = calls.filter(
      (call) => call.url === '/api/chats/c-new/settings' && call.method === 'PUT'
    );
    expect(puts.every((call) => call.body.expectedRevision === 1)).toBe(true);
    expect(puts.every((call) => call.body.model?.modelId === 'm2')).toBe(true);
    const inputs = calls.filter(
      (call) => call.url === '/api/chats/c-new/inputs' && call.method === 'POST'
    );
    expect(inputs).toHaveLength(1);
    expect(inputs[0].body.text).toBe('请用新模型');
    expect(app.go).toHaveBeenCalledWith('chats/c-new');
  });

  it('applies switched role and model to the reused /chats/new chat before retrying uploads and inputs', async () => {
    let xhrIndex = 0;
    FakeXHR.responder = (xhr) => {
      xhrIndex += 1;
      if (xhrIndex === 1) {
        xhr.respond(201, { data: uploadResponseFor('first.txt', { filename: 'first.txt', sizeBytes: 16 }) });
        return;
      }
      if (xhrIndex === 2) {
        xhr.respond(500, { error: 'upload_failed', message: 'upload broke' });
        return;
      }
      xhr.respond(201, { data: uploadResponseFor('second.txt', { filename: 'second.txt', sizeBytes: 18 }) });
    };
    let chatCreates = 0;
    const calls = stubFetch((url, method) => {
      if (url.includes('/auth-status')) {
        return jsonResponse({
          ok: true,
          data: {
            models: [
              { providerId: 'p', modelId: 'm1', displayName: 'M1', efforts: [] },
              { providerId: 'p', modelId: 'm2', displayName: 'M2', efforts: [] }
            ]
          }
        });
      }
      if (url === '/api/chats' && method === 'POST') {
        chatCreates += 1;
        return jsonResponse({ ok: true, data: { chatId: 'c-new', revision: 1 } }, 201);
      }
      if (url === '/api/chats/c-new' && method === 'GET') {
        return jsonResponse({
          ok: true,
          data: { chatId: 'c-new', revision: 5, roleId: 'r1', settings: {} }
        });
      }
      if (url === '/api/chats/c-new/role' && method === 'POST') {
        return jsonResponse({
          ok: true,
          data: { chatId: 'c-new', revision: 6, roleId: 'r2', settings: {} }
        });
      }
      if (url === '/api/chats/c-new/settings' && method === 'PUT') {
        return jsonResponse({ ok: true, data: { chatId: 'c-new', revision: 7 } });
      }
      if (url === '/api/chats/c-new/inputs' && method === 'POST') {
        return jsonResponse({ ok: true, data: { inputId: 'in-new', status: 'queued' } }, 202);
      }
      return undefined;
    });
    const app = makeTestApp({
      current: undefined,
      roles: [
        { roleId: 'r1', name: '助手甲', runtimeConfigId: 'rc1', resources: [] },
        { roleId: 'r2', name: '助手乙', runtimeConfigId: 'rc2', resources: [] }
      ],
      configs: [
        { runtimeConfigId: 'rc1', runtimeId: 'rt1', model: { providerId: 'p', modelId: 'm1' } },
        { runtimeConfigId: 'rc2', runtimeId: 'rt1', model: { providerId: 'p', modelId: 'm2' } }
      ],
      seed: { roleId: 'r1' }
    });
    renderComposer(app, { draft: '重试发送', dir: '/repo/project' });
    await flush(10);
    selectFiles(container.querySelector('input[aria-label="选择文档或大文件"]'), [
      makeFile('first.txt', 'text/plain', 16),
      makeFile('second.txt', 'text/plain', 18)
    ]);
    click(container.querySelector('button[aria-label="发送"]'));
    await flush(60);
    expect(chatCreates).toBe(1);
    expect(calls.some((call) => call.url === '/api/chats/c-new/inputs')).toBe(false);

    click(container.querySelector('button[aria-label="切换智能体"]'));
    const roleOption = [...document.querySelectorAll<HTMLButtonElement>('.popup button[role="option"]')].find(
      (button) => (button.textContent || '').includes('助手乙')
    )!;
    expect(roleOption).toBeTruthy();
    click(roleOption);
    await flush(6);
    click(container.querySelector('button[aria-label="选择模型"]'));
    const m2 = [...document.querySelectorAll<HTMLButtonElement>('.popup button')].find((button) =>
      (button.textContent || '').includes('M2')
    )!;
    expect(m2).toBeTruthy();
    click(m2);
    await flush(6);

    click(container.querySelector('button[aria-label="发送"]'));
    await flush(80);
    expect(chatCreates).toBe(1);
    const roleCalls = calls.filter(
      (call) => call.url === '/api/chats/c-new/role' && call.method === 'POST'
    );
    expect(roleCalls).toHaveLength(1);
    expect(roleCalls[0].body).toMatchObject({ roleId: 'r2', expectedRevision: 5 });
    const settingsCalls = calls.filter(
      (call) => call.url === '/api/chats/c-new/settings' && call.method === 'PUT'
    );
    expect(settingsCalls).toHaveLength(1);
    expect(settingsCalls[0].body).toMatchObject({
      expectedRevision: 6,
      model: { providerId: 'p', modelId: 'm2' }
    });
    const inputs = calls.filter(
      (call) => call.url === '/api/chats/c-new/inputs' && call.method === 'POST'
    );
    expect(inputs).toHaveLength(1);
    expect(inputs[0].body.text).toContain('first.txt');
    expect(inputs[0].body.text).toContain('second.txt');
    expect(FakeXHR.instances).toHaveLength(3);
    expect(app.go).toHaveBeenCalledWith('chats/c-new');
  });

  it('preserves files added mid-send across /chats/new -> /chats/:chatId remount without revoking their preview URL', async () => {
    const held: FakeXHR[] = [];
    FakeXHR.plans.push((xhr) => held.push(xhr));
    FakeXHR.responder = (xhr) => {
      const filename = decodeURIComponent(xhr.headers['X-Filename'] || 'file.bin');
      xhr.respond(201, {
        data: uploadResponseFor(filename, {
          filename,
          kind: 'image',
          mimeType: 'image/png',
          sizeBytes: 16
        })
      });
    };
    const calls = stubFetch((url, method) => {
      if (url === '/api/chats' && method === 'POST') {
        return jsonResponse({ ok: true, data: { chatId: 'c-new', revision: 1 } }, 201);
      }
      if (url === '/api/chats/c-new/inputs' && method === 'POST') {
        return jsonResponse({ ok: true, data: { inputId: 'in-new', status: 'queued' } }, 202);
      }
      return undefined;
    });
    const firstApp = makeTestApp({ current: undefined });
    renderComposer(firstApp, { draft: '先发第一张', dir: '/repo/project' });
    await flush(6);
    selectFiles(container.querySelector('input[aria-label="拍照或选择图片"]'), [
      makeFile('first.png', 'image/png', 16)
    ]);
    click(container.querySelector('button[aria-label="发送"]'));
    await flush(8);
    expect(held).toHaveLength(1);
    selectFiles(container.querySelector('input[aria-label="拍照或选择图片"]'), [
      makeFile('second.png', 'image/png', 16)
    ]);
    expect(container.querySelectorAll('.peerUploadCard')).toHaveLength(2);
    act(() => {
      held[0].respond(201, {
        data: uploadResponseFor('first.png', {
          filename: 'first.png',
          kind: 'image',
          mimeType: 'image/png',
          sizeBytes: 16
        })
      });
    });
    await flush(60);
    expect(firstApp.go).toHaveBeenCalledWith('chats/c-new');
    const inputs = calls.filter(
      (call) => call.url === '/api/chats/c-new/inputs' && call.method === 'POST'
    );
    expect(inputs).toHaveLength(1);
    expect((URL as any).revokeObjectURL).toHaveBeenCalledWith('blob:preview-first.png');
    expect((URL as any).revokeObjectURL).not.toHaveBeenCalledWith('blob:preview-second.png');

    const nextApp = makeTestApp({
      current: {
        chatId: 'c-new',
        title: '新会话',
        roleId: 'r1',
        revision: 1,
        status: 'active',
        queuePaused: false,
        settings: {},
        directory: '/repo/project'
      }
    });
    renderComposer(nextApp, { key: 'c-new', draft: '', dir: '/repo/project' });
    await flush(8);
    const cards = container.querySelectorAll('.peerUploadCard');
    expect(cards).toHaveLength(1);
    expect(cards[0].textContent).toContain('second.png');
    const thumb = cards[0].querySelector<HTMLImageElement>('img.peerUploadThumb');
    expect(thumb).not.toBeNull();
    expect(thumb!.getAttribute('src')).toBe('blob:preview-second.png');
    expect((URL as any).revokeObjectURL).not.toHaveBeenCalledWith('blob:preview-second.png');
  });

  it('cancel before jobId reconciles GET /jobs, binds the server job and applies the real cancelled state', async () => {
    const createdAt = new Date().toISOString();
    let jobsGets = 0;
    const calls = stubFetch((url, method, _body, init) => {
      if (url === '/api/peer-transfer/send' && method === 'POST') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      if (url === '/api/peer-transfer/jobs' && method === 'GET') {
        jobsGets += 1;
        if (jobsGets === 1) return jsonResponse({ ok: true, data: { jobs: [] } });
        return jsonResponse({
          ok: true,
          data: {
            jobs: [
              {
                jobId: 'job-reconcile-1',
                direction: 'send',
                targetMachineId: 'mch_remote',
                filename: 'report.pdf',
                sourceChatId: 'c1',
                sourcePath: 'report.pdf',
                createdAt,
                status: 'running',
                sizeBytes: 100,
                transferredBytes: 10,
                bytesPerSecond: 1024,
                routeUsed: 'overlay_p2p'
              }
            ]
          }
        });
      }
      if (url === '/api/peer-transfer/jobs/job-reconcile-1/cancel' && method === 'POST') {
        return jsonResponse({
          ok: true,
          data: {
            job: {
              jobId: 'job-reconcile-1',
              direction: 'send',
              targetMachineId: 'mch_remote',
              filename: 'report.pdf',
              sourceChatId: 'c1',
              sourcePath: 'report.pdf',
              createdAt,
              status: 'cancelled',
              sizeBytes: 100,
              transferredBytes: 10,
              bytesPerSecond: 0,
              routeUsed: 'overlay_p2p'
            }
          }
        });
      }
      return undefined;
    });
    renderNode(
      <ctx.Provider value={makeTestApp({ federation: makeFed() })}>
        <WorkspaceShareModal
          sourcePath="report.pdf"
          sourceChatId="c1"
          directory="/repo/project"
          close={vi.fn()}
        />
        <TransferDock />
      </ctx.Provider>
    );
    click(buttonExact(document.querySelector('.peerShareModal')!, '发送'));
    await flush(6);
    const task = getTransferSnapshot().find((entry) => entry.kind === 'send')!;
    expect(task.streamingStarted).toBe(true);
    click(container.querySelector('button[aria-label="取消传输 report.pdf"]'));
    expect(getTransferTask(task.id)?.status).toBe('active');
    expect(getTransferTask(task.id)?.cancelling).toBe(true);
    expect(getTransferTask(task.id)?.cancelRequested).toBe(true);
    await flush(30);
    expect(
      calls.some((call) => call.url === '/api/peer-transfer/jobs' && call.method === 'GET')
    ).toBe(true);
    expect(
      calls.some(
        (call) =>
          call.url === '/api/peer-transfer/jobs/job-reconcile-1/cancel' &&
          call.method === 'POST'
      )
    ).toBe(true);
    expect(getTransferTask(task.id)?.serverJobId).toBe('job-reconcile-1');
    expect(getTransferTask(task.id)?.status).toBe('cancelled');
    expect(getTransferTask(task.id)?.cancelling).toBe(false);
  });

  it('cancel before jobId lands the real server completed state instead of faking cancelled', async () => {
    const createdAt = new Date().toISOString();
    let jobsGets = 0;
    stubFetch((url, method, _body, init) => {
      if (url === '/api/peer-transfer/send' && method === 'POST') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      if (url === '/api/peer-transfer/jobs' && method === 'GET') {
        jobsGets += 1;
        if (jobsGets === 1) return jsonResponse({ ok: true, data: { jobs: [] } });
        return jsonResponse({
          ok: true,
          data: {
            jobs: [
              {
                jobId: 'job-reconcile-done',
                direction: 'send',
                targetMachineId: 'mch_remote',
                filename: 'report.pdf',
                sourceChatId: 'c1',
                sourcePath: 'report.pdf',
                createdAt,
                status: 'running',
                sizeBytes: 100,
                transferredBytes: 90,
                bytesPerSecond: 1024,
                routeUsed: 'overlay_p2p'
              }
            ]
          }
        });
      }
      if (url === '/api/peer-transfer/jobs/job-reconcile-done/cancel' && method === 'POST') {
        return jsonResponse({
          ok: true,
          data: {
            job: {
              jobId: 'job-reconcile-done',
              direction: 'send',
              targetMachineId: 'mch_remote',
              filename: 'report.pdf',
              sourceChatId: 'c1',
              sourcePath: 'report.pdf',
              createdAt,
              status: 'completed',
              sizeBytes: 100,
              transferredBytes: 100,
              bytesPerSecond: 0,
              routeUsed: 'overlay_p2p'
            }
          }
        });
      }
      return undefined;
    });
    renderNode(
      <ctx.Provider value={makeTestApp({ federation: makeFed() })}>
        <WorkspaceShareModal
          sourcePath="report.pdf"
          sourceChatId="c1"
          directory="/repo/project"
          close={vi.fn()}
        />
        <TransferDock />
      </ctx.Provider>
    );
    click(buttonExact(document.querySelector('.peerShareModal')!, '发送'));
    await flush(6);
    const task = getTransferSnapshot().find((entry) => entry.kind === 'send')!;
    click(container.querySelector('button[aria-label="取消传输 report.pdf"]'));
    await flush(30);
    expect(getTransferTask(task.id)?.serverJobId).toBe('job-reconcile-done');
    expect(getTransferTask(task.id)?.status).toBe('done');
    expect(getTransferTask(task.id)?.percent).toBe(100);
  });

  it('reports an honest unknown status when GET /jobs is unreachable during cancel reconciliation', async () => {
    let jobsGets = 0;
    const calls = stubFetch((url, method, _body, init) => {
      if (url === '/api/peer-transfer/send' && method === 'POST') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      if (url === '/api/peer-transfer/jobs' && method === 'GET') {
        jobsGets += 1;
        if (jobsGets === 1) return jsonResponse({ ok: true, data: { jobs: [] } });
        return jsonResponse({ error: 'internal_error', message: 'unreachable' }, 503);
      }
      return undefined;
    });
    renderNode(
      <ctx.Provider value={makeTestApp({ federation: makeFed() })}>
        <WorkspaceShareModal
          sourcePath="report.pdf"
          sourceChatId="c1"
          directory="/repo/project"
          close={vi.fn()}
        />
        <TransferDock />
      </ctx.Provider>
    );
    click(buttonExact(document.querySelector('.peerShareModal')!, '发送'));
    await flush(6);
    const task = getTransferSnapshot().find((entry) => entry.kind === 'send')!;
    click(container.querySelector('button[aria-label="取消传输 report.pdf"]'));
    expect(getTransferTask(task.id)?.status).toBe('active');
    expect(getTransferTask(task.id)?.cancelling).toBe(true);
    await flush(10);
    expect(jobsGets).toBe(2);
    expect(getTransferTask(task.id)?.status).not.toBe('cancelled');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await flush(10);
    expect(jobsGets).toBe(3);
    const final = getTransferTask(task.id)!;
    expect(final.status).toBe('error');
    expect(final.error).toBe('取消请求已发出，但未能确认服务端任务状态，请检查目标机器。');
    expect(
      notices.some((note) => note.includes('取消请求已发出，但未能确认服务端任务状态'))
    ).toBe(true);
    expect(
      calls.filter((call) => call.url === '/api/peer-transfer/jobs' && call.method === 'GET')
    ).toHaveLength(3);
  });

  it('never claims a historical same-name completed job for a new in-flight send on hidden->visible reconcile', async () => {
    const now = Date.now();
    const oldCreatedAt = new Date(now - 5 * 60_000).toISOString();
    let jobsGets = 0;
    let baselineServed = false;
    stubFetch((url, method) => {
      if (url === '/api/peer-transfer/jobs' && method === 'GET') {
        if (!baselineServed) {
          baselineServed = true;
          return jsonResponse({ ok: true, data: { jobs: [] } });
        }
        jobsGets += 1;
        return jsonResponse({
          ok: true,
          data: {
            jobs: [
              {
                jobId: 'job-old-done',
                direction: 'send',
                targetMachineId: 'mch_x',
                filename: 'report.pdf',
                sourceChatId: 'c1',
                sourcePath: 'report.pdf',
                createdAt: oldCreatedAt,
                status: 'completed',
                sizeBytes: 100,
                transferredBytes: 100
              }
            ]
          }
        });
      }
      return undefined;
    });
    renderNode(<TransferDock />);
    await ensureScopeBaselineBeforeSend('/api/');
    let taskId = '';
    act(() => {
      taskId = beginTransfer({
        id: 'task-r3-new',
        kind: 'send',
        name: 'report.pdf',
        sourceName: 'report.pdf',
        direction: 'send',
        targetMachineId: 'mch_x',
        targetLabel: '目标',
        scopePrefix: '/api/',
        sourceChatId: 'c1',
        sourcePath: 'report.pdf',
        startedAtMs: now,
        channel: 'auto'
      });
      markSendDispatched(taskId);
    });
    expect(MockEventSource.instances.filter((source) => !source.closed)).toHaveLength(1);
    visibilityValue = 'hidden';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    visibilityValue = 'visible';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await flush(16);
    expect(jobsGets).toBe(1);
    expect(getTransferTask(taskId)?.status).toBe('active');
    expect(getTransferTask(taskId)?.serverJobId).toBeUndefined();
    expect(getTransferTask(taskId)?.percent).toBe(0);
    expect(container.querySelector('.transferDock')?.textContent).not.toContain('已完成');
    const liveSource = MockEventSource.instances.find(
      (source) => !source.closed && source.url === '/api/peer-transfer/events'
    )!;
    expect(liveSource).toBeTruthy();
    act(() => {
      liveSource.emit('job.updated', {
        jobId: 'job-new',
        direction: 'send',
        targetMachineId: 'mch_x',
        filename: 'report.pdf',
        sourceChatId: 'c1',
        sourcePath: 'report.pdf',
        createdAt: new Date().toISOString(),
        status: 'running',
        sizeBytes: 100,
        transferredBytes: 25,
        routeUsed: 'overlay_p2p'
      });
    });
    expect(getTransferTask(taskId)?.serverJobId).toBe('job-new');
    expect(getTransferTask(taskId)?.status).toBe('active');
    expect(getTransferTask(taskId)?.percent).toBe(25);
  });

  it('isolates same-name send attribution across scopePrefix and sourcePath for SSE and GET /jobs reconcile', async () => {
    const now = Date.now();
    const recent = new Date().toISOString();
    let apiJobs = 0;
    let remoteJobs = 0;
    let baselinePhase = true;
    stubFetch((url, method) => {
      if (url === '/api/peer-transfer/jobs' && method === 'GET') {
        if (baselinePhase) return jsonResponse({ ok: true, data: { jobs: [] } });
        apiJobs += 1;
        return jsonResponse({
          ok: true,
          data: {
            jobs: [
              {
                jobId: 'job-a',
                direction: 'send',
                targetMachineId: 'mch_x',
                filename: 'report.pdf',
                sourceChatId: 'c1',
                sourcePath: 'report.pdf',
                createdAt: recent,
                status: 'running',
                sizeBytes: 100,
                transferredBytes: 40,
                bytesPerSecond: 1024,
                routeUsed: 'lan_p2p'
              }
            ]
          }
        });
      }
      if (url === '/api/m/mch_b/peer-transfer/jobs' && method === 'GET') {
        if (baselinePhase) return jsonResponse({ ok: true, data: { jobs: [] } });
        remoteJobs += 1;
        return jsonResponse({
          ok: true,
          data: {
            jobs: [
              {
                jobId: 'job-b',
                direction: 'send',
                targetMachineId: 'mch_x',
                filename: 'report.pdf',
                sourceChatId: 'c1',
                sourcePath: 'report.pdf',
                createdAt: recent,
                status: 'running',
                sizeBytes: 200,
                transferredBytes: 80,
                bytesPerSecond: 1024,
                routeUsed: 'overlay_p2p'
              }
            ]
          }
        });
      }
      return undefined;
    });
    renderNode(<TransferDock />);
    await ensureScopeBaselineBeforeSend('/api/');
    await ensureScopeBaselineBeforeSend('/api/m/mch_b/');
    baselinePhase = false;
    let idA = '';
    let idB = '';
    let idC = '';
    act(() => {
      idA = beginTransfer({
        id: 'task-A',
        kind: 'send',
        name: 'report.pdf',
        sourceName: 'report.pdf',
        direction: 'send',
        targetMachineId: 'mch_x',
        targetLabel: '目标',
        scopePrefix: '/api/',
        sourceChatId: 'c1',
        sourcePath: 'report.pdf',
        startedAtMs: now,
        channel: 'auto'
      });
      idB = beginTransfer({
        id: 'task-B',
        kind: 'send',
        name: 'report.pdf',
        sourceName: 'report.pdf',
        direction: 'send',
        targetMachineId: 'mch_x',
        targetLabel: '目标',
        scopePrefix: '/api/m/mch_b/',
        sourceChatId: 'c1',
        sourcePath: 'report.pdf',
        startedAtMs: now,
        channel: 'auto'
      });
      idC = beginTransfer({
        id: 'task-C',
        kind: 'send',
        name: 'report.pdf',
        sourceName: 'report.pdf',
        direction: 'send',
        targetMachineId: 'mch_x',
        targetLabel: '目标',
        scopePrefix: '/api/',
        sourceChatId: 'c1',
        sourcePath: 'other/report.pdf',
        startedAtMs: now,
        channel: 'auto'
      });
      markSendDispatched(idA);
      markSendDispatched(idB);
      markSendDispatched(idC);
    });
    const apiSource = MockEventSource.instances.find(
      (source) => source.url === '/api/peer-transfer/events'
    )!;
    const remoteSource = MockEventSource.instances.find(
      (source) => source.url === '/api/m/mch_b/peer-transfer/events'
    )!;
    expect(apiSource).toBeTruthy();
    expect(remoteSource).toBeTruthy();
    act(() => {
      apiSource.emit('job.updated', {
        jobId: 'job-c',
        direction: 'send',
        targetMachineId: 'mch_x',
        filename: 'report.pdf',
        sourceChatId: 'c1',
        sourcePath: 'other/report.pdf',
        createdAt: recent,
        status: 'running',
        sizeBytes: 300,
        transferredBytes: 30,
        routeUsed: 'lan_p2p'
      });
    });
    expect(getTransferTask(idC)?.serverJobId).toBe('job-c');
    expect(getTransferTask(idA)?.serverJobId).toBeUndefined();
    expect(getTransferTask(idB)?.serverJobId).toBeUndefined();
    visibilityValue = 'hidden';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    visibilityValue = 'visible';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await flush(20);
    expect(apiJobs).toBe(1);
    expect(remoteJobs).toBe(1);
    expect(getTransferTask(idA)?.serverJobId).toBe('job-a');
    expect(getTransferTask(idA)?.status).toBe('active');
    expect(getTransferTask(idA)?.percent).toBe(40);
    expect(getTransferTask(idB)?.serverJobId).toBe('job-b');
    expect(getTransferTask(idB)?.status).toBe('active');
    expect(getTransferTask(idB)?.percent).toBe(40);
    expect(getTransferTask(idC)?.serverJobId).toBe('job-c');
    expect(getTransferTask(idC)?.status).toBe('active');
  });

  it('CR05: cancelling preflight B never binds or cancels running A when same-source same-path A and B are ambiguous', async () => {
    const recent = new Date().toISOString();
    let jobsGets = 0;
    let baselineServed = false;
    const calls = stubFetch((url, method) => {
      if (url === '/api/peer-transfer/jobs' && method === 'GET') {
        if (!baselineServed) {
          baselineServed = true;
          return jsonResponse({ ok: true, data: { jobs: [] } });
        }
        jobsGets += 1;
        return jsonResponse({
          ok: true,
          data: {
            jobs: [
              {
                jobId: 'job-A',
                direction: 'send',
                targetMachineId: 'mch_x',
                filename: 'report.pdf',
                sourceChatId: 'c1',
                sourcePath: 'report.pdf',
                createdAt: recent,
                status: 'running',
                sizeBytes: 100,
                transferredBytes: 40,
                bytesPerSecond: 1024,
                routeUsed: 'lan_p2p'
              }
            ]
          }
        });
      }
      return undefined;
    });
    renderNode(<TransferDock />);
    await ensureScopeBaselineBeforeSend('/api/');
    let idA = '';
    let idB = '';
    act(() => {
      idA = beginTransfer({
        id: 'task-cr05-A',
        kind: 'send',
        name: 'report.pdf',
        sourceName: 'report.pdf',
        direction: 'send',
        targetMachineId: 'mch_x',
        targetLabel: '目标',
        scopePrefix: '/api/',
        sourceChatId: 'c1',
        sourcePath: 'report.pdf',
        startedAtMs: Date.now(),
        channel: 'auto'
      });
      idB = beginTransfer({
        id: 'task-cr05-B',
        kind: 'send',
        name: 'report.pdf',
        sourceName: 'report.pdf',
        direction: 'send',
        targetMachineId: 'mch_x',
        targetLabel: '目标',
        scopePrefix: '/api/',
        sourceChatId: 'c1',
        sourcePath: 'report.pdf',
        startedAtMs: Date.now(),
        channel: 'auto'
      });
      markSendDispatched(idA);
      markSendDispatched(idB);
    });
    act(() => {
      cancelTransfer(idB);
    });
    expect(getTransferTask(idB)?.status).toBe('active');
    expect(getTransferTask(idB)?.cancelling).toBe(true);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await flush(8);
    expect(jobsGets).toBe(2);
    expect(calls.some((call) => call.url.includes('/jobs/job-A/cancel'))).toBe(false);
    expect(getTransferTask(idA)?.status).toBe('active');
    expect(getTransferTask(idA)?.serverJobId).toBeUndefined();
    expect(getTransferTask(idA)?.cancelling).not.toBe(true);
    const taskB = getTransferTask(idB)!;
    expect(taskB.status).toBe('error');
    expect(taskB.error).toBe('取消请求已发出，但未能确认服务端任务状态，请检查目标机器。');
    expect(taskB.serverJobId).toBeUndefined();
  });

  it('CR05: a just-finished same-name completed record 1s earlier never claims a new preflight task on first hidden->visible reconcile', async () => {
    const now = Date.now();
    const oneSecondAgo = new Date(now - 1000).toISOString();
    let jobsGets = 0;
    let baselineServed = false;
    stubFetch((url, method) => {
      if (url === '/api/peer-transfer/jobs' && method === 'GET') {
        if (!baselineServed) {
          baselineServed = true;
          return jsonResponse({ ok: true, data: { jobs: [] } });
        }
        jobsGets += 1;
        return jsonResponse({
          ok: true,
          data: {
            jobs: [
              {
                jobId: 'job-old-1s',
                direction: 'send',
                targetMachineId: 'mch_x',
                filename: 'report.pdf',
                sourceChatId: 'c1',
                sourcePath: 'report.pdf',
                createdAt: oneSecondAgo,
                status: 'completed',
                sizeBytes: 100,
                transferredBytes: 100
              }
            ]
          }
        });
      }
      return undefined;
    });
    renderNode(<TransferDock />);
    await ensureScopeBaselineBeforeSend('/api/');
    let taskId = '';
    act(() => {
      taskId = beginTransfer({
        id: 'task-new-preflight',
        kind: 'send',
        name: 'report.pdf',
        sourceName: 'report.pdf',
        direction: 'send',
        targetMachineId: 'mch_x',
        targetLabel: '目标',
        scopePrefix: '/api/',
        sourceChatId: 'c1',
        sourcePath: 'report.pdf',
        startedAtMs: now,
        channel: 'auto'
      });
      markSendDispatched(taskId);
    });
    visibilityValue = 'hidden';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    visibilityValue = 'visible';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await flush(20);
    expect(jobsGets).toBe(1);
    expect(getTransferTask(taskId)?.status).toBe('active');
    expect(getTransferTask(taskId)?.serverJobId).toBeUndefined();
    expect(getTransferTask(taskId)?.percent).toBe(0);
    expect(container.querySelector('.transferDock')?.textContent).not.toContain('已完成');
    const liveSource = MockEventSource.instances.find(
      (source) => !source.closed && source.url === '/api/peer-transfer/events'
    )!;
    expect(liveSource).toBeTruthy();
    act(() => {
      liveSource.emit('job.updated', {
        jobId: 'job-fresh',
        direction: 'send',
        targetMachineId: 'mch_x',
        filename: 'report.pdf',
        sourceChatId: 'c1',
        sourcePath: 'report.pdf',
        createdAt: new Date().toISOString(),
        status: 'running',
        sizeBytes: 100,
        transferredBytes: 20,
        routeUsed: 'overlay_p2p'
      });
    });
    expect(getTransferTask(taskId)?.serverJobId).toBe('job-fresh');
    expect(getTransferTask(taskId)?.status).toBe('active');
  });

  it('CR04: mobile clock 5s fast still binds and cancels a unique running job from GET /jobs', async () => {
    const realBase = Date.now();
    const serverCreatedAt = new Date(realBase).toISOString();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(realBase + 5000);
    let jobsGets = 0;
    const calls = stubFetch((url, method, _body, init) => {
      if (url === '/api/peer-transfer/send' && method === 'POST') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      if (url === '/api/peer-transfer/jobs' && method === 'GET') {
        jobsGets += 1;
        if (jobsGets === 1) return jsonResponse({ ok: true, data: { jobs: [] } });
        return jsonResponse({
          ok: true,
          data: {
            jobs: [
              {
                jobId: 'job-skew',
                direction: 'send',
                targetMachineId: 'mch_remote',
                filename: 'report.pdf',
                sourceChatId: 'c1',
                sourcePath: 'report.pdf',
                createdAt: serverCreatedAt,
                status: 'running',
                sizeBytes: 100,
                transferredBytes: 10,
                bytesPerSecond: 1024,
                routeUsed: 'overlay_p2p'
              }
            ]
          }
        });
      }
      if (url === '/api/peer-transfer/jobs/job-skew/cancel' && method === 'POST') {
        return jsonResponse({
          ok: true,
          data: {
            job: {
              jobId: 'job-skew',
              direction: 'send',
              targetMachineId: 'mch_remote',
              filename: 'report.pdf',
              sourceChatId: 'c1',
              sourcePath: 'report.pdf',
              createdAt: serverCreatedAt,
              status: 'cancelled',
              sizeBytes: 100,
              transferredBytes: 10,
              bytesPerSecond: 0,
              routeUsed: 'overlay_p2p'
            }
          }
        });
      }
      return undefined;
    });
    renderNode(
      <ctx.Provider value={makeTestApp({ federation: makeFed() })}>
        <WorkspaceShareModal
          sourcePath="report.pdf"
          sourceChatId="c1"
          directory="/repo/project"
          close={vi.fn()}
        />
        <TransferDock />
      </ctx.Provider>
    );
    click(buttonExact(document.querySelector('.peerShareModal')!, '发送'));
    await flush(6);
    const task = getTransferSnapshot().find((entry) => entry.kind === 'send')!;
    expect(task.startedAtMs).toBe(realBase + 5000);
    click(container.querySelector('button[aria-label="取消传输 report.pdf"]'));
    await flush(30);
    expect(jobsGets).toBe(2);
    expect(
      calls.some(
        (call) => call.url === '/api/peer-transfer/jobs/job-skew/cancel' && call.method === 'POST'
      )
    ).toBe(true);
    expect(getTransferTask(task.id)?.serverJobId).toBe('job-skew');
    expect(getTransferTask(task.id)?.status).toBe('cancelled');
    nowSpy.mockRestore();
  });

  it('CR04: two empty GETs land honest unconfirmed warning and a late unique SSE job still auto-cancels within TTL', async () => {
    let jobsGets = 0;
    let cancelPosts = 0;
    const calls = stubFetch((url, method, _body, init) => {
      if (url === '/api/peer-transfer/send' && method === 'POST') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      if (url === '/api/peer-transfer/jobs' && method === 'GET') {
        jobsGets += 1;
        return jsonResponse({ ok: true, data: { jobs: [] } });
      }
      if (url === '/api/peer-transfer/jobs/job-late/cancel' && method === 'POST') {
        cancelPosts += 1;
        return jsonResponse({
          ok: true,
          data: {
            job: {
              jobId: 'job-late',
              direction: 'send',
              targetMachineId: 'mch_remote',
              filename: 'report.pdf',
              sourceChatId: 'c1',
              sourcePath: 'report.pdf',
              createdAt: new Date().toISOString(),
              status: 'cancelled',
              sizeBytes: 100,
              transferredBytes: 0,
              bytesPerSecond: 0,
              routeUsed: 'overlay_p2p'
            }
          }
        });
      }
      return undefined;
    });
    renderNode(
      <ctx.Provider value={makeTestApp({ federation: makeFed() })}>
        <WorkspaceShareModal
          sourcePath="report.pdf"
          sourceChatId="c1"
          directory="/repo/project"
          close={vi.fn()}
        />
        <TransferDock />
      </ctx.Provider>
    );
    click(buttonExact(document.querySelector('.peerShareModal')!, '发送'));
    await flush(6);
    const task = getTransferSnapshot().find((entry) => entry.kind === 'send')!;
    click(container.querySelector('button[aria-label="取消传输 report.pdf"]'));
    expect(getTransferTask(task.id)?.status).toBe('active');
    expect(getTransferTask(task.id)?.cancelling).toBe(true);
    await flush(10);
    expect(jobsGets).toBe(2);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await flush(8);
    expect(jobsGets).toBe(3);
    const warned = getTransferTask(task.id)!;
    expect(warned.status).toBe('error');
    expect(warned.error).toBe('取消请求已发出，但未能确认服务端任务状态，请检查目标机器。');
    expect(warned.status).not.toBe('cancelled');
    expect(
      notices.some((note) => note.includes('取消请求已发出，但未能确认服务端任务状态'))
    ).toBe(true);
    expect(cancelPosts).toBe(0);
    const liveSource = MockEventSource.instances.filter(
      (source) => !source.closed && source.url === '/api/peer-transfer/events'
    ).at(-1)!;
    expect(liveSource).toBeTruthy();
    act(() => {
      liveSource.emit('job.updated', {
        jobId: 'job-late',
        direction: 'send',
        targetMachineId: 'mch_remote',
        filename: 'report.pdf',
        sourceChatId: 'c1',
        sourcePath: 'report.pdf',
        createdAt: new Date().toISOString(),
        status: 'running',
        sizeBytes: 100,
        transferredBytes: 10,
        bytesPerSecond: 1024,
        routeUsed: 'overlay_p2p'
      });
    });
    await flush(30);
    expect(cancelPosts).toBe(1);
    expect(
      calls.some(
        (call) => call.url === '/api/peer-transfer/jobs/job-late/cancel' && call.method === 'POST'
      )
    ).toBe(true);
    const after = getTransferTask(task.id)!;
    expect(after.serverJobId).toBe('job-late');
    expect(after.status).toBe('cancelled');
  });

  it('CR09: a terminal SSE state before POST /send returns still closes the share modal once', async () => {
    vi.useFakeTimers();
    const createdAt = new Date().toISOString();
    let sendSignal: AbortSignal | undefined;
    stubFetch((url, method, _body, init) => {
      if (url === '/api/peer-transfer/jobs' && method === 'GET') {
        return jsonResponse({ ok: true, data: { jobs: [] } });
      }
      if (url === '/api/peer-transfer/send' && method === 'POST') {
        sendSignal = init?.signal || undefined;
        return new Promise<Response>((resolve) => {
          window.setTimeout(() => {
            resolve(
              jsonResponse(
                {
                  ok: true,
                  data: {
                    job: {
                      jobId: 'job-quick',
                      direction: 'send',
                      targetMachineId: 'mch_remote',
                      filename: 'report.pdf',
                      sourceChatId: 'c1',
                      sourcePath: 'report.pdf',
                      createdAt,
                      status: 'completed',
                      sizeBytes: 100,
                      transferredBytes: 100,
                      bytesPerSecond: 0,
                      routeUsed: 'overlay_p2p'
                    }
                  }
                },
                201
              )
            );
          }, 230);
        });
      }
      return undefined;
    });
    const close = vi.fn();
    renderNode(
      <ctx.Provider value={makeTestApp({ federation: makeFed() })}>
        <WorkspaceShareModal
          sourcePath="report.pdf"
          sourceChatId="c1"
          directory="/repo/project"
          close={close}
        />
        <TransferDock />
      </ctx.Provider>
    );
    click(buttonExact(document.querySelector('.peerShareModal')!, '发送'));
    await flush(6);
    expect(sendSignal).toBeDefined();
    const task = getTransferSnapshot().find((entry) => entry.kind === 'send')!;
    const liveSource = MockEventSource.instances.filter(
      (source) => !source.closed && source.url === '/api/peer-transfer/events'
    ).at(-1)!;
    expect(liveSource).toBeTruthy();
    act(() => {
      liveSource.emit('job.updated', {
        jobId: 'job-quick',
        direction: 'send',
        targetMachineId: 'mch_remote',
        filename: 'report.pdf',
        sourceChatId: 'c1',
        sourcePath: 'report.pdf',
        createdAt,
        status: 'preparing',
        sizeBytes: 100,
        transferredBytes: 0,
        bytesPerSecond: 0,
        routeUsed: 'overlay_p2p'
      });
    });
    expect(getTransferTask(task.id)?.serverJobId).toBe('job-quick');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(210);
    });
    act(() => {
      liveSource.emit('job.updated', {
        jobId: 'job-quick',
        direction: 'send',
        targetMachineId: 'mch_remote',
        filename: 'report.pdf',
        sourceChatId: 'c1',
        sourcePath: 'report.pdf',
        createdAt,
        status: 'completed',
        sizeBytes: 100,
        transferredBytes: 100,
        bytesPerSecond: 0,
        routeUsed: 'overlay_p2p'
      });
    });
    expect(getTransferTask(task.id)?.status).toBe('done');
    expect(close).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    await flush(10);
    expect(close).toHaveBeenCalledTimes(1);
    expect(getTransferTask(task.id)?.status).toBe('done');
    expect(document.querySelector('.peerShareModal')?.textContent).not.toContain('发送中…');
    vi.useRealTimers();
  });

  it('keeps mobile dock below the drawer header and modal placeholders at AA contrast in both themes', () => {
    const peerCss = parse(readFileSync(join(import.meta.dirname, '..', 'panels', 'peer-share', 'peer-share.css'), 'utf8'));
    let dockValues: Record<string, string> = {};
    peerCss.walkAtRules('media', (rule) => {
      if (rule.params.replace(/\s+/g, '') !== '(max-width:800px)') return;
      rule.walkRules((inner) => {
        if (!inner.selectors.some((selector) => selector.trim() === '.peerTransferDock')) return;
        inner.walkDecls((decl) => {
          dockValues[decl.prop] = decl.value.replace(/\s+/g, ' ').trim();
        });
      });
    });
    expect(dockValues).toMatchObject({
      top: '60px',
      left: '8px',
      right: '8px',
      bottom: 'auto',
      'max-height': '248px'
    });
    expect(parseInt(dockValues.top!, 10)).toBeGreaterThanOrEqual(57);

    let placeholderColor = '';
    let placeholderOpacity = '';
    let hasPeerModalPlaceholder = false;
    let hasPeerSharePlaceholder = false;
    peerCss.walkRules((rule) => {
      const selectors = rule.selectors.map((selector) => selector.replace(/\s+/g, ' ').trim());
      if (selectors.includes('.peerModal input::placeholder')) hasPeerModalPlaceholder = true;
      if (selectors.includes('.peerShareModal input::placeholder')) hasPeerSharePlaceholder = true;
      if (!selectors.includes('.peerModal input::placeholder')) return;
      rule.walkDecls((decl) => {
        if (decl.prop === 'color') placeholderColor = decl.value.trim();
        if (decl.prop === 'opacity') placeholderOpacity = decl.value.trim();
      });
    });
    expect(hasPeerModalPlaceholder).toBe(true);
    expect(hasPeerSharePlaceholder).toBe(true);
    expect(placeholderColor).toBe('var(--sub)');
    expect(placeholderOpacity).toBe('1');

    const styleCss = parse(readFileSync(join(import.meta.dirname, '..', 'shared', 'style.css'), 'utf8'));
    const tokens: Record<'light' | 'dark', Record<string, string>> = { light: {}, dark: {} };
    styleCss.walkRules((rule) => {
      const selectors = rule.selectors.map((selector) => selector.trim());
      if (selectors.includes(':root')) {
        rule.walkDecls((decl) => {
          if (decl.prop === '--sub' || decl.prop === '--panel') {
            tokens.light[decl.prop] = decl.value.trim();
          }
        });
      }
      if (selectors.includes('.dark')) {
        rule.walkDecls((decl) => {
          if (decl.prop === '--sub' || decl.prop === '--panel') {
            tokens.dark[decl.prop] = decl.value.trim();
          }
        });
      }
    });
    const expandHex = (hex: string) => {
      const clean = hex.replace('#', '');
      return '#' + (clean.length === 3 ? [...clean].map((c) => c + c).join('') : clean);
    };
    expect(contrastRatio(expandHex(tokens.light['--sub']!), expandHex(tokens.light['--panel']!))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(expandHex(tokens.dark['--sub']!), expandHex(tokens.dark['--panel']!))).toBeGreaterThanOrEqual(4.5);
  });
});

describe('I2 MAINLINE R2 regression — sticky ambiguity & pre-send baseline', () => {
  it('CR05: after two GET snapshots [A, B] mark ambiguity, a single A SSE progress frame never binds or cancels A and B stays honest warning', async () => {
    const recent = new Date().toISOString();
    let jobsGets = 0;
    const cancelPosts: string[] = [];
    stubFetch((url, method, _body, init) => {
      if (url === '/api/peer-transfer/send' && method === 'POST') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      if (url === '/api/peer-transfer/jobs' && method === 'GET') {
        jobsGets += 1;
        if (jobsGets === 1) return jsonResponse({ ok: true, data: { jobs: [] } });
        return jsonResponse({
          ok: true,
          data: {
            jobs: [
              {
                jobId: 'job-cross-A',
                direction: 'send',
                targetMachineId: 'mch_remote',
                filename: 'report.pdf',
                sourceChatId: 'c1',
                sourcePath: 'report.pdf',
                createdAt: recent,
                status: 'running',
                sizeBytes: 100,
                transferredBytes: 10,
                bytesPerSecond: 1024,
                routeUsed: 'overlay_p2p'
              },
              {
                jobId: 'job-local-B',
                direction: 'send',
                targetMachineId: 'mch_remote',
                filename: 'report.pdf',
                sourceChatId: 'c1',
                sourcePath: 'report.pdf',
                createdAt: recent,
                status: 'running',
                sizeBytes: 100,
                transferredBytes: 20,
                bytesPerSecond: 1024,
                routeUsed: 'overlay_p2p'
              }
            ]
          }
        });
      }
      if (url.includes('/api/peer-transfer/jobs/') && url.endsWith('/cancel') && method === 'POST') {
        cancelPosts.push(url);
        return jsonResponse({
          ok: true,
          data: {
            job: {
              jobId: url.includes('job-cross-A') ? 'job-cross-A' : 'job-local-B',
              direction: 'send',
              targetMachineId: 'mch_remote',
              filename: 'report.pdf',
              sourceChatId: 'c1',
              sourcePath: 'report.pdf',
              createdAt: recent,
              status: 'cancelled',
              sizeBytes: 100,
              transferredBytes: 20,
              bytesPerSecond: 0,
              routeUsed: 'overlay_p2p'
            }
          }
        });
      }
      return undefined;
    });
    renderNode(
      <ctx.Provider value={makeTestApp({ federation: makeFed() })}>
        <WorkspaceShareModal
          sourcePath="report.pdf"
          sourceChatId="c1"
          directory="/repo/project"
          close={vi.fn()}
        />
        <TransferDock />
      </ctx.Provider>
    );
    click(buttonExact(document.querySelector('.peerShareModal')!, '发送'));
    await flush(6);
    const task = getTransferSnapshot().find((entry) => entry.kind === 'send')!;
    expect(task.targetMachineId).toBe('mch_remote');
    expect(task.status).toBe('active');
    click(container.querySelector('button[aria-label="取消传输 report.pdf"]'));
    expect(getTransferTask(task.id)?.status).toBe('active');
    expect(getTransferTask(task.id)?.cancelling).toBe(true);
    await flush(10);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await flush(10);
    expect(jobsGets).toBe(3);
    const warned = getTransferTask(task.id)!;
    expect(warned.status).toBe('error');
    expect(warned.error).toBe('取消请求已发出，但未能确认服务端任务状态，请检查目标机器。');
    expect(warned.serverJobId).toBeUndefined();
    expect(cancelPosts).toHaveLength(0);
    const liveSource = MockEventSource.instances.filter(
      (source) => !source.closed && source.url === '/api/peer-transfer/events'
    ).at(-1)!;
    expect(liveSource).toBeTruthy();
    act(() => {
      liveSource.emit('job.updated', {
        jobId: 'job-cross-A',
        direction: 'send',
        targetMachineId: 'mch_remote',
        filename: 'report.pdf',
        sourceChatId: 'c1',
        sourcePath: 'report.pdf',
        createdAt: recent,
        status: 'running',
        sizeBytes: 100,
        transferredBytes: 60,
        bytesPerSecond: 1024 * 1024,
        routeUsed: 'overlay_p2p'
      });
      liveSource.emit('job.updated', {
        jobId: 'job-local-B',
        direction: 'send',
        targetMachineId: 'mch_remote',
        filename: 'report.pdf',
        sourceChatId: 'c1',
        sourcePath: 'report.pdf',
        createdAt: recent,
        status: 'running',
        sizeBytes: 100,
        transferredBytes: 70,
        bytesPerSecond: 1024 * 1024,
        routeUsed: 'overlay_p2p'
      });
    });
    await flush(30);
    expect(cancelPosts).toHaveLength(0);
    const after = getTransferTask(task.id)!;
    expect(after.status).toBe('error');
    expect(after.error).toBe('取消请求已发出，但未能确认服务端任务状态，请检查目标机器。');
    expect(after.serverJobId).toBeUndefined();
  });

  it('CR05: pre-send baseline excludes post-refresh old running A; late job_B binds uniquely and cancels only job_B', async () => {
    const recent = new Date().toISOString();
    let jobBExists = false;
    let jobsGets = 0;
    const cancelPosts: string[] = [];
    stubFetch((url, method, _body, init) => {
      if (url === '/api/peer-transfer/send' && method === 'POST') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      if (url === '/api/peer-transfer/jobs' && method === 'GET') {
        jobsGets += 1;
        const jobs: any[] = [
          {
            jobId: 'job-old-A',
            direction: 'send',
            targetMachineId: 'mch_remote',
            filename: 'report.pdf',
            sourceChatId: 'c1',
            sourcePath: 'report.pdf',
            createdAt: recent,
            status: 'running',
            sizeBytes: 100,
            transferredBytes: 25,
            bytesPerSecond: 1024,
            routeUsed: 'overlay_p2p'
          }
        ];
        if (jobBExists) {
          jobs.push({
            jobId: 'job-new-B',
            direction: 'send',
            targetMachineId: 'mch_remote',
            filename: 'report.pdf',
            sourceChatId: 'c1',
            sourcePath: 'report.pdf',
            createdAt: recent,
            status: 'running',
            sizeBytes: 100,
            transferredBytes: 10,
            bytesPerSecond: 1024,
            routeUsed: 'overlay_p2p'
          });
        }
        return jsonResponse({ ok: true, data: { jobs } });
      }
      if (url.includes('/api/peer-transfer/jobs/') && url.endsWith('/cancel') && method === 'POST') {
        cancelPosts.push(url);
        const jobId = url.includes('job-new-B') ? 'job-new-B' : 'job-old-A';
        return jsonResponse({
          ok: true,
          data: {
            job: {
              jobId,
              direction: 'send',
              targetMachineId: 'mch_remote',
              filename: 'report.pdf',
              sourceChatId: 'c1',
              sourcePath: 'report.pdf',
              createdAt: recent,
              status: 'cancelled',
              sizeBytes: 100,
              transferredBytes: 0,
              bytesPerSecond: 0,
              routeUsed: 'overlay_p2p'
            }
          }
        });
      }
      return undefined;
    });
    clearTransfers();
    renderNode(
      <ctx.Provider value={makeTestApp({ federation: makeFed() })}>
        <WorkspaceShareModal
          sourcePath="report.pdf"
          sourceChatId="c1"
          directory="/repo/project"
          close={vi.fn()}
        />
        <TransferDock />
      </ctx.Provider>
    );
    await flush(8);
    expect(jobsGets).toBeGreaterThanOrEqual(1);
    click(buttonExact(document.querySelector('.peerShareModal')!, '发送'));
    await flush(8);
    const task = getTransferSnapshot().find((entry) => entry.kind === 'send')!;
    expect(task.status).toBe('active');
    expect(task.serverJobId).toBeUndefined();
    visibilityValue = 'hidden';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    visibilityValue = 'visible';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await flush(12);
    expect(getTransferTask(task.id)?.status).toBe('active');
    expect(getTransferTask(task.id)?.serverJobId).toBeUndefined();
    click(container.querySelector('button[aria-label="取消传输 report.pdf"]'));
    await flush(10);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await flush(10);
    const warned = getTransferTask(task.id)!;
    expect(warned.status).toBe('error');
    expect(warned.error).toBe('取消请求已发出，但未能确认服务端任务状态，请检查目标机器。');
    expect(warned.serverJobId).toBeUndefined();
    expect(cancelPosts).toHaveLength(0);
    jobBExists = true;
    visibilityValue = 'hidden';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    visibilityValue = 'visible';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await flush(30);
    expect(cancelPosts.some((url) => url.includes('job-old-A'))).toBe(false);
    expect(cancelPosts.filter((url) => url.includes('job-new-B'))).toHaveLength(1);
    const final = getTransferTask(task.id)!;
    expect(final.serverJobId).toBe('job-new-B');
    expect(final.status).toBe('cancelled');
  });
});

describe('I2 MAINLINE R3 regression — postDispatched & scopeBaselineVerified', () => {
  it('CR05: cancelling while awaiting the pre-send baseline is purely local with zero POST/GET/cancel side effects', async () => {
    let resolveBaseline!: (response: Response) => void;
    const baselinePromise = new Promise<Response>((resolve) => {
      resolveBaseline = resolve;
    });
    let jobsGets = 0;
    let sendPosts = 0;
    let cancelPosts = 0;
    const calls = stubFetch((url, method) => {
      if (url === '/api/peer-transfer/jobs' && method === 'GET') {
        jobsGets += 1;
        return baselinePromise;
      }
      if (url === '/api/peer-transfer/send' && method === 'POST') {
        sendPosts += 1;
        return new Promise<Response>(() => undefined);
      }
      if (url.includes('/api/peer-transfer/jobs/') && url.endsWith('/cancel') && method === 'POST') {
        cancelPosts += 1;
        return jsonResponse({ ok: true, data: { job: { jobId: 'never', status: 'cancelled' } } });
      }
      return undefined;
    });
    const close = vi.fn();
    renderNode(
      <ctx.Provider value={makeTestApp({ federation: makeFed() })}>
        <WorkspaceShareModal
          sourcePath="report.pdf"
          sourceChatId="c1"
          directory="/repo/project"
          close={close}
        />
        <TransferDock />
      </ctx.Provider>
    );
    await flush(4);
    expect(jobsGets).toBe(1);
    click(buttonExact(document.querySelector('.peerShareModal')!, '发送'));
    await flush(6);
    const task = getTransferSnapshot().find((entry) => entry.kind === 'send')!;
    expect(task.status).toBe('active');
    expect(task.postDispatched).toBe(false);
    expect(task.streamingStarted).toBe(false);
    expect(sendPosts).toBe(0);
    expect(MockEventSource.instances).toHaveLength(0);
    click(container.querySelector('button[aria-label="取消传输 report.pdf"]'));
    const localCancelled = getTransferTask(task.id)!;
    expect(localCancelled.status).toBe('cancelled');
    expect(localCancelled.percent).toBe(0);
    expect(localCancelled.cancelling).toBe(false);
    expect(localCancelled.streamingStarted).toBe(false);
    expect(localCancelled.postDispatched).toBe(false);
    expect(jobsGets).toBe(1);
    expect(sendPosts).toBe(0);
    expect(cancelPosts).toBe(0);
    await act(async () => {
      resolveBaseline(jsonResponse({ ok: true, data: { jobs: [] } }));
    });
    await flush(10);
    expect(sendPosts).toBe(0);
    expect(jobsGets).toBe(1);
    expect(cancelPosts).toBe(0);
    act(() => {
      applyServerJobUpdate(
        {
          jobId: 'job-cross-after',
          direction: 'send',
          targetMachineId: 'mch_remote',
          filename: 'report.pdf',
          sourceChatId: 'c1',
          sourcePath: 'report.pdf',
          createdAt: new Date().toISOString(),
          status: 'running',
          sizeBytes: 100,
          transferredBytes: 30,
          bytesPerSecond: 1024,
          routeUsed: 'overlay_p2p'
        },
        '/api/'
      );
    });
    await flush(20);
    expect(cancelPosts).toBe(0);
    expect(
      calls.some((call) => call.url === '/api/peer-transfer/send' && call.method === 'POST')
    ).toBe(false);
    expect(
      calls.some((call) => call.url === '/api/peer-transfer/jobs' && call.method === 'GET')
    ).toBe(true);
    expect(getTransferTask(task.id)?.status).toBe('cancelled');
    expect(getTransferTask(task.id)?.serverJobId).toBeUndefined();
  });

  it('CR05: after shared preheat baseline network failure, B never guesses old A or registers a dangerous cancel hook', async () => {
    let rejectBaseline!: (error: unknown) => void;
    const baselinePromise = new Promise<Response>((_resolve, reject) => {
      rejectBaseline = reject;
    });
    let baselineRequested = false;
    let reconcileGets = 0;
    let sendPosts = 0;
    let cancelPosts = 0;
    let sendSignal: AbortSignal | undefined;
    const recent = new Date().toISOString();
    const oldAJob = {
      jobId: 'job-old-A-r3',
      direction: 'send',
      targetMachineId: 'mch_remote',
      filename: 'report.pdf',
      sourceChatId: 'c1',
      sourcePath: 'report.pdf',
      createdAt: recent,
      status: 'running',
      sizeBytes: 100,
      transferredBytes: 25,
      bytesPerSecond: 1024,
      routeUsed: 'overlay_p2p'
    };
    const calls = stubFetch((url, method, _body, init) => {
      if (url === '/api/peer-transfer/jobs' && method === 'GET') {
        if (!baselineRequested) {
          baselineRequested = true;
          return baselinePromise;
        }
        reconcileGets += 1;
        return jsonResponse({ ok: true, data: { jobs: [oldAJob] } });
      }
      if (url === '/api/peer-transfer/send' && method === 'POST') {
        sendPosts += 1;
        sendSignal = init?.signal || undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      if (
        url.includes('/api/peer-transfer/jobs/') &&
        url.endsWith('/cancel') &&
        method === 'POST'
      ) {
        cancelPosts += 1;
        return jsonResponse({
          ok: true,
          data: { job: { ...oldAJob, status: 'cancelled', transferredBytes: 0 } }
        });
      }
      return undefined;
    });
    const close = vi.fn();
    renderNode(
      <ctx.Provider value={makeTestApp({ federation: makeFed() })}>
        <WorkspaceShareModal
          sourcePath="report.pdf"
          sourceChatId="c1"
          directory="/repo/project"
          close={close}
        />
        <TransferDock />
      </ctx.Provider>
    );
    await flush(4);
    expect(baselineRequested).toBe(true);
    click(buttonExact(document.querySelector('.peerShareModal')!, '发送'));
    await flush(4);
    await act(async () => {
      rejectBaseline(new TypeError('Failed to fetch'));
    });
    await flush(12);
    const task = getTransferSnapshot().find((entry) => entry.kind === 'send')!;
    expect(sendPosts).toBe(1);
    expect(task.status).toBe('active');
    expect(task.postDispatched).toBe(true);
    expect(task.streamingStarted).toBe(true);
    visibilityValue = 'hidden';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    visibilityValue = 'visible';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await flush(12);
    expect(reconcileGets).toBe(1);
    expect(getTransferTask(task.id)?.status).toBe('active');
    expect(getTransferTask(task.id)?.serverJobId).toBeUndefined();
    const liveSource = MockEventSource.instances.filter(
      (source) => !source.closed && source.url === '/api/peer-transfer/events'
    ).at(-1)!;
    expect(liveSource).toBeTruthy();
    act(() => {
      liveSource.emit('job.updated', oldAJob);
    });
    await flush(10);
    expect(getTransferTask(task.id)?.status).toBe('active');
    expect(getTransferTask(task.id)?.serverJobId).toBeUndefined();
    expect(cancelPosts).toBe(0);
    click(container.querySelector('button[aria-label="取消传输 report.pdf"]'));
    await flush(12);
    expect(sendSignal?.aborted).toBe(true);
    expect(reconcileGets).toBe(1);
    expect(cancelPosts).toBe(0);
    const warned = getTransferTask(task.id)!;
    expect(warned.status).toBe('error');
    expect(warned.error).toBe('取消请求已发出，但未能确认服务端任务状态，请检查目标机器。');
    expect(warned.serverJobId).toBeUndefined();
    expect(
      notices.some((note) => note.includes('取消请求已发出，但未能确认服务端任务状态'))
    ).toBe(true);
    expect(
      calls.filter((call) => call.url === '/api/peer-transfer/jobs' && call.method === 'GET')
    ).toHaveLength(2);
    act(() => {
      applyServerJobUpdate(oldAJob, '/api/');
    });
    await flush(20);
    expect(cancelPosts).toBe(0);
    expect(getTransferTask(task.id)?.status).toBe('error');
  });
});

describe('I2 MAINLINE FINAL regression — strict baseline response parsing', () => {
  async function expectUntrustedBaselineNeverGuessesOldA(
    makeBaselineResponse: () => Response
  ): Promise<void> {
    let resolveBaseline!: (response: Response) => void;
    const baselinePromise = new Promise<Response>((resolve) => {
      resolveBaseline = resolve;
    });
    let baselineRequested = false;
    let reconcileGets = 0;
    let sendPosts = 0;
    let cancelPosts = 0;
    let sendSignal: AbortSignal | undefined;
    const recent = new Date().toISOString();
    const oldAJob = {
      jobId: 'job-old-A-final',
      direction: 'send',
      targetMachineId: 'mch_remote',
      filename: 'report.pdf',
      sourceChatId: 'c1',
      sourcePath: 'report.pdf',
      createdAt: recent,
      status: 'running',
      sizeBytes: 100,
      transferredBytes: 25,
      bytesPerSecond: 1024,
      routeUsed: 'overlay_p2p'
    };
    const calls = stubFetch((url, method, _body, init) => {
      if (url === '/api/peer-transfer/jobs' && method === 'GET') {
        if (!baselineRequested) {
          baselineRequested = true;
          return baselinePromise;
        }
        reconcileGets += 1;
        return jsonResponse({ ok: true, data: { jobs: [oldAJob] } });
      }
      if (url === '/api/peer-transfer/send' && method === 'POST') {
        sendPosts += 1;
        sendSignal = init?.signal || undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      if (
        url.includes('/api/peer-transfer/jobs/') &&
        url.endsWith('/cancel') &&
        method === 'POST'
      ) {
        cancelPosts += 1;
        return jsonResponse({
          ok: true,
          data: { job: { ...oldAJob, status: 'cancelled', transferredBytes: 0 } }
        });
      }
      return undefined;
    });
    const close = vi.fn();
    renderNode(
      <ctx.Provider value={makeTestApp({ federation: makeFed() })}>
        <WorkspaceShareModal
          sourcePath="report.pdf"
          sourceChatId="c1"
          directory="/repo/project"
          close={close}
        />
        <TransferDock />
      </ctx.Provider>
    );
    await flush(4);
    expect(baselineRequested).toBe(true);
    click(buttonExact(document.querySelector('.peerShareModal')!, '发送'));
    await flush(4);
    await act(async () => {
      resolveBaseline(makeBaselineResponse());
    });
    await flush(12);
    const task = getTransferSnapshot().find((entry) => entry.kind === 'send')!;
    expect(sendPosts).toBe(1);
    expect(task.status).toBe('active');
    expect(task.postDispatched).toBe(true);
    expect(task.streamingStarted).toBe(true);
    visibilityValue = 'hidden';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    visibilityValue = 'visible';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await flush(12);
    expect(reconcileGets).toBe(1);
    expect(getTransferTask(task.id)?.status).toBe('active');
    expect(getTransferTask(task.id)?.serverJobId).toBeUndefined();
    const liveSource = MockEventSource.instances.filter(
      (source) => !source.closed && source.url === '/api/peer-transfer/events'
    ).at(-1)!;
    expect(liveSource).toBeTruthy();
    act(() => {
      liveSource.emit('job.updated', oldAJob);
    });
    await flush(10);
    expect(getTransferTask(task.id)?.status).toBe('active');
    expect(getTransferTask(task.id)?.serverJobId).toBeUndefined();
    expect(cancelPosts).toBe(0);
    click(container.querySelector('button[aria-label="取消传输 report.pdf"]'));
    await flush(12);
    expect(sendSignal?.aborted).toBe(true);
    expect(reconcileGets).toBe(1);
    expect(cancelPosts).toBe(0);
    const warned = getTransferTask(task.id)!;
    expect(warned.status).toBe('error');
    expect(warned.error).toBe('取消请求已发出，但未能确认服务端任务状态，请检查目标机器。');
    expect(warned.serverJobId).toBeUndefined();
    expect(
      notices.some((note) => note.includes('取消请求已发出，但未能确认服务端任务状态'))
    ).toBe(true);
    expect(
      calls.filter((call) => call.url === '/api/peer-transfer/jobs' && call.method === 'GET')
    ).toHaveLength(2);
    act(() => {
      applyServerJobUpdate(oldAJob, '/api/');
    });
    await flush(20);
    expect(cancelPosts).toBe(0);
    expect(getTransferTask(task.id)?.status).toBe('error');
  }

  it('CR05: an HTTP 200 baseline whose json() rejects stays unverified and never guesses old A', async () => {
    await expectUntrustedBaselineNeverGuessesOldA(
      () =>
        new Response('{"data":{"jobs":[', {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
    );
  });

  it('CR05: an HTTP 200 baseline with a non-array payload stays unverified and never guesses old A', async () => {
    await expectUntrustedBaselineNeverGuessesOldA(() =>
      jsonResponse({ ok: true, data: { jobs: 'not-an-array' } })
    );
  });
});

describe('peer-share CSS & static redlines', () => {
  it('meets WCAG AA contrast, mobile >= 40px touch targets, reduced-motion last, inset focus rings and redline scans', () => {
    const cssText = readFileSync(join(import.meta.dirname, '..', 'panels', 'peer-share', 'peer-share.css'), 'utf8');
    const rootAst = parse(cssText);
    const tokensByScope: Record<string, Record<string, string>> = { light: {}, dark: {} };
    rootAst.walkRules((rule) => {
      for (const selector of rule.selectors) {
        if (selector === ':root') {
          rule.walkDecls((decl) => {
            if (decl.prop.startsWith('--peer-')) tokensByScope.light[decl.prop] = decl.value.trim();
          });
        }
        if (selector === '.dark') {
          rule.walkDecls((decl) => {
            if (decl.prop.startsWith('--peer-')) tokensByScope.dark[decl.prop] = decl.value.trim();
          });
        }
      }
    });
    for (const scope of ['light', 'dark']) {
      const tokens = tokensByScope[scope]!;
      for (const name of ['ok', 'warn', 'bad', 'muted', 'accent']) {
        const ink = tokens[`--peer-${name}-ink`];
        const bg = tokens[`--peer-${name}-bg`];
        expect(ink, `${scope} ${name} ink`).toMatch(/^#[0-9a-f]{6}$/i);
        expect(bg, `${scope} ${name} bg`).toMatch(/^#[0-9a-f]{6}$/i);
        expect(contrastRatio(ink, bg), `${scope} ${name}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    const allDecls: Array<{ prop: string; value: string; selector: string }> = [];
    rootAst.walkDecls((decl) => {
      allDecls.push({
        prop: decl.prop,
        value: decl.value,
        selector: (decl.parent as any)?.selector || ''
      });
    });
    expect(
      allDecls.some((decl) => decl.prop === 'transition' && /(^|,)\s*all\b/i.test(decl.value))
    ).toBe(false);

    const topNodes = rootAst.nodes.filter((node) => node.type !== 'comment');
    const last = topNodes[topNodes.length - 1] as any;
    expect(last.type).toBe('atrule');
    expect(last.name).toBe('media');
    expect(last.params).toContain('prefers-reduced-motion');

    let mobile40 = false;
    let mobileOneCol = false;
    let mobileDockTopBar = false;
    let mobileDockCollapsed = false;
    let cardBtn40 = false;
    rootAst.walkRules((rule) => {
      if (!rule.selectors.includes('.peerCardBtn')) return;
      let width = false;
      let height = false;
      rule.walkDecls((decl) => {
        if (decl.prop === 'min-width' && decl.value.trim() === '40px') width = true;
        if (decl.prop === 'min-height' && decl.value.trim() === '40px') height = true;
      });
      if (width && height) cardBtn40 = true;
    });
    rootAst.walkAtRules('media', (rule) => {
      if (rule.params.replace(/\s+/g, '') !== '(max-width:800px)') return;
      rule.walkRules((inner) => {
        const selectors = inner.selectors.join(',');
        if (selectors.includes('.peerModal button') && selectors.includes('.transferDock button')) {
          inner.walkDecls('min-height', (decl) => {
            if (decl.value.trim() === '40px') mobile40 = true;
          });
        }
        if (selectors.includes('.peerFormRow')) {
          inner.walkDecls('grid-template-columns', (decl) => {
            if (decl.value.replace(/\s+/g, '') === 'minmax(0,1fr)') mobileOneCol = true;
          });
        }
        if (inner.selectors.some((selector) => selector.trim() === '.peerTransferDock')) {
          const values: Record<string, string> = {};
          inner.walkDecls((decl) => {
            values[decl.prop] = decl.value.replace(/\s+/g, ' ').trim();
          });
          mobileDockTopBar =
            values.top === '60px' &&
            values.left === '8px' &&
            values.right === '8px' &&
            values.bottom === 'auto' &&
            values['max-height'] === '248px';
        }
        if (
          selectors.includes('.peerTransferDock:not(.expanded) .transferList') &&
          selectors.includes('.peerTransferDock:not(.expanded) .peerDockFooter')
        ) {
          inner.walkDecls('display', (decl) => {
            if (decl.value.trim() === 'none') mobileDockCollapsed = true;
          });
        }
      });
    });
    expect(mobile40).toBe(true);
    expect(mobileOneCol).toBe(true);
    expect(mobileDockTopBar).toBe(true);
    expect(mobileDockCollapsed).toBe(true);
    expect(cardBtn40).toBe(true);

    let hasInsetFocus = false;
    rootAst.walkRules((rule) => {
      if (!rule.selectors.some((selector) => selector.includes(':focus-visible'))) return;
      let inset = false;
      let accent = false;
      rule.walkDecls((decl) => {
        if (decl.prop === 'outline-offset' && decl.value.trim() === '-2px') inset = true;
        if (decl.prop === 'outline' && decl.value.includes('var(--accent)')) accent = true;
      });
      if (inset && accent) hasInsetFocus = true;
    });
    expect(hasInsetFocus).toBe(true);

    for (const decl of allDecls) {
      if (decl.prop === 'width' && /^\d+px$/.test(decl.value.trim())) {
        expect(parseInt(decl.value, 10), `${decl.selector} fixed width`).toBeLessThanOrEqual(358);
      }
    }

    const files = [
      ['../shared/upload-client.ts', 'uploadClient.ts'],
      ['../panels/peer-share/ComposerUploads.tsx', 'ComposerUploads.tsx'],
      ['../panels/peer-share/PeerMachineModal.tsx', 'PeerMachineModal.tsx'],
      ['../panels/peer-share/WorkspaceFileShare.tsx', 'WorkspaceFileShare.tsx'],
      ['../panels/peer-share/TransferDock.tsx', 'TransferDock.tsx'],
      ['../panels/peer-share/peer-share.css', 'peer-share.css'],
      ['../panels/chats/Composer.tsx', 'Composer.tsx'],
      ['../panels/chats/Drawer.tsx', 'Drawer.tsx'],
      ['../shell/Navigation.tsx', 'Navigation.tsx'],
      ['../main.tsx', 'main.tsx']
    ] as const;
    const personalPath = new RegExp(`/${'Users'}/${'aitejiu'}`, 'i');
    for (const [rel, label] of files) {
      const content = readFileSync(join(import.meta.dirname, rel), 'utf8');
      expect(content, label).not.toMatch(/<select[\s>]/i);
      expect(content, label).not.toMatch(
        /(?<![.\w$])(?:window\.|globalThis\.|self\.)?(?:confirm|alert|prompt)\s*\(/
      );
      expect(content, label).not.toMatch(/transition\s*:\s*all\b/i);
      expect(content, label).not.toMatch(personalPath);
    }
    for (const [rel, label] of [
      ['../shared/upload-client.ts', 'uploadClient.ts'],
      ['../panels/peer-share/ComposerUploads.tsx', 'ComposerUploads.tsx'],
      ['../panels/peer-share/PeerMachineModal.tsx', 'PeerMachineModal.tsx'],
      ['../panels/peer-share/WorkspaceFileShare.tsx', 'WorkspaceFileShare.tsx'],
      ['../panels/peer-share/TransferDock.tsx', 'TransferDock.tsx']
    ] as const) {
      const content = readFileSync(join(import.meta.dirname, rel), 'utf8');
      expect(content, label).not.toMatch(
        /MacBook\s*Air|(^|[^A-Za-z])CSU([^A-Za-z]|$)|(^|[^A-Za-z])VPS([^A-Za-z]|$)/i
      );
    }
    const encoded = encodeJoinCode({
      v: 1,
      u: ['http://100.64.0.5:4519'],
      t: 'token-x',
      l: '备注',
      exp: '2026-12-16T12:00:00.000Z'
    });
    expect(encoded.startsWith('sidera-join://')).toBe(true);
    expect(decodeJoinCode(encoded)).toEqual({
      v: 1,
      u: ['http://100.64.0.5:4519'],
      t: 'token-x',
      l: '备注',
      exp: '2026-12-16T12:00:00.000Z'
    });
  });
});

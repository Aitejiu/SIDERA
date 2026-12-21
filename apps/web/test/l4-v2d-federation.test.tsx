// @vitest-environment jsdom
import * as React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentAttachment,
  AgentProfile,
  AuthMode,
  ChatDetailResponse,
  FederationPanoramaResponse,
  FederationStatusResponse,
  RemoteStatus,
  RuntimeOverviewEntry
} from '../src/shared/types';
import { WorkbenchShell } from '../src/shell/WorkbenchShell';
import { ChatComposer } from '../src/panels/chats/ChatComposer';
import { ComposerUploads } from '../src/panels/chats/ComposerUploads';
import { TransferDock } from '../src/shared/peer-transfer/TransferDock';
import { WorkspaceDrawer } from '../src/panels/chats/WorkspaceDrawer';

class MockEventSource {
  static instances: MockEventSource[] = [];
  readonly url: string;
  readyState = 1;
  closed = false;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }
  close(): void {
    this.closed = true;
    this.readyState = 2;
  }
}

interface CallRecord {
  readonly method: string;
  readonly url: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

type RouteHandler = (call: CallRecord) => unknown | Promise<unknown>;

function installFetch(handlers: Record<string, RouteHandler>): {
  readonly calls: CallRecord[];
  readonly fetchMock: ReturnType<typeof vi.fn>;
} {
  const calls: CallRecord[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(rawUrl, 'http://localhost');
    const headers: Record<string, string> = {};
    if (init?.headers instanceof Headers) {
      init.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
    } else if (init?.headers && typeof init.headers === 'object') {
      for (const [key, value] of Object.entries(init.headers as Record<string, string>)) {
        headers[key.toLowerCase()] = value;
      }
    }
    let body: unknown;
    if (typeof init?.body === 'string' && init.body.length > 0) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    } else if (init?.body !== undefined) {
      body = init.body;
    }
    const call: CallRecord = {
      method,
      url: rawUrl,
      path: parsed.pathname,
      headers,
      body
    };
    calls.push(call);
    const handler = handlers[`${method} ${parsed.pathname}`] ?? handlers[`${method} ${rawUrl}`];
    const payload = handler ? await handler(call) : { error: 'not_found', message: `${method} ${parsed.pathname}` };
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify(payload);
      }
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

const NOW = '2026-12-21T08:00:00.000Z';
const LOOPBACK: RemoteStatus = {
  authMode: 'local_loopback',
  remoteEnabled: false,
  machineLabel: 'Studio Mac',
  addresses: [],
  devices: []
};

const SELF_MACHINE = {
  machineId: 'mch_self',
  label: 'Studio Mac',
  isSelf: true,
  online: true,
  isSnapshot: false,
  hostname: 'studio.local',
  platform: 'darwin',
  endpoints: [{ kind: 'loopback' as const, url: 'http://127.0.0.1:4520' }],
  latencyMs: 0,
  lastSeenAt: NOW,
  connectionKind: 'self' as const
};

const PEER_MACHINE = {
  machineId: 'mch_vps',
  label: 'VPS 云端',
  isSelf: false,
  online: true,
  isSnapshot: false,
  hostname: 'vps.example',
  platform: 'linux',
  endpoints: [{ kind: 'public' as const, url: 'http://vps.example:4519' }],
  latencyMs: 18,
  lastSeenAt: NOW,
  connectionKind: 'direct' as const
};

const SINGLE_STATUS: FederationStatusResponse = {
  selfMachineId: 'mch_self',
  selfLabel: 'Studio Mac',
  isFederated: false,
  machines: [SELF_MACHINE]
};

const FEDERATED_STATUS: FederationStatusResponse = {
  selfMachineId: 'mch_self',
  selfLabel: 'Studio Mac',
  isFederated: true,
  machines: [SELF_MACHINE, PEER_MACHINE]
};

const ROLES: AgentProfile[] = [
  {
    id: 'assistant',
    name: '日常助手',
    description: '通用助手',
    avatar: 'pixel:assistant',
    skillSlugs: [],
    mcpServerNames: []
  },
  {
    id: 'coder',
    name: '全栈开发',
    description: '实现代码',
    avatar: 'pixel:coder',
    skillSlugs: [],
    mcpServerNames: []
  }
];

function buildPanorama(): FederationPanoramaResponse {
  return {
    generatedAt: NOW,
    selfMachineId: 'mch_self',
    isFederated: true,
    machines: [
      {
        ...SELF_MACHINE,
        chatsCount: 1,
        chatCount: 1,
        activeRunningCount: 0,
        runningCount: 0,
        runtimes: ['claude']
      },
      {
        ...PEER_MACHINE,
        chatsCount: 1,
        chatCount: 1,
        activeRunningCount: 0,
        runningCount: 0,
        runtimes: ['codex']
      }
    ],
    chatsByMachine: {
      mch_self: [
        {
          id: 'chat-self',
          sessionId: 'chat-self',
          title: '本机会话',
          pinned: false,
          archived: false,
          createdAt: NOW,
          updatedAt: NOW,
          runtimeId: 'claude',
          cwd: '/tmp/project',
          workspaceCwd: '/tmp/project',
          model: 'sonnet',
          effort: null,
          turnCount: 0,
          running: false,
          status: 'idle',
          parentChatId: null,
          spaceId: null,
          demandId: null,
          subtopicId: null,
          subtopic: null,
          branch: 'feat/local',
          worktreePath: null,
          repoRoot: '/tmp/project',
          isWorktree: false,
          roleKind: null,
          unbound: false
        }
      ],
      mch_vps: [
        {
          id: 'chat-vps',
          sessionId: 'chat-vps',
          title: '远机快照会话',
          pinned: false,
          archived: false,
          createdAt: NOW,
          updatedAt: NOW,
          runtimeId: 'codex',
          cwd: '/srv/app',
          workspaceCwd: '/srv/app',
          model: 'gpt-6.3-astra',
          effort: null,
          turnCount: 0,
          running: false,
          status: 'idle',
          parentChatId: null,
          spaceId: null,
          demandId: null,
          subtopicId: null,
          subtopic: null,
          branch: 'feat/remote',
          worktreePath: null,
          repoRoot: '/srv/app',
          isWorktree: false,
          roleKind: null,
          unbound: false,
          machineId: 'mch_vps',
          machineLabel: 'VPS 云端',
          isSnapshot: true
        }
      ]
    },
    catalogMatrix: {
      roles: [
        {
          kind: 'role',
          id: 'assistant',
          slug: 'assistant',
          name: '日常助手',
          hash: 'h-assistant',
          hashes: { mch_self: 'h-assistant', mch_vps: 'h-assistant' },
          states: { mch_self: 'present', mch_vps: 'present' },
          machines: { mch_self: 'present', mch_vps: 'present' }
        },
        {
          kind: 'role',
          id: 'coder',
          slug: 'coder',
          name: '全栈开发',
          hash: 'h-coder',
          hashes: { mch_self: 'h-coder', mch_vps: null },
          states: { mch_self: 'present', mch_vps: 'missing' },
          machines: { mch_self: 'present', mch_vps: 'missing' }
        }
      ],
      skills: []
    }
  };
}

const RUNTIMES: RuntimeOverviewEntry[] = [
  {
    id: 'claude',
    descriptor: {
      id: 'claude',
      brand: { name: 'Claude Code', icon: 'claude' },
      binaryNames: ['claude'],
      supportsCrossCwdResume: true,
      supportsHistoryInjection: false
    },
    probe: {
      runtimeId: 'claude',
      installed: true,
      binaryPath: '/usr/local/bin/claude',
      version: '1.0.0',
      meetsMinVersion: true,
      upgradeAdvice: null,
      capabilities: { images: true }
    },
    binaryPath: '/usr/local/bin/claude'
  }
];

function baseRoutes(overrides: Record<string, RouteHandler> = {}): Record<string, RouteHandler> {
  return {
    'GET /api/remote/status': () => LOOPBACK,
    'GET /api/federation/status': () => SINGLE_STATUS,
    'GET /api/task-spaces': () => ({ spaces: [] }),
    'GET /api/chats': () => ({ chats: [] }),
    'GET /api/roles': () => ({ roles: ROLES, avatars: [] }),
    'GET /api/skills': () => ({ skills: [] }),
    'GET /api/skills/updates': () => ({ checkedAt: NOW, items: {}, jobs: [] }),
    'GET /api/runtimes': () => ({ runtimes: RUNTIMES }),
    'GET /api/runtimes/update-jobs': () => ({ jobs: [] }),
    'GET /api/runtimes/usage': () => ({
      computedAt: NOW,
      days: 7,
      scope: 'all',
      kind: 'all',
      provider: null,
      totals: {
        sessions: 1,
        requests: 1,
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 300,
        cacheWriteTokens: 0,
        totalTokens: 120,
        costUsd: 0.1,
        cacheSavingsUsd: 0.05,
        unpricedRequests: 0,
        failedRequests: 0,
        completedRequests: 1,
        cacheHitRate: 3
      },
      sourceTotals: {
        sidera: {
          sessions: 1,
          requests: 1,
          inputTokens: 100,
          outputTokens: 20,
          cacheReadTokens: 300,
          cacheWriteTokens: 0,
          totalTokens: 120,
          costUsd: 0.1,
          cacheSavingsUsd: 0.05,
          unpricedRequests: 0,
          failedRequests: 0,
          completedRequests: 1,
          cacheHitRate: 3
        },
        local: {
          sessions: 0,
          requests: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          cacheSavingsUsd: 0,
          unpricedRequests: 0,
          failedRequests: 0,
          completedRequests: 0,
          cacheHitRate: 0
        }
      },
      series: [],
      byModel: [],
      byProvider: [],
      byRuntimeKind: [],
      byRole: [],
      availableProviders: []
    }),
    'GET /api/connections/mcps': () => ({ mcps: [] }),
    'GET /api/connections/secrets': () => ({ keys: [] }),
    'GET /api/connections/mcp-templates': () => ({ templates: [] }),
    'GET /api/connections/memories': () => ({ memories: [] }),
    'GET /api/peer-transfer/transfers': () => ({ transfers: [] }),
    'GET /api/workspace/git-status': () => ({ isGitRepo: false, branch: null, files: [] }),
    'GET /api/workspace/tree': () => ({
      root: '/tmp/project',
      path: '',
      entries: [
        { name: 'src', path: 'src', kind: 'dir', size: 0 },
        { name: 'README.md', path: 'README.md', kind: 'file', size: 12 }
      ]
    }),
    'GET /api/workspace/file': () => ({
      path: 'README.md',
      size: 12,
      binary: false,
      truncated: false,
      content: '# Hello\n'
    }),
    ...overrides
  };
}

beforeEach(() => {
  MockEventSource.instances = [];
  vi.stubGlobal('EventSource', MockEventSource as unknown as typeof EventSource);
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  document.documentElement.classList.remove('dark');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('L4-V2-D federation frontend', () => {
  it('keeps single-machine UI quiet and expands panorama controls, asset distribution and machine switchers when federated', async () => {
    installFetch(baseRoutes());
    const { unmount } = render(<WorkbenchShell />);
    const nav = await screen.findByRole('navigation', { name: '主导航' });
    await waitFor(() =>
      expect(screen.queryByRole('group', { name: '机器范围筛选' })).toBeNull()
    );
    expect(screen.queryByText('全部机器')).toBeNull();
    expect(screen.queryByText(/分发/)).toBeNull();
    expect(screen.getByRole('button', { name: '多机互联' })).toBeTruthy();
    fireEvent.click(within(nav).getByRole('button', { name: '智能体' }));
    expect(await screen.findByRole('heading', { name: '智能体角色' })).toBeTruthy();
    expect(screen.queryByTestId(/asset-instance-/)).toBeNull();
    window.localStorage.clear();
    unmount();

    const panorama = buildPanorama();
    const { calls } = installFetch(
      baseRoutes({
        'GET /api/federation/status': () => FEDERATED_STATUS,
        'GET /api/federation/panorama': () => panorama,
        'POST /api/federation/catalog/distribute': (call) => {
          const body = call.body as Record<string, unknown>;
          if (body.mode === 'overwrite_confirmed') {
            return {
              mode: 'overwrite_confirmed',
              kind: 'role',
              results: [
                {
                  machineId: 'mch_vps',
                  machineLabel: 'VPS 云端',
                  ok: true,
                  items: [{ kind: 'role', id: 'assistant', status: 'updated' }]
                }
              ]
            };
          }
          return {
            mode: 'create_only',
            kind: 'role',
            results: [
              {
                machineId: 'mch_vps',
                machineLabel: 'VPS 云端',
                ok: false,
                items: [
                  { kind: 'role', id: 'assistant', status: 'conflict', message: '已被修改' }
                ]
              }
            ]
          };
        }
      })
    );
    render(<WorkbenchShell />);
    const nav2 = await screen.findByRole('navigation', { name: '主导航' });
    expect(await screen.findByRole('group', { name: '机器范围筛选' })).toBeTruthy();
    expect(await screen.findByText('远机快照会话')).toBeTruthy();
    expect(screen.getByText('本机会话')).toBeTruthy();
    expect(screen.getByRole('button', { name: /全部机器/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /全部机器/ }));
    const filter = screen.getByRole('group', { name: '机器范围筛选' });
    fireEvent.click(within(filter).getByRole('button', { name: /VPS 云端/ }));
    await waitFor(() => expect(screen.queryByText('本机会话')).toBeNull());
    expect(screen.getByText('远机快照会话')).toBeTruthy();

    fireEvent.click(within(nav2).getByRole('button', { name: '智能体' }));
    expect(await screen.findByRole('heading', { name: '智能体角色' })).toBeTruthy();
    expect((await screen.findAllByText('2/2 台')).length).toBeGreaterThan(0);
    expect((await screen.findAllByText('1/2 台')).length).toBeGreaterThan(0);
    const assistantButton = screen
      .getAllByRole('button', { name: /日常助手/ })
      .find((button) => button.className.includes('shelf-item'))!;
    fireEvent.click(assistantButton);
    const distributeButton = await screen.findByRole('button', { name: /分发 ▾/ });
    fireEvent.click(distributeButton);
    const dialog = await screen.findByRole('dialog', { name: '分发到其他机器' });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认分发（仅缺失）' }));
    expect(await within(dialog).findByRole('button', { name: '保留对方' })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '确认覆盖' }));
    await waitFor(() =>
      expect(
        calls.filter(
          (call) => call.method === 'POST' && call.path === '/api/federation/catalog/distribute'
        ).length
      ).toBe(2)
    );
    const distributeCalls = calls.filter(
      (call) => call.method === 'POST' && call.path === '/api/federation/catalog/distribute'
    );
    expect(distributeCalls[0]!.body).toMatchObject({
      kind: 'role',
      ids: ['assistant'],
      targetMachineIds: ['mch_vps'],
      mode: 'create_only'
    });
    expect(distributeCalls[1]!.body).toMatchObject({ mode: 'overwrite_confirmed' });

    fireEvent.click(within(nav2).getByRole('button', { name: '运行时' }));
    expect(await screen.findByLabelText('机器纵向切换')).toBeTruthy();
    expect(screen.getByText('75.0%')).toBeTruthy();
    fireEvent.click(within(screen.getByLabelText('机器纵向切换')).getByRole('button', { name: /VPS 云端/ }));
    await waitFor(() =>
      expect(calls.some((call) => call.path === '/api/m/mch_vps/api/runtimes')).toBe(true)
    );
    fireEvent.click(within(nav2).getByRole('button', { name: '连接' }));
    expect(await screen.findByLabelText('机器纵向切换')).toBeTruthy();
  });

  it('drives the zero-jargon peer machine modal for join code, paste, ssh linking and airdrop', async () => {
    const { calls } = installFetch(
      baseRoutes({
        'POST /api/peer-transfer/join/create-code': () => ({
          joinCode: 'sidera-join://demo-code',
          expiresAt: NOW,
          machineId: 'mch_self',
          label: 'Studio Mac',
          endpoints: []
        }),
        'POST /api/peer-transfer/join/accept-code': () => ({ ok: true, machine: PEER_MACHINE }),
        'POST /api/peer-transfer/join/ssh': () => ({ ok: true, machine: PEER_MACHINE }),
        'POST /api/peer-transfer/uploads/machine/mch_vps': () => ({ ok: true })
      })
    );
    render(<WorkbenchShell />);
    fireEvent.click(await screen.findByRole('button', { name: '多机互联' }));
    const modal = await screen.findByRole('dialog', { name: '多机互联' });
    const modalText = modal.textContent ?? '';
    expect(modalText).toContain('添加另一台机器');
    expect(modalText).not.toMatch(/中枢|工作节点|Uplink|Worker|Hub|反向隧道/i);
    fireEvent.click(within(modal).getByRole('button', { name: /生成一次性口令/ }));
    const codeInput = await within(modal).findByLabelText('我的互联口令');
    expect((codeInput as HTMLTextAreaElement).value).toBe('sidera-join://demo-code');
    fireEvent.change(within(modal).getByLabelText('粘贴对方互联口令'), {
      target: { value: 'sidera-join://peer-code' }
    });
    fireEvent.change(within(modal).getByLabelText('本机在对方机器上的显示名称'), {
      target: { value: 'Studio Mac' }
    });
    fireEvent.click(within(modal).getByRole('button', { name: '使用口令连接' }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'POST' &&
            call.path === '/api/peer-transfer/join/accept-code' &&
            (call.body as Record<string, unknown>).joinCode === 'sidera-join://peer-code'
        )
      ).toBe(true)
    );
    fireEvent.change(within(modal).getByLabelText('SSH 主机名'), {
      target: { value: 'studio@vps.example' }
    });
    fireEvent.change(within(modal).getByLabelText('对方端口'), { target: { value: '4519' } });
    fireEvent.click(within(modal).getByRole('button', { name: 'SSH 一键连接' }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'POST' &&
            call.path === '/api/peer-transfer/join/ssh' &&
            (call.body as Record<string, unknown>).sshTarget === 'studio@vps.example' &&
            (call.body as Record<string, unknown>).remotePort === 4519
        )
      ).toBe(true)
    );
    cleanup();

    // Federated status exposes online machine card with drop airdrop.
    const { calls: dropCalls } = installFetch(
      baseRoutes({
        'GET /api/federation/status': () => FEDERATED_STATUS,
        'GET /api/federation/panorama': () => buildPanorama(),
        'GET /api/peer-transfer/transfers': () => ({ transfers: [] }),
        'POST /api/peer-transfer/uploads/machine/mch_vps': () => ({ ok: true })
      })
    );
    window.localStorage.clear();
    render(<WorkbenchShell />);
    fireEvent.click(await screen.findByRole('button', { name: '多机互联' }));
    const modal2 = await screen.findByRole('dialog', { name: '多机互联' });
    const card = await within(modal2).findByTestId('peer-machine-mch_vps');
    const file = new File(['airdrop'], 'drop.txt', { type: 'text/plain' });
    fireEvent.drop(card, { dataTransfer: { files: [file] } });
    await waitFor(() =>
      expect(
        dropCalls.some(
          (call) =>
            call.method === 'POST' && call.path === '/api/peer-transfer/uploads/machine/mch_vps'
        )
      ).toBe(true)
    );
  });

  it('uploads attachments with progress and supports empty-text attachment send', async () => {
    let resolveFetch: ((value: unknown) => void) | null = null;
    const pending = new Promise((resolve) => {
      resolveFetch = resolve;
    });
    const calls: CallRecord[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const method = (init?.method ?? 'GET').toUpperCase();
        const headers: Record<string, string> = {};
        if (init?.headers && typeof init.headers === 'object' && !(init.headers instanceof Headers)) {
          for (const [key, value] of Object.entries(init.headers as Record<string, string>)) {
            headers[key.toLowerCase()] = value;
          }
        }
        calls.push({ method, url, path: new URL(url, 'http://localhost').pathname, headers, body: init?.body });
        if (url.startsWith('/api/peer-transfer/uploads/chat/chat-1')) {
          await pending;
          return {
            ok: true,
            status: 200,
            async text() {
              return JSON.stringify({
                relativePath: '.sidera-uploads/2026-12-21/big.pdf',
                absolutePath: '/tmp/project/.sidera-uploads/2026-12-21/big.pdf',
                sizeBytes: 9,
                mimeType: 'application/pdf',
                isImage: false,
                fileName: 'big.pdf',
                chatId: 'chat-1'
              });
            }
          } as unknown as Response;
        }
        return {
          ok: true,
          status: 200,
          async text() {
            return '{}';
          }
        } as unknown as Response;
      })
    );
    const onUploaded = vi.fn();
    const { rerender } = render(
      <ComposerUploads chatId="chat-1" uploadedFiles={[]} onUploadedFilesChange={onUploaded} />
    );
    const file = new File(['pdf-bytes'], 'big.pdf', { type: 'application/pdf' });
    fireEvent.change(screen.getByLabelText('选择附件文件'), { target: { files: [file] } });
    expect(await screen.findByRole('progressbar', { name: '上传进度 big.pdf' })).toBeTruthy();
    expect(calls[0]!.headers['content-type']).toBe('application/x-sidera-stream');
    expect(calls[0]!.headers['x-sidera-filename']).toBe('big.pdf');
    resolveFetch?.(true);
    await waitFor(() => expect(onUploaded).toHaveBeenCalledTimes(1));
    expect(onUploaded.mock.calls[0]![0][0]).toMatchObject({ fileName: 'big.pdf' });

    const onSend = vi.fn();
    const baseComposerProps: React.ComponentProps<typeof ChatComposer> = {
      chatId: 'chat-1',
      profileId: 'assistant',
      profiles: ROLES,
      runtimeId: 'claude',
      model: 'sonnet',
      effort: null,
      runtimes: RUNTIMES,
      running: false,
      streaming: false,
      busy: false,
      compactBusy: false,
      text: '',
      onTextChange: vi.fn(),
      attachments: [] as readonly AgentAttachment[],
      onRemoveAttachment: vi.fn(),
      uploadedFiles: [
        {
          relativePath: '.sidera-uploads/2026-12-21/big.pdf',
          absolutePath: '/tmp/project/.sidera-uploads/2026-12-21/big.pdf',
          sizeBytes: 9,
          mimeType: 'application/pdf',
          isImage: false,
          fileName: 'big.pdf'
        }
      ],
      onUploadedFilesChange: vi.fn(),
      onMentionFile: vi.fn(),
      cwd: '/tmp/project',
      authMode: 'local_loopback',
      detail: null,
      queuedInputs: [],
      queueBusy: false,
      onEditQueue: vi.fn(),
      onSteerQueue: vi.fn(),
      onWithdrawQueue: vi.fn(),
      onSend,
      onInterrupt: vi.fn(),
      onCompact: vi.fn(),
      onSideQuestion: vi.fn(),
      onSwitchRuntime: vi.fn(),
      onChangeProfile: vi.fn(),
      onChangeAutonomy: vi.fn(),
      historyTexts: []
    };
    rerender(<ChatComposer {...baseComposerProps} />);
    const sendButton = screen.getByRole('button', { name: /发送/ });
    expect(sendButton).not.toBeDisabled();
    fireEvent.click(sendButton);
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('send', ''));
    expect(screen.getByText('big.pdf')).toBeTruthy();
  });

  it('shows non-blocking transfer dock progress and cancels running transfers', async () => {
    const { calls } = installFetch(
      baseRoutes({
        'GET /api/peer-transfer/transfers': () => ({
          transfers: [
            {
              id: 'xfr_1',
              kind: 'p2p-transfer',
              status: 'running',
              targetMachineId: 'mch_vps',
              sourcePath: 'big.bin',
              targetScope: 'downloads',
              targetDir: '',
              fileName: 'big.bin',
              direction: 'send',
              isDirectory: false,
              relay: false,
              bytesTotal: 200,
              bytesTransferred: 100,
              speedBps: 50,
              progress: 0.5,
              queuedAt: NOW
            }
          ]
        }),
        'POST /api/peer-transfer/transfers/xfr_1/cancel': () => ({ cancelled: true })
      })
    );
    render(<TransferDock />);
    const dock = await screen.findByTestId('transfer-dock');
    expect(await within(dock).findByRole('progressbar', { name: /传输进度 big\.bin/ })).toBeTruthy();
    expect(dock.textContent).toContain('50%');
    fireEvent.click(within(dock).getByRole('button', { name: /取消/ }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'POST' && call.path === '/api/peer-transfer/transfers/xfr_1/cancel'
        )
      ).toBe(true)
    );
  });

  it('adds download / upload / send-to-other-machine controls in WorkspaceDrawer', async () => {
    const { calls } = installFetch(
      baseRoutes({
        'GET /api/federation/status': () => FEDERATED_STATUS,
        'GET /api/federation/panorama': () => buildPanorama(),
        'GET /api/local-apps': () => ({
          apps: [{ id: 'cursor', name: 'Cursor', kind: 'editor', installed: true }],
          installedIds: ['cursor'],
          platform: 'darwin'
        }),
        'POST /api/peer-transfer/transfers': () => ({ transfer: { id: 'xfr_1' }, transferId: 'xfr_1' }),
        'GET /api/peer-transfer/downloads/workspace/chat-1': () => ({ ok: true }),
        'POST /api/peer-transfer/uploads/workspace/chat-1': () => ({ uploaded: true, archive: false })
      })
    );
    render(
      <WorkspaceDrawer
        open
        chatId="chat-1"
        authMode="local_loopback"
        cwd="/tmp/project"
        onClose={vi.fn()}
        onQuoteFile={vi.fn()}
      />
    );
    expect(await screen.findByRole('button', { name: /上传文件/ })).not.toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /README\.md/ }));
    const preview = await screen.findByTestId('file-preview');
    expect(within(preview).getByRole('button', { name: '下载到当前设备' })).toBeTruthy();
    fireEvent.click(within(preview).getByRole('button', { name: '发送到其他机器…' }));
    const dialog = await screen.findByRole('dialog', { name: '发送到其他机器' });
    fireEvent.click(within(dialog).getByRole('button', { name: '发送到 VPS 云端' }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'POST' &&
            call.path === '/api/peer-transfer/transfers' &&
            (call.body as Record<string, unknown>).targetMachineId === 'mch_vps'
        )
      ).toBe(true)
    );
    const file = new File(['upload'], 'new.txt', { type: 'text/plain' });
    fireEvent.change(screen.getByLabelText('上传工作区文件'), { target: { files: [file] } });
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'POST' &&
            call.path === '/api/peer-transfer/uploads/workspace/chat-1'
        )
      ).toBe(true)
    );
  });

  it('creates a draft chat on the selected remote machine through the single-hop proxy', async () => {
    const remoteChat = {
      id: 'chat-remote',
      sessionId: 'chat-remote',
      title: 'hello remote',
      pinned: false,
      archived: false,
      createdAt: NOW,
      updatedAt: NOW,
      runtimeId: 'claude',
      cwd: '/srv/app',
      workspaceCwd: '/srv/app',
      profileId: 'assistant',
      model: null,
      effort: null,
      turnCount: 0,
      running: false,
      status: 'idle' as const,
      parentChatId: null,
      spaceId: null,
      demandId: null,
      subtopicId: null,
      subtopic: null,
      branch: null,
      worktreePath: null,
      repoRoot: null,
      isWorktree: false,
      roleKind: null,
      unbound: false
    };
    const detail = {
      chat: remoteChat,
      state: {
        sessionId: 'chat-remote',
        runtimeId: 'claude',
        cwd: '/srv/app',
        profileId: 'assistant',
        model: null,
        effort: null,
        turnCount: 0,
        nativeCursors: {},
        queuedInputs: [],
        createdAt: NOW,
        updatedAt: NOW
      },
      running: false,
      ledger: [],
      latestEventSeq: 0,
      pendingAskUser: null,
      queuedInputs: []
    };
    const { calls } = installFetch(
      baseRoutes({
        'GET /api/federation/status': () => FEDERATED_STATUS,
        'GET /api/federation/panorama': () => buildPanorama(),
        'POST /api/m/mch_vps/api/chats': () => ({
          chat: remoteChat,
          state: detail.state,
          id: 'chat-remote',
          sessionId: 'chat-remote'
        }),
        'POST /api/m/mch_vps/api/chats/chat-remote/messages': () => ({
          mode: 'started',
          sessionId: 'chat-remote'
        }),
        'GET /api/m/mch_vps/api/chats/chat-remote': () => detail
      })
    );
    render(<WorkbenchShell />);
    fireEvent.click(await screen.findByRole('button', { name: '新建对话' }));
    const picker = await screen.findByRole('group', { name: '目标机器' });
    fireEvent.click(within(picker).getByRole('button', { name: /VPS 云端/ }));
    fireEvent.change(screen.getByLabelText('新对话消息内容'), {
      target: { value: 'hello remote' }
    });
    fireEvent.click(screen.getByRole('button', { name: /发送第一条消息/ }));
    await waitFor(() =>
      expect(
        calls.some(
          (call) => call.method === 'POST' && call.path === '/api/m/mch_vps/api/chats'
        )
      ).toBe(true)
    );
    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'POST' &&
            call.path === '/api/m/mch_vps/api/chats/chat-remote/messages' &&
            (call.body as Record<string, unknown>).text === 'hello remote'
        )
      ).toBe(true)
    );
  });
});

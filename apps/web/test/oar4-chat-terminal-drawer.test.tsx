// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { useLayoutEffect } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ChatSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../src/features/chat/types.js';
import type { InteractiveTerminalSnapshot } from '../src/features/terminals/types.js';
import { ApiError } from '../src/shared/api/client.js';
import { Sidebar } from '../src/app/Sidebar.js';
import { clearPendingDrawerTerminalCreates } from '../src/features/chat/ChatProjectTerminalDrawer.js';

const api = vi.hoisted(() => ({
  getChat: vi.fn(),
  listInputs: vi.fn(),
  getRecords: vi.fn(),
  getProjectContext: vi.fn(),
  listInteractiveTerminals: vi.fn(),
  createInteractiveTerminal: vi.fn(),
  closeInteractiveTerminal: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      getChat: api.getChat,
      listInputs: api.listInputs,
      getRecords: api.getRecords,
      getProjectContext: api.getProjectContext,
      listInteractiveTerminals: api.listInteractiveTerminals,
      createInteractiveTerminal: api.createInteractiveTerminal,
      closeInteractiveTerminal: api.closeInteractiveTerminal
    }
  };
});

class FakeEventSource {
  readonly url: string;
  close = vi.fn();
  addEventListener = vi.fn();
  removeEventListener = vi.fn();
  constructor(url: string) {
    this.url = url;
  }
}

const { ChatProjectTerminalDrawer } = await import('../src/features/chat/ChatProjectTerminalDrawer.js');
const { ChatWorkspace } = await import('../src/features/chat/ChatWorkspace.js');

const chat: ChatSummary = {
  chatId: 'chat-oar4-1',
  title: 'OAR-4 对话测试',
  roleId: 'role-oar4-1',
  status: 'active',
  directory: '/tmp/workspace-oar4',
  settings: {},
  revision: 1,
  createdAt: '2026-12-03T00:00:00.000Z',
  updatedAt: '2026-12-03T00:00:00.000Z',
  queuePaused: false
};

const role: RoleSummary = {
  roleId: 'role-oar4-1',
  name: '架构助手',
  description: '',
  instructions: '',
  revision: 1,
  createdAt: '2026-12-03T00:00:00.000Z',
  updatedAt: '2026-12-03T00:00:00.000Z',
  archived: false,
  runtimeConfigId: 'rc-oar4-1',
  resources: [],
  missing: [],
  runnable: true
};

const config: RuntimeConfigSummary = {
  runtimeConfigId: 'rc-oar4-1',
  name: 'Codex 本机',
  description: '',
  runtimeId: 'rt-codex-1',
  revision: 1,
  createdAt: '2026-12-03T00:00:00.000Z',
  updatedAt: '2026-12-03T00:00:00.000Z',
  archived: false,
  authSource: 'native_current',
  credentialIds: [],
  missing: [],
  runnable: true
};

const codexRuntime: RuntimeInstallation = {
  runtimeId: 'rt-codex-1',
  kind: 'codex',
  executablePath: '/opt/homebrew/bin/codex',
  version: 'v0.104.0',
  capabilities: {
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: { images: true } },
    interactiveTerminal: { status: 'supported', reasonCode: 'interactive_terminal_supported', constraints: {} }
  },
  registeredAt: '2026-12-01T00:00:00.000Z'
};

const dshNoImagesRuntime: RuntimeInstallation = {
  runtimeId: 'rt-codex-1',
  kind: 'dsh',
  executablePath: '/usr/local/bin/dsh',
  version: 'v0.2.1',
  capabilities: {
    execution: { status: 'supported', reasonCode: 'oar-execution', constraints: { images: false } },
    interactiveTerminal: { status: 'unsupported', reasonCode: 'protocol_adapter_no_pty', constraints: {} }
  },
  registeredAt: '2026-12-01T00:00:00.000Z'
};

const terminalSnapshot: InteractiveTerminalSnapshot = {
  terminalId: '99999999-9999-4999-8999-999999999999',
  runtimeId: codexRuntime.runtimeId,
  runtimeKind: 'codex',
  workspaceDirectory: '/tmp/workspace-oar4',
  generation: 1,
  identity: { coreId: 'core-1', address: 't1', pid: 4321, createdMs: 1700000000000 },
  state: 'live',
  cols: 100,
  rows: 30,
  nativeStatus: 'idle',
  turn: 0,
  exitCode: null,
  signal: null,
  exitReason: null,
  control: null,
  createdAt: '2026-12-03T00:00:00.000Z',
  closedAt: null
};

beforeEach(() => {
  vi.stubGlobal('EventSource', FakeEventSource);
  api.getChat.mockResolvedValue(chat);
  api.listInputs.mockResolvedValue([]);
  api.getRecords.mockResolvedValue({ records: [], nextSequence: 0, hasMore: false });
  api.getProjectContext.mockResolvedValue({ authorized: true, root: '/tmp/workspace-oar4' });
  api.listInteractiveTerminals.mockResolvedValue([terminalSnapshot]);
  api.createInteractiveTerminal.mockResolvedValue(terminalSnapshot);
  api.closeInteractiveTerminal.mockResolvedValue({ ...terminalSnapshot, state: 'closed' });
});

afterEach(() => {
  cleanup();
  clearPendingDrawerTerminalCreates();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('OAR-4 5-item sidebar, chat project terminal drawer & dynamic image guidance', () => {
  it('distills primary sidebar to 6 items and highlights terminals separately', () => {
    const { rerender } = render(
      <Sidebar
        active="runtime-configs"
        onOpenChats={() => undefined}
        onOpenRoles={() => undefined}
        onOpenSkills={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenConnections={() => undefined}
      />
    );
    const navButtons = screen.getByRole('navigation', { name: '主导航' }).querySelectorAll('button');
    expect(navButtons).toHaveLength(6);
    expect(screen.getByRole('button', { name: '对话' })).toBeVisible();
    expect(screen.getByRole('button', { name: '智能体' })).toBeVisible();
    expect(screen.getByRole('button', { name: '运行时' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('button', { name: '终端' })).toBeVisible();
    expect(screen.getByRole('button', { name: '连接与凭据' })).toBeVisible();
    expect(screen.getByRole('button', { name: '技能库' })).toBeVisible();
    expect(screen.queryByRole('button', { name: '运行配置' })).not.toBeInTheDocument();
    // OAR4-R1-08: honest static subtitle, no fabricated live online green dot or copy
    expect(screen.getByText('本地工作台')).toBeVisible();
    expect(screen.queryByText('本机引擎在线')).not.toBeInTheDocument();
    expect(document.querySelector('.sidebar-brand__dot')).toBeNull();

    rerender(
      <Sidebar
        active="terminals"
        onOpenChats={() => undefined}
        onOpenRoles={() => undefined}
        onOpenSkills={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenConnections={() => undefined}
      />
    );
    expect(screen.getByRole('button', { name: '终端' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('button', { name: '对话' })).not.toHaveAttribute('aria-current');
  });

  it('keeps >_ project terminal drawer collapsed on mount with zero requests, loads on open, and never POSTs /close when collapsed or unmounted', async () => {
    const user = userEvent.setup();
    const onOpenTerminal = vi.fn();

    const { unmount } = render(
      <ChatWorkspace
        chat={chat}
        role={role}
        roles={[role]}
        configs={[config]}
        runtimes={[codexRuntime]}
        onChatChanged={() => undefined}
        onArchive={async () => undefined}
        onOpenTerminal={onOpenTerminal}
      />
    );

    await waitFor(() => expect(api.getChat).toHaveBeenCalled());
    // Collapsed by default: zero terminal list calls!
    expect(api.listInteractiveTerminals).not.toHaveBeenCalled();

    const trigger = screen.getByRole('button', { name: '项目终端' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await user.click(trigger);

    await waitFor(() => expect(api.listInteractiveTerminals).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('region', { name: '项目终端抽屉' })).toBeVisible();
    expect(screen.getByText(/workspace-oar4 · t1/)).toBeVisible();
    expect(screen.getByRole('button', { name: '新建 Codex 终端' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: '完整视图' }));
    expect(onOpenTerminal).toHaveBeenCalledWith(terminalSnapshot);

    // Collapsing drawer and unmounting workspace must NEVER call POST /close,
    // and closing via drawer close button restores focus to the trigger button (OAR4-R1-10)
    await user.click(screen.getByRole('button', { name: '收起项目终端抽屉' }));
    expect(screen.queryByRole('region', { name: '项目终端抽屉' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
    unmount();
    expect(api.closeInteractiveTerminal).not.toHaveBeenCalled();
  });

  it('preserves pending create operationId across 409 operation_in_progress, 502, and drawer close/reopen until retry or explicit abandon (OAR4-R1-01)', async () => {
    const user = userEvent.setup();
    api.listInteractiveTerminals.mockResolvedValue([]);
    api.createInteractiveTerminal
      .mockRejectedValueOnce(new ApiError(409, 'operation_in_progress', '同一操作仍在执行中'))
      .mockRejectedValueOnce(new ApiError(502, 'interactive_terminal_unavailable', '终端后端暂时不可用'))
      .mockResolvedValueOnce(terminalSnapshot);

    render(
      <ChatWorkspace
        chat={chat}
        role={role}
        roles={[role]}
        configs={[config]}
        runtimes={[codexRuntime]}
        onChatChanged={() => undefined}
        onArchive={async () => undefined}
      />
    );

    await waitFor(() => expect(api.getChat).toHaveBeenCalled());
    const trigger = screen.getByRole('button', { name: '项目终端' });
    await user.click(trigger);
    await waitFor(() => expect(api.listInteractiveTerminals).toHaveBeenCalledTimes(1));

    await user.click(screen.getByRole('button', { name: '新建 Codex 终端' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '用原操作重试' })).toBeVisible());
    expect(screen.getByRole('button', { name: '新建 Codex 终端' })).toBeDisabled();

    const firstCall = api.createInteractiveTerminal.mock.calls[0]![0] as {
      runtimeId: string;
      directory: string;
      operationId: string;
    };
    expect(firstCall.runtimeId).toBe(codexRuntime.runtimeId);
    expect(firstCall.directory).toBe(chat.directory);
    expect(firstCall.operationId).toBeTruthy();

    // Retry once -> 502 keeps exact same operationId
    await user.click(screen.getByRole('button', { name: '用原操作重试' }));
    await waitFor(() => expect(api.createInteractiveTerminal).toHaveBeenCalledTimes(2));
    expect(api.createInteractiveTerminal.mock.calls[1]![0]).toEqual(firstCall);

    // Close drawer -> focus returns to trigger, NEVER calls POST /close
    await user.click(screen.getByRole('button', { name: '收起项目终端抽屉' }));
    expect(document.activeElement).toBe(trigger);
    expect(api.closeInteractiveTerminal).not.toHaveBeenCalled();

    // Reopen drawer -> unresolved state and exact operationId are restored
    await user.click(trigger);
    expect(await screen.findByRole('button', { name: '用原操作重试' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '用原操作重试' }));
    await waitFor(() => expect(api.createInteractiveTerminal).toHaveBeenCalledTimes(3));
    expect(api.createInteractiveTerminal.mock.calls[2]![0]).toEqual(firstCall);
    expect(api.closeInteractiveTerminal).not.toHaveBeenCalled();
  });

  it('allocates a fresh operationId only after explicit abandon of an unresolved create', async () => {
    const user = userEvent.setup();
    api.listInteractiveTerminals.mockResolvedValue([]);
    api.createInteractiveTerminal
      .mockRejectedValueOnce(new ApiError(409, 'terminal_operation_ambiguous', '操作结果未决'))
      .mockResolvedValueOnce(terminalSnapshot);

    render(
      <ChatWorkspace
        chat={chat}
        role={role}
        roles={[role]}
        configs={[config]}
        runtimes={[codexRuntime]}
        onChatChanged={() => undefined}
        onArchive={async () => undefined}
      />
    );

    await waitFor(() => expect(api.getChat).toHaveBeenCalled());
    await user.click(screen.getByRole('button', { name: '项目终端' }));
    await waitFor(() => expect(api.listInteractiveTerminals).toHaveBeenCalledTimes(1));

    await user.click(screen.getByRole('button', { name: '新建 Codex 终端' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '放弃未决创建' })).toBeVisible());
    const firstOpId = (api.createInteractiveTerminal.mock.calls[0]![0] as { operationId: string }).operationId;

    await user.click(screen.getByRole('button', { name: '放弃未决创建' }));
    expect(screen.queryByRole('button', { name: '用原操作重试' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '新建 Codex 终端' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: '新建 Codex 终端' }));
    await waitFor(() => expect(api.createInteractiveTerminal).toHaveBeenCalledTimes(2));
    const secondOpId = (api.createInteractiveTerminal.mock.calls[1]![0] as { operationId: string }).operationId;
    expect(secondOpId).not.toBe(firstOpId);
  });

  it('keeps in-flight create locked across drawer close/reopen and delivers late 409 unresolved state with original operationId (OAR4-R1-01)', async () => {
    const user = userEvent.setup();
    const onOpenTerminal = vi.fn();
    api.listInteractiveTerminals.mockResolvedValue([]);
    let rejectFirstCreate!: (err: unknown) => void;
    api.createInteractiveTerminal
      .mockImplementationOnce(
        () =>
          new Promise<InteractiveTerminalSnapshot>((_resolve, reject) => {
            rejectFirstCreate = reject;
          })
      )
      .mockResolvedValueOnce(terminalSnapshot);

    render(
      <ChatWorkspace
        chat={chat}
        role={role}
        roles={[role]}
        configs={[config]}
        runtimes={[codexRuntime]}
        onChatChanged={() => undefined}
        onArchive={async () => undefined}
        onOpenTerminal={onOpenTerminal}
      />
    );

    await waitFor(() => expect(api.getChat).toHaveBeenCalled());
    const trigger = screen.getByRole('button', { name: '项目终端' });
    await user.click(trigger);
    await waitFor(() => expect(api.listInteractiveTerminals).toHaveBeenCalledTimes(1));

    // Start create while POST stays pending
    await user.click(screen.getByRole('button', { name: '新建 Codex 终端' }));
    expect(api.createInteractiveTerminal).toHaveBeenCalledTimes(1);
    const firstCall = api.createInteractiveTerminal.mock.calls[0]![0] as {
      runtimeId: string;
      directory: string;
      operationId: string;
    };
    expect(screen.getByRole('button', { name: '正在启动…' })).toBeDisabled();

    // Close and immediately reopen drawer while POST is still in flight
    await user.click(screen.getByRole('button', { name: '收起项目终端抽屉' }));
    expect(api.closeInteractiveTerminal).not.toHaveBeenCalled();
    await user.click(trigger);

    // Reopened drawer must stay locked in-flight without allowing a second create or early abandon
    const lockedBtn = await screen.findByRole('button', { name: '正在启动…' });
    expect(lockedBtn).toBeDisabled();
    expect(screen.queryByRole('button', { name: '放弃未决创建' })).not.toBeInTheDocument();
    expect(api.createInteractiveTerminal).toHaveBeenCalledTimes(1);

    // Now reject the original in-flight request with 409 operation_in_progress
    rejectFirstCreate(new ApiError(409, 'operation_in_progress', '同一操作仍在执行中'));

    // Reopened drawer automatically switches to unresolved banner holding the original operationId
    const retryBtn = await screen.findByRole('button', { name: '用原操作重试' });
    expect(retryBtn).toBeEnabled();
    await user.click(retryBtn);

    await waitFor(() => expect(api.createInteractiveTerminal).toHaveBeenCalledTimes(2));
    expect(api.createInteractiveTerminal.mock.calls[1]![0]).toEqual(firstCall);
    await waitFor(() => expect(screen.getByRole('button', { name: '独立视图' })).toBeVisible());
    await user.click(screen.getByRole('button', { name: '独立视图' }));
    expect(onOpenTerminal).toHaveBeenCalledWith(terminalSnapshot);
    expect(api.closeInteractiveTerminal).not.toHaveBeenCalled();
  });

  it('activates created terminal on reopened drawer when in-flight create resolves directly (OAR4-R1-01)', async () => {
    const user = userEvent.setup();
    const onOpenTerminal = vi.fn();
    api.listInteractiveTerminals.mockResolvedValue([]);
    let resolveFirstCreate!: (snapshot: InteractiveTerminalSnapshot) => void;
    api.createInteractiveTerminal.mockImplementationOnce(
      () =>
        new Promise<InteractiveTerminalSnapshot>((resolve) => {
          resolveFirstCreate = resolve;
        })
    );

    render(
      <ChatWorkspace
        chat={chat}
        role={role}
        roles={[role]}
        configs={[config]}
        runtimes={[codexRuntime]}
        onChatChanged={() => undefined}
        onArchive={async () => undefined}
        onOpenTerminal={onOpenTerminal}
      />
    );

    await waitFor(() => expect(api.getChat).toHaveBeenCalled());
    const trigger = screen.getByRole('button', { name: '项目终端' });
    await user.click(trigger);
    await waitFor(() => expect(api.listInteractiveTerminals).toHaveBeenCalledTimes(1));

    await user.click(screen.getByRole('button', { name: '新建 Codex 终端' }));
    await user.click(screen.getByRole('button', { name: '收起项目终端抽屉' }));
    await user.click(trigger);
    expect(await screen.findByRole('button', { name: '正在启动…' })).toBeDisabled();

    resolveFirstCreate(terminalSnapshot);

    await waitFor(() => expect(screen.getByRole('button', { name: '独立视图' })).toBeVisible());
    await user.click(screen.getByRole('button', { name: '独立视图' }));
    expect(onOpenTerminal).toHaveBeenCalledWith(terminalSnapshot);
    expect(screen.queryByRole('button', { name: '正在启动…' })).not.toBeInTheDocument();
    expect(api.closeInteractiveTerminal).not.toHaveBeenCalled();
  });

  it('does not auto-adopt another live terminal in the same directory when refreshing an unresolved create (OAR4-R2-01)', async () => {
    const user = userEvent.setup();
    const onOpenTerminal = vi.fn();
    const otherTerminal: InteractiveTerminalSnapshot = {
      ...terminalSnapshot,
      terminalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      identity: { coreId: 'core-1', address: 't-other', pid: 8888, createdMs: 1700000001000 }
    };
    api.listInteractiveTerminals
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([otherTerminal]);
    api.createInteractiveTerminal
      .mockRejectedValueOnce(new ApiError(409, 'operation_in_progress', '同一操作仍在执行中'))
      .mockResolvedValueOnce(terminalSnapshot);

    render(
      <ChatWorkspace
        chat={chat}
        role={role}
        roles={[role]}
        configs={[config]}
        runtimes={[codexRuntime]}
        onChatChanged={() => undefined}
        onArchive={async () => undefined}
        onOpenTerminal={onOpenTerminal}
      />
    );

    await waitFor(() => expect(api.getChat).toHaveBeenCalled());
    await user.click(screen.getByRole('button', { name: '项目终端' }));
    await waitFor(() => expect(api.listInteractiveTerminals).toHaveBeenCalledTimes(1));

    await user.click(screen.getByRole('button', { name: '新建 Codex 终端' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '刷新列表核对' })).toBeVisible());
    const firstCall = api.createInteractiveTerminal.mock.calls[0]![0] as {
      runtimeId: string;
      directory: string;
      operationId: string;
    };

    // Refresh shows another live terminal in the exact same directory + runtimeId
    await user.click(screen.getByRole('button', { name: '刷新列表核对' }));
    await waitFor(() => expect(screen.getByText(/workspace-oar4 · t-other/)).toBeVisible());

    // Must NOT auto-adopt otherTerminal or drop the original unresolved operationId
    expect(screen.queryByRole('button', { name: '独立视图' })).not.toBeInTheDocument();
    const retryBtn = screen.getByRole('button', { name: '用原操作重试' });
    expect(retryBtn).toBeVisible();

    await user.click(retryBtn);
    await waitFor(() => expect(api.createInteractiveTerminal).toHaveBeenCalledTimes(2));
    expect(api.createInteractiveTerminal.mock.calls[1]![0]).toEqual(firstCall);
  });

  it('switches subscription ownership at commit phase on /cd directory change so late dir-a resolution never activates in dir-b while cleanly settling dir-a (OAR4-R3-01)', async () => {
    const user = userEvent.setup();
    const onOpenTerminalFull = vi.fn();
    const terminalA: InteractiveTerminalSnapshot = {
      ...terminalSnapshot,
      terminalId: 'aaaa1111-1111-4111-8111-111111111111',
      workspaceDirectory: '/workspace/dir-a',
      identity: { coreId: 'core-1', address: 't-dir-a', pid: 5001, createdMs: 1700000001000 }
    };
    const terminalB: InteractiveTerminalSnapshot = {
      ...terminalSnapshot,
      terminalId: 'bbbb2222-2222-4222-8222-222222222222',
      workspaceDirectory: '/workspace/dir-b',
      identity: { coreId: 'core-1', address: 't-dir-b', pid: 5002, createdMs: 1700000002000 }
    };

    let resolveDirA!: (snapshot: InteractiveTerminalSnapshot) => void;
    api.listInteractiveTerminals.mockResolvedValue([]);
    api.createInteractiveTerminal
      .mockImplementationOnce(
        () =>
          new Promise<InteractiveTerminalSnapshot>((resolve) => {
            resolveDirA = resolve;
          })
      )
      .mockResolvedValueOnce(terminalB);

    let triggerDirAResolveOnCommit = false;
    function CommitTrigger() {
      useLayoutEffect(() => {
        if (triggerDirAResolveOnCommit) {
          triggerDirAResolveOnCommit = false;
          resolveDirA(terminalA);
        }
      });
      return null;
    }

    const { rerender } = render(
      <>
        <ChatProjectTerminalDrawer
          chatId="chat-cd-1"
          chatDirectory="/workspace/dir-a"
          runtimes={[codexRuntime]}
          onClose={() => undefined}
          onOpenTerminalFull={onOpenTerminalFull}
        />
        <CommitTrigger />
      </>
    );

    await waitFor(() => expect(api.listInteractiveTerminals).toHaveBeenCalledTimes(1));

    // Start in-flight create in /workspace/dir-a
    await user.click(screen.getByRole('button', { name: '新建 Codex 终端' }));
    await waitFor(() => expect(api.createInteractiveTerminal).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('button', { name: '正在启动…' })).toBeDisabled();

    // Simulate /cd /workspace/dir-b on the SAME mounted drawer instance and resolve dir-a
    // during the React commit phase (before passive useEffect cleanup would have run)
    triggerDirAResolveOnCommit = true;
    rerender(
      <>
        <ChatProjectTerminalDrawer
          chatId="chat-cd-1"
          chatDirectory="/workspace/dir-b"
          runtimes={[codexRuntime]}
          onClose={() => undefined}
          onOpenTerminalFull={onOpenTerminalFull}
        />
        <CommitTrigger />
      </>
    );
    await Promise.resolve();
    await Promise.resolve();

    // dir-b drawer must NOT activate terminalA, must show no error, and must allow independent create
    expect(screen.queryByRole('button', { name: '独立视图' })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    const createInDirB = screen.getByRole('button', { name: '新建 Codex 终端' });
    expect(createInDirB).toBeEnabled();

    await user.click(createInDirB);
    await waitFor(() => expect(api.createInteractiveTerminal).toHaveBeenCalledTimes(2));
    expect(api.createInteractiveTerminal.mock.calls[1]![0]).toMatchObject({
      runtimeId: codexRuntime.runtimeId,
      directory: '/workspace/dir-b'
    });
    await waitFor(() => expect(screen.getByRole('button', { name: '独立视图' })).toBeVisible());
    await user.click(screen.getByRole('button', { name: '独立视图' }));
    expect(onOpenTerminalFull).toHaveBeenCalledWith(terminalB);

    // Switching back to /workspace/dir-a clears dir-b's active view and shows dir-a settled cleanly (not stuck in_flight)
    rerender(
      <>
        <ChatProjectTerminalDrawer
          chatId="chat-cd-1"
          chatDirectory="/workspace/dir-a"
          runtimes={[codexRuntime]}
          onClose={() => undefined}
          onOpenTerminalFull={onOpenTerminalFull}
        />
        <CommitTrigger />
      </>
    );
    expect(screen.queryByRole('button', { name: '独立视图' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '正在启动…' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '新建 Codex 终端' })).toBeEnabled();
    expect(api.closeInteractiveTerminal).not.toHaveBeenCalled();
  });

  it('updates image attachment title dynamically from runtime capabilities instead of hardcoding Pi-only copy', async () => {
    const { rerender } = render(
      <ChatWorkspace
        chat={chat}
        role={role}
        roles={[role]}
        configs={[config]}
        runtimes={[codexRuntime]}
        onChatChanged={() => undefined}
        onArchive={async () => undefined}
      />
    );
    await waitFor(() => expect(api.getChat).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: '添加附件或引用' }));
    const attachItem = screen.getByRole('menuitem', { name: /上传附件/ });
    expect(attachItem.getAttribute('title')).toContain('Codex CLI 支持 PNG 图片输入');

    rerender(
      <ChatWorkspace
        chat={chat}
        role={role}
        roles={[role]}
        configs={[config]}
        runtimes={[dshNoImagesRuntime]}
        onChatChanged={() => undefined}
        onArchive={async () => undefined}
      />
    );
    expect(
      screen.getByRole('menuitem', { name: /上传附件/ }).getAttribute('title')
    ).toContain('不支持图片输入');
  });
});

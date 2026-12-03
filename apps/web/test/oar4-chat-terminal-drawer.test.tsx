// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ChatSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../src/features/chat/types.js';
import type { InteractiveTerminalSnapshot } from '../src/features/terminals/types.js';
import { Sidebar } from '../src/app/Sidebar.js';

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
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('OAR-4 5-item sidebar, chat project terminal drawer & dynamic image guidance', () => {
  it('distills primary sidebar to 5 items and highlights runtimes under runtime-configs', () => {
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
    const navButtons = screen.getByRole('navigation', { name: '工作台导航' }).querySelectorAll('button');
    expect(navButtons).toHaveLength(5);
    expect(screen.getByRole('button', { name: '对话' })).toBeVisible();
    expect(screen.getByRole('button', { name: '智能体' })).toBeVisible();
    expect(screen.getByRole('button', { name: '运行时' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('button', { name: '连接与凭据' })).toBeVisible();
    expect(screen.getByRole('button', { name: '技能库' })).toBeVisible();
    expect(screen.queryByRole('button', { name: '交互终端' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '运行配置' })).not.toBeInTheDocument();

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
    expect(screen.getByRole('button', { name: '对话' })).toHaveAttribute('aria-current', 'page');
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

    // Collapsing drawer and unmounting workspace must NEVER call POST /close
    await user.click(screen.getByRole('button', { name: '收起项目终端抽屉' }));
    expect(screen.queryByRole('region', { name: '项目终端抽屉' })).not.toBeInTheDocument();
    unmount();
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
    const attachButton = screen.getByRole('button', { name: '添加附件' });
    expect(attachButton.getAttribute('title')).toContain('Codex CLI 支持 PNG 图片输入');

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
    expect(attachButton.getAttribute('title')).toContain('不支持图片输入');
  });
});

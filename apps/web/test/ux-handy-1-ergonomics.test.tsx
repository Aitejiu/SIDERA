// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  browseWorkspaceDirectories: vi.fn(),
  pickSystemPath: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      browseWorkspaceDirectories: api.browseWorkspaceDirectories,
      pickSystemPath: api.pickSystemPath
    }
  };
});

const {
  WorkspaceDirectoryPicker,
  isMacPlatform
} = await import('../src/features/chat/WorkspaceDirectoryPicker.js');
const { ChatDraftHero } = await import('../src/features/chat/ChatDraftHero.js');
const { RoleGeneralTab } = await import('../src/features/roles/RoleGeneralTab.js');
const { ChatWorkspaceDrawer } = await import('../src/features/chat/ChatWorkspaceDrawer.js');
const { McpServerDialog } = await import('../src/features/roles/McpServerDialog.js');
const {
  expandHomeInput,
  mergeRecentWorkspaces,
  readRecentWorkspaces,
  recordRecentWorkspace
} = await import('../src/features/chat/recentWorkspaces.js');
const {
  pickDefaultRuntimeModel,
  reconcileEffortForModel
} = await import('../src/features/roles/RuntimeModelSelectors.js');

const RUNTIME_ID = 'rt-ux-handy';
const ROLE_ID = 'role-ux-handy';
const CONFIG_ID = 'cfg-ux-handy';

const RUNTIME: RuntimeInstallation = {
  runtimeId: RUNTIME_ID,
  kind: 'opencode',
  executablePath: '/opt/opencode',
  version: '2.4.6',
  capabilities: {
    execution: { status: 'supported', reasonCode: 'ok', constraints: { images: true } },
    permissionModes: {
      status: 'supported',
      reasonCode: 'ok',
      constraints: { supportedModes: ['full-access', 'plan'], defaultMode: 'full-access' }
    }
  },
  registeredAt: '2026-12-10T00:00:00.000Z'
};

const STATUS: RuntimeNativeStatus = {
  runtimeId: RUNTIME_ID,
  executablePath: '/opt/opencode',
  executableVersion: '2.4.6',
  checkedAt: '2026-12-10T00:00:00.000Z',
  models: [{ providerId: 'opencode', modelId: 'default', isDefault: true }],
  auth: { providerId: 'opencode', status: 'present' }
};

const ROLE: RoleSummary = {
  roleId: ROLE_ID,
  name: 'UX 助手',
  description: 'dogfood',
  instructions: '',
  revision: 1,
  createdAt: '2026-12-10T00:00:00.000Z',
  updatedAt: '2026-12-10T00:00:00.000Z',
  archived: false,
  runtimeConfigId: CONFIG_ID,
  resources: [],
  missing: [],
  runnable: true
};

const CONFIG: RuntimeConfigSummary = {
  runtimeConfigId: CONFIG_ID,
  name: 'UX 配置',
  description: '',
  runtimeId: RUNTIME_ID,
  revision: 1,
  createdAt: '2026-12-10T00:00:00.000Z',
  updatedAt: '2026-12-10T00:00:00.000Z',
  archived: false,
  authSource: 'native_current',
  credentialIds: [],
  missing: [],
  runnable: true
};

beforeEach(() => {
  api.browseWorkspaceDirectories.mockReset();
  api.pickSystemPath.mockReset();
  localStorage.clear();
  api.browseWorkspaceDirectories.mockResolvedValue({
    authorized: true,
    currentPath: '/Users/me',
    parentPath: null,
    roots: [{ name: 'me', path: '/Users/me' }],
    directories: [],
    homeDirectory: '/Users/me',
    quickLocations: [
      { label: '主目录', path: '/Users/me' },
      { label: '桌面', path: '/Users/me/Desktop' }
    ]
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('UX-HANDY-1 recent workspace and home helpers', () => {
  it('records, deduplicates and merges recent workspaces with chat directories', () => {
    recordRecentWorkspace('/repos/a');
    recordRecentWorkspace('/repos/b');
    recordRecentWorkspace('/repos/a');
    expect(readRecentWorkspaces()).toEqual(['/repos/a', '/repos/b']);
    expect(
      mergeRecentWorkspaces(readRecentWorkspaces(), [
        { directory: '/repos/c' },
        { directory: '/repos/b' }
      ])
    ).toEqual(['/repos/a', '/repos/b', '/repos/c']);
  });

  it('expands ~ and ~/ paths only when a home directory is authorized', () => {
    expect(expandHomeInput('~', '/Users/me')).toBe('/Users/me');
    expect(expandHomeInput('~/Projects/app', '/Users/me/')).toBe('/Users/me/Projects/app');
    expect(expandHomeInput('~/Projects/app', null)).toBe('~/Projects/app');
    expect(expandHomeInput('/absolute/path', '/Users/me')).toBe('/absolute/path');
  });

  it('defaults model effort to follow-default instead of low', () => {
    const model = { providerId: 'p', modelId: 'm', efforts: ['low', 'high'] };
    expect(pickDefaultRuntimeModel([model], 'p').effort).toBe('');
    expect(reconcileEffortForModel('', model)).toBe('');
  });
});

describe('UX-HANDY-1 portal directory picker', () => {
  it('renders the picker in a fixed portal clamped to the viewport', async () => {
    const user = userEvent.setup();
    const originalWidth = window.innerWidth;
    const originalHeight = window.innerHeight;
    window.innerWidth = 390;
    window.innerHeight = 844;
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function mockRect(this: HTMLElement) {
        if (this.classList.contains('composer-dir-pill')) {
          return new DOMRect(210, 748, 86, 28);
        }
        return new DOMRect(0, 0, 0, 0);
      });
    try {
      render(<WorkspaceDirectoryPicker value="/repos/workbench" onSelect={vi.fn()} />);
      await user.click(screen.getByRole('button', { name: '选择工作区目录' }));
      const dialog = await screen.findByRole('dialog', { name: '工作区目录选择' });
      expect(dialog.parentElement).toBe(document.body);
      expect(dialog).toHaveStyle({ position: 'fixed' });
      const left = Number.parseFloat(dialog.style.left);
      const width = Number.parseFloat(dialog.style.width);
      expect(left).toBeGreaterThanOrEqual(12);
      expect(left + width).toBeLessThanOrEqual(390 - 12);
      expect(width).toBeLessThanOrEqual(390 - 24);
      expect(isMacPlatform('Mozilla/5.0 (Macintosh)', 'MacIntel')).toBe(true);
      expect(isMacPlatform('Mozilla/5.0 (X11; Linux x86_64)', 'Linux x86_64')).toBe(false);
    } finally {
      rectSpy.mockRestore();
      window.innerWidth = originalWidth;
      window.innerHeight = originalHeight;
    }
  });

  it('opens the native picker with the safe request and commits the selected path', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn(async () => true);
    api.pickSystemPath.mockResolvedValue({
      cancelled: false,
      path: '/Users/me/picked',
      authorized: true
    });
    render(<WorkspaceDirectoryPicker value="/repos/workbench" onSelect={onSelect} />);
    await user.click(screen.getByRole('button', { name: '选择工作区目录' }));
    await screen.findByRole('dialog', { name: '工作区目录选择' });
    await user.click(screen.getByRole('button', { name: /访达选择…|系统窗口选择…/ }));
    await waitFor(() => expect(api.pickSystemPath).toHaveBeenCalledTimes(1));
    expect(api.pickSystemPath).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'directory',
        authorizeWorkspace: true,
        prompt: '选择项目文件夹'
      })
    );
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith('/Users/me/picked'));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '工作区目录选择' })).toBeNull()
    );
  });

  it('expands ~/ input with the authorized home directory before committing', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn(async () => true);
    render(<WorkspaceDirectoryPicker onSelect={onSelect} />);
    await user.click(screen.getByRole('button', { name: '选择工作区目录' }));
    const dialog = await screen.findByRole('dialog', { name: '工作区目录选择' });
    const input = within(dialog).getByLabelText('输入工作区绝对路径');
    await user.type(input, '~/Projects/app');
    await user.click(within(dialog).getByRole('button', { name: '确定' }));
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith('/Users/me/Projects/app'));
  });

  it('explains when ~ cannot be expanded because home is not authorized', async () => {
    const user = userEvent.setup();
    api.browseWorkspaceDirectories.mockResolvedValue({
      authorized: false,
      currentPath: null,
      parentPath: null,
      roots: [],
      directories: []
    });
    render(<WorkspaceDirectoryPicker onSelect={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: '选择工作区目录' }));
    const dialog = await screen.findByRole('dialog', { name: '工作区目录选择' });
    await user.type(within(dialog).getByLabelText('输入工作区绝对路径'), '~/Projects');
    await user.click(within(dialog).getByRole('button', { name: '确定' }));
    expect(
      within(dialog).getByText(/当前未开放主目录快捷展开/)
    ).toBeVisible();
  });
});

describe('UX-HANDY-1 workspace drawer no-directory state', () => {
  it('hides the filter and offers the shared directory picker', async () => {
    const user = userEvent.setup();
    render(
      <ChatWorkspaceDrawer
        chatId="11111111-1111-4111-8111-111111111111"
        chatDirectory={undefined}
        workspaceSummary={null}
        summaryState="ready"
        summaryError={null}
        open
        isOverlay
        activeTab="tree"
        onTabChange={vi.fn()}
        onRefresh={vi.fn()}
        refreshToken={0}
        projectRefs={[]}
        onInsertPath={vi.fn()}
        onAddProjectRef={vi.fn()}
        onClose={vi.fn()}
        onSelectDirectory={vi.fn()}
        recentDirectories={['/repos/recent']}
      />
    );
    expect(screen.queryByRole('searchbox', { name: '筛选工作区文件' })).toBeNull();
    const trigger = screen.getByRole('button', { name: '选择工作区目录' });
    expect(trigger).toHaveTextContent('选择项目文件夹…');
    await user.click(trigger);
    expect(await screen.findByRole('dialog', { name: '工作区目录选择' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'recent' })).toBeVisible();
  });
});

describe('UX-HANDY-1 MCP cwd picker', () => {
  it('fills the MCP working directory from the native picker', async () => {
    const user = userEvent.setup();
    api.pickSystemPath.mockResolvedValue({
      cancelled: false,
      path: '/Users/me/mcp-work',
      authorized: false
    });
    render(<McpServerDialog credentials={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: '选择目录…' }));
    await waitFor(() => expect(api.pickSystemPath).toHaveBeenCalledTimes(1));
    expect(api.pickSystemPath).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'directory',
        authorizeWorkspace: false,
        prompt: '选择 MCP 服务工作目录'
      })
    );
    expect(
      (screen.getByPlaceholderText(/留空使用默认目录/) as HTMLInputElement).value
    ).toBe('/Users/me/mcp-work');
  });
});

describe('UX-HANDY-1 zero-agent quick start and defaults', () => {
  it('offers a one-click ready CLI start and a custom agent entry when no agent exists', async () => {
    const user = userEvent.setup();
    const onQuickStartWithRuntime = vi.fn();
    render(
      <ChatDraftHero
        roles={[]}
        configs={[]}
        runtimes={[RUNTIME]}
        runtimeStatuses={{ [RUNTIME_ID]: STATUS }}
        loading={false}
        error={null}
        canCancel={false}
        onOpenCreateRole={vi.fn()}
        onQuickStartWithRuntime={onQuickStartWithRuntime}
        onCreated={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    expect(screen.getByText('没有可用智能体。')).toBeVisible();
    expect(screen.queryByRole('button', { name: '返回' })).toBeNull();
    await user.click(screen.getByRole('button', { name: '使用 OpenCode 立即开始' }));
    expect(onQuickStartWithRuntime).toHaveBeenCalledWith(RUNTIME);
    expect(screen.getByRole('button', { name: '自定义新建智能体…' })).toBeVisible();
  });

  it('shows 默认（完全访问） instead of 请选择 and patches back to null', async () => {
    const user = userEvent.setup();
    const patch = vi.fn();
    render(
      <RoleGeneralTab
        role={ROLE}
        configs={[CONFIG]}
        runtimes={[RUNTIME]}
        runtimeStatuses={{ [RUNTIME_ID]: STATUS }}
        chats={[]}
        patch={patch}
        switchRoleRuntime={vi.fn(async () => undefined)}
        flush={vi.fn(async () => null)}
        onOpenChat={() => undefined}
        onChatWithRole={() => undefined}
      />
    );
    const trigger = await screen.findByRole('combobox', { name: '执行权限策略' });
    expect(trigger).toHaveTextContent('默认（完全访问）');
    await user.click(trigger);
    const option = await screen.findByRole('option', { name: /^默认（完全访问）/ });
    expect(option).toHaveTextContent('默认直接执行文件修改与终端命令');
    await user.click(option);
    expect(patch).toHaveBeenCalledWith({ permissionMode: null });
  });
});

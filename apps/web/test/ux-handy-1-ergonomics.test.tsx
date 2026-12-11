// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  pickSystemPath: vi.fn(),
  listChats: vi.fn(),
  listRoles: vi.fn(),
  listRuntimeConfigs: vi.fn(),
  listRuntimesWithPreferences: vi.fn(),
  listCredentials: vi.fn(),
  listResources: vi.fn(),
  nativeStatus: vi.fn(),
  createRuntimeConfig: vi.fn(),
  createRole: vi.fn(),
  runtimeKindUsage: vi.fn(),
  discoverRuntimes: vi.fn(),
  syncRuntimes: vi.fn(),
  setPreferredRuntime: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      browseWorkspaceDirectories: api.browseWorkspaceDirectories,
      pickSystemPath: api.pickSystemPath,
      listChats: api.listChats,
      listRoles: api.listRoles,
      listRuntimeConfigs: api.listRuntimeConfigs,
      listRuntimesWithPreferences: api.listRuntimesWithPreferences,
      listCredentials: api.listCredentials,
      listResources: api.listResources,
      nativeStatus: api.nativeStatus,
      createRuntimeConfig: api.createRuntimeConfig,
      createRole: api.createRole,
      runtimeKindUsage: api.runtimeKindUsage,
      discoverRuntimes: api.discoverRuntimes,
      syncRuntimes: api.syncRuntimes,
      setPreferredRuntime: api.setPreferredRuntime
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
const { RuntimesPage } = await import('../src/features/runtimes/RuntimesPage.js');
const { App } = await import('../src/App.js');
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
  for (const mock of Object.values(api)) mock.mockReset();
  localStorage.clear();
  window.history.replaceState({}, '', '/');
  api.listChats.mockResolvedValue([]);
  api.listRoles.mockResolvedValue([]);
  api.listRuntimeConfigs.mockResolvedValue([]);
  api.listRuntimesWithPreferences.mockResolvedValue({
    installations: [RUNTIME],
    preferences: {}
  });
  api.listCredentials.mockResolvedValue([]);
  api.listResources.mockResolvedValue([]);
  api.nativeStatus.mockResolvedValue(STATUS);
  api.createRuntimeConfig.mockResolvedValue(CONFIG);
  api.createRole.mockResolvedValue(ROLE);
  api.runtimeKindUsage.mockRejectedValue(new Error('usage not needed'));
  api.discoverRuntimes.mockResolvedValue({ candidates: [], syncedAt: null });
  api.syncRuntimes.mockResolvedValue({ installations: [RUNTIME], preferences: {} });
  api.setPreferredRuntime.mockResolvedValue({});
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
  window.history.replaceState({}, '', '/');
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
      const dialog = await screen.findByRole('dialog', { name: '选择工作区目录' });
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
    await screen.findByRole('dialog', { name: '选择工作区目录' });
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
      expect(screen.queryByRole('dialog', { name: '选择工作区目录' })).toBeNull()
    );
  });

  it('expands ~/ input with the authorized home directory before committing', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn(async () => true);
    render(<WorkspaceDirectoryPicker onSelect={onSelect} />);
    await user.click(screen.getByRole('button', { name: '选择工作区目录' }));
    const dialog = await screen.findByRole('dialog', { name: '选择工作区目录' });
    const input = within(dialog).getByLabelText('自定义工作区绝对路径');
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
    const dialog = await screen.findByRole('dialog', { name: '选择工作区目录' });
    await user.type(within(dialog).getByLabelText('自定义工作区绝对路径'), '~/Projects');
    await user.click(within(dialog).getByRole('button', { name: '确定' }));
    expect(
      within(dialog).getByText(/当前未开放主目录快捷展开/)
    ).toBeVisible();
  });
  it('auto-loads the home directory when the first browse has no current path', async () => {
    const user = userEvent.setup();
    api.browseWorkspaceDirectories.mockReset();
    api.browseWorkspaceDirectories
      .mockResolvedValueOnce({
        authorized: true,
        currentPath: null,
        parentPath: null,
        roots: [{ name: 'me', path: '/Users/me' }],
        directories: [],
        homeDirectory: '/Users/me'
      })
      .mockResolvedValueOnce({
        authorized: true,
        currentPath: '/Users/me',
        parentPath: null,
        roots: [{ name: 'me', path: '/Users/me' }],
        directories: [{ name: 'Projects', path: '/Users/me/Projects' }],
        homeDirectory: '/Users/me'
      });
    render(<WorkspaceDirectoryPicker onSelect={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: '选择工作区目录' }));
    const dialog = await screen.findByRole('dialog', { name: '选择工作区目录' });
    await waitFor(() => expect(api.browseWorkspaceDirectories).toHaveBeenCalledTimes(2));
    expect(api.browseWorkspaceDirectories).toHaveBeenLastCalledWith('/Users/me', expect.anything());
    expect(await within(dialog).findByRole('button', { name: 'Projects' })).toBeVisible();
    expect(within(dialog).queryByText(/当前目录下没有更多子文件夹/)).toBeNull();
  });

  it('restores focus after a non-interactive tabIndex=-1 blank click', async () => {
    const user = userEvent.setup();
    render(<WorkspaceDirectoryPicker onSelect={vi.fn()} />);
    const trigger = screen.getByRole('button', { name: '选择工作区目录' });
    await user.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: '选择工作区目录' });
    const input = within(dialog).getByLabelText('自定义工作区绝对路径');
    input.focus();
    const outside = document.createElement('div');
    outside.tabIndex = -1;
    document.body.append(outside);
    try {
      fireEvent.pointerDown(outside);
      outside.focus();
      await waitFor(() => expect(document.activeElement).toBe(trigger));
    } finally {
      outside.remove();
    }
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
    expect(await screen.findByRole('dialog', { name: '选择工作区目录' })).toBeVisible();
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
  it('omits non-absolute defaultPath and trims ~ before expanding', async () => {
    const user = userEvent.setup();
    api.pickSystemPath.mockResolvedValue({
      cancelled: true,
      path: null,
      authorized: false
    });
    render(<McpServerDialog credentials={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    const input = screen.getByPlaceholderText(/留空使用默认目录/) as HTMLInputElement;
    await user.type(input, '  ~/Projects  ');
    await user.click(screen.getByRole('button', { name: '选择目录…' }));
    await waitFor(() => expect(api.pickSystemPath).toHaveBeenCalledTimes(1));
    expect(api.pickSystemPath.mock.calls[0]![0].defaultPath).toBeUndefined();

    await user.clear(input);
    await user.type(input, '  /tmp/mcp  ');
    const browse = screen.getByRole('button', { name: '选择目录…' });
    await waitFor(() => expect(browse).not.toBeDisabled());
    await user.click(browse);
    await waitFor(() => expect(api.pickSystemPath).toHaveBeenCalledTimes(2));
    expect(api.pickSystemPath.mock.calls[1]![0].defaultPath).toBe('/tmp/mcp');
  });
describe('UX-HANDY-1 runtime executable picker', () => {
  it('omits non-absolute defaultPath for a leading-space ~/ executable', async () => {
    const user = userEvent.setup();
    api.pickSystemPath.mockResolvedValue({
      cancelled: true,
      path: null,
      authorized: false
    });
    render(
      <RuntimesPage
        runtimes={[]}
        configs={[]}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        onSyncRuntimes={vi.fn()}
        onOpenRuntime={vi.fn()}
        onChanged={vi.fn()}
      />
    );
    await user.click(screen.getByRole('button', { name: '手动登记路径' }));
    const input = screen.getByPlaceholderText(/opencode 或 ~\/bin\/opencode/);
    await user.type(input, '  ~/bin/opencode  ');
    await user.click(screen.getByRole('button', { name: '浏览选择…' }));
    await waitFor(() => expect(api.pickSystemPath).toHaveBeenCalledTimes(1));
    expect(api.pickSystemPath.mock.calls[0]![0]).toMatchObject({
      mode: 'file',
      authorizeWorkspace: false
    });
    expect(api.pickSystemPath.mock.calls[0]![0].defaultPath).toBeUndefined();
  });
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

  it('deduplicates quick-start candidates by runtime kind', () => {
    const second = { ...RUNTIME, runtimeId: 'rt-ux-handy-2', version: '1.19.5' };
    render(
      <ChatDraftHero
        roles={[]}
        configs={[]}
        runtimes={[RUNTIME, second]}
        runtimeStatuses={{ [RUNTIME_ID]: STATUS, [second.runtimeId]: STATUS }}
        loading={false}
        error={null}
        onQuickStartWithRuntime={vi.fn()}
        onCreated={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    expect(screen.getByRole('button', { name: '使用 OpenCode 立即开始' })).toBeVisible();
    expect(screen.queryByRole('button', { name: '使用 OpenCode' })).toBeNull();
  });

  it('fetches nativeStatus on demand and never persists a model-less quick-start agent', async () => {
    const user = userEvent.setup();
    api.nativeStatus.mockResolvedValue({ ...STATUS, models: [] });
    render(<App />);
    await user.click(
      await screen.findByRole('button', { name: '使用 OpenCode 立即开始' })
    );
    await waitFor(() =>
      expect(api.nativeStatus).toHaveBeenCalledWith(RUNTIME_ID, undefined, {
        refresh: true
      })
    );
    expect(api.createRuntimeConfig).not.toHaveBeenCalled();
    expect(api.createRole).not.toHaveBeenCalled();
    expect(await screen.findByRole('dialog', { name: '新建智能体' })).toBeVisible();
  });

  it('creates a usable config and role from the on-demand default model', async () => {
    const user = userEvent.setup();
    api.listRoles.mockResolvedValueOnce([]).mockResolvedValue([ROLE]);
    api.listRuntimeConfigs.mockResolvedValueOnce([]).mockResolvedValue([CONFIG]);
    render(<App />);
    await user.click(
      await screen.findByRole('button', { name: '使用 OpenCode 立即开始' })
    );
    await waitFor(() => expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1));
    expect(api.createRuntimeConfig.mock.calls[0]![0]).toMatchObject({
      authSource: 'native_current',
      runtimeId: RUNTIME_ID,
      model: { providerId: 'opencode', modelId: 'default' }
    });
    expect(api.createRuntimeConfig.mock.calls[0]![0].thinking).toBeUndefined();
    await waitFor(() => expect(api.createRole).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(window.location.pathname).toBe('/chats/new'));
    expect(window.location.search).toContain(`roleId=${ROLE_ID}`);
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

  it('hides the permission selector for a single full-access runtime', () => {
    const singleModeRuntime: RuntimeInstallation = {
      ...RUNTIME,
      capabilities: {
        ...RUNTIME.capabilities,
        permissionModes: {
          status: 'supported',
          reasonCode: 'ok',
          constraints: { supportedModes: ['full-access'], defaultMode: 'full-access' }
        }
      }
    };
    render(
      <RoleGeneralTab
        role={ROLE}
        configs={[CONFIG]}
        runtimes={[singleModeRuntime]}
        runtimeStatuses={{ [RUNTIME_ID]: STATUS }}
        chats={[]}
        patch={vi.fn()}
        switchRoleRuntime={vi.fn(async () => undefined)}
        flush={vi.fn(async () => null)}
        onOpenChat={() => undefined}
        onChatWithRole={() => undefined}
      />
    );
    expect(screen.queryByRole('combobox', { name: '执行权限策略' })).toBeNull();
  });
});

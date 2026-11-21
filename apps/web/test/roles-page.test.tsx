// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearAllDrafts } from '../src/app/objectDrafts.js';
import { clearAllObjectSaves } from '../src/app/objectSave.js';
import { readCreateAgentForm } from '../src/features/roles/createAgentSession.js';
import type {
  ChatSummary,
  RoleSummary,
  RuntimeDiscoveryResult,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  resolveRole: vi.fn(),
  registerRuntime: vi.fn(),
  nativeStatus: vi.fn(),
  createRuntimeConfig: vi.fn(),
  createRole: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      resolveRole: api.resolveRole,
      registerRuntime: api.registerRuntime,
      nativeStatus: api.nativeStatus,
      createRuntimeConfig: api.createRuntimeConfig,
      createRole: api.createRole
    }
  };
});

const { RolesPage } = await import('../src/features/roles/RolesPage.js');

const role: RoleSummary = {
  roleId: '11111111-1111-4111-8111-111111111111',
  name: '目录角色',
  description: '目录说明',
  instructions: '',
  revision: 1,
  createdAt: '2026-11-18T00:00:00.000Z',
  updatedAt: '2026-11-18T00:00:00.000Z',
  archived: false,
  resources: [],
  missing: [],
  runnable: true
};

const discovery: RuntimeDiscoveryResult = {
  observedAt: '2026-11-21T00:00:00.000Z',
  status: 'complete',
  candidates: []
};

const createRuntime: RuntimeInstallation = {
  runtimeId: '33333333-3333-4333-8333-333333333333',
  kind: 'opencode',
  executablePath: '/opt/opencode',
  version: 'v2.3.2',
  capabilities: { execution: { status: 'supported', reasonCode: 'fixture', constraints: {} } },
  registeredAt: '2026-11-21T00:00:00.000Z'
};
const createDiscovery: RuntimeDiscoveryResult = {
  observedAt: '2026-11-21T00:00:00.000Z',
  status: 'complete',
  candidates: [
    {
      kind: 'opencode',
      executablePath: createRuntime.executablePath,
      observedPath: createRuntime.executablePath,
      source: 'path',
      version: null,
      adapter: { status: 'available', reasonCode: 'fixture' }
    }
  ]
};
const createStatus: RuntimeNativeStatus = {
  runtimeId: createRuntime.runtimeId,
  executablePath: createRuntime.executablePath,
  executableVersion: createRuntime.version,
  checkedAt: '2026-11-21T00:00:00.000Z',
  models: [{ providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' }],
  auth: { providerId: 'opencode-go', status: 'present', reasonCode: 'fixture' }
};
const createdConfig = {
  runtimeConfigId: '44444444-4444-4444-8444-444444444444',
  name: '跨页角色',
  description: '',
  runtimeId: createRuntime.runtimeId,
  revision: 1,
  createdAt: '2026-11-21T00:00:00.000Z',
  updatedAt: '2026-11-21T00:00:00.000Z',
  archived: false,
  authSource: 'native_current',
  credentialIds: [],
  missing: [],
  runnable: true
};

const chat: ChatSummary = {
  chatId: '22222222-2222-4222-8222-222222222222',
  roleId: role.roleId,
  title: '目录最近聊天',
  status: 'active',
  queuePaused: false,
  settings: {},
  revision: 1,
  createdAt: '2026-11-18T00:00:00.000Z',
  updatedAt: '2026-11-18T00:00:00.000Z'
};

beforeEach(() => {
  api.registerRuntime.mockResolvedValue(createRuntime);
  api.nativeStatus.mockResolvedValue(createStatus);
  api.createRuntimeConfig.mockResolvedValue(createdConfig);
  api.createRole.mockResolvedValue(role);
  api.resolveRole.mockResolvedValue({
    role: { roleId: role.roleId, revision: 1 },
    scopeId: role.roleId,
    settings: {},
    fieldSources: { model: 'role' },
    runnable: true,
    missing: []
  });
});

afterEach(() => {
  cleanup();
  clearAllDrafts();
  clearAllObjectSaves();
  vi.clearAllMocks();
});

function renderPage(onOpenRole = vi.fn()) {
  render(
    <RolesPage
      roles={[role]}
      configs={[]}
      chats={[chat]}
      runtimes={[]}
      discovery={discovery}
      discoveryLoading={false}
      discoveryError={null}
      credentials={[]}
      loading={false}
      error={null}
      onRetry={() => undefined}
      onOpenRole={onOpenRole}
      onRolesChanged={() => undefined}
      onRefreshDiscovery={() => undefined}
      onRuntimeRegistered={() => undefined}
      onOpenConnections={() => undefined}
      onOpenRuntimes={() => undefined}
      onOpenRuntimeConfigs={() => undefined}
    />
  );
  return onOpenRole;
}

function renderCreatePage(onOpenRole = vi.fn()) {
  const view = render(
    <RolesPage
      roles={[]}
      configs={[]}
      chats={[]}
      runtimes={[]}
      discovery={createDiscovery}
      discoveryLoading={false}
      discoveryError={null}
      credentials={[]}
      loading={false}
      error={null}
      onRetry={() => undefined}
      onOpenRole={onOpenRole}
      onRolesChanged={() => undefined}
      onRefreshDiscovery={() => undefined}
      onRuntimeRegistered={() => undefined}
      onOpenConnections={() => undefined}
      onOpenRuntimes={() => undefined}
      onOpenRuntimeConfigs={() => undefined}
    />
  );
  return { onOpenRole, unmount: view.unmount };
}

describe('create flow lifetime', () => {
  it('does not navigate or lose a delayed successful receipt after leaving the page', async () => {
    let resolveRole: (value: RoleSummary) => void = () => undefined;
    api.createRole.mockReturnValueOnce(
      new Promise<RoleSummary>((resolve) => {
        resolveRole = resolve;
      })
    );
    const user = userEvent.setup();
    const first = renderCreatePage();
    await user.click(screen.getAllByRole('button', { name: '新建角色' })[0]!);
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(screen.getByText('步骤 2 / 2 · 账号、模型与角色内容')).toBeVisible());
    await user.type(screen.getByRole('textbox', { name: '名称' }), '跨页角色');
    await user.click(screen.getByRole('button', { name: '创建智能体' }));
    await waitFor(() => expect(api.createRole).toHaveBeenCalledTimes(1));
    first.unmount();
    resolveRole({ ...role, name: '跨页角色' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(first.onOpenRole).not.toHaveBeenCalled();

    const second = renderCreatePage();
    expect(await screen.findByText(/已创建角色：跨页角色/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: '打开角色' }));
    expect(second.onOpenRole).toHaveBeenCalledWith(role.roleId);
  });

  it('blocks every create entry while the original save is unsettled and starts fresh after completion', async () => {
    let resolveRole: (value: RoleSummary) => void = () => undefined;
    api.createRole.mockReturnValueOnce(
      new Promise<RoleSummary>((resolve) => {
        resolveRole = resolve;
      })
    );
    const user = userEvent.setup();
    const first = renderCreatePage();
    await user.click(screen.getAllByRole('button', { name: '新建角色' })[0]!);
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(screen.getByText('步骤 2 / 2 · 账号、模型与角色内容')).toBeVisible());
    await user.type(screen.getByRole('textbox', { name: '名称' }), '待结算角色');
    await user.click(screen.getByRole('button', { name: '创建智能体' }));
    await waitFor(() => expect(api.createRole).toHaveBeenCalledTimes(1));
    first.unmount();

    const second = renderCreatePage();
    expect(await screen.findByText(/上次创建仍在保存/)).toBeVisible();
    for (const trigger of screen.getAllByRole('button', { name: '新建角色' })) {
      expect(trigger).toBeDisabled();
    }
    expect(screen.getByRole('button', { name: '继续未完成创建' })).toBeDisabled();
    expect(screen.queryByRole('heading', { name: '新建智能体' })).not.toBeInTheDocument();

    resolveRole({ ...role, name: '待结算角色' });
    expect(await screen.findByText(/已创建角色：待结算角色/)).toBeVisible();
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);
    expect(api.createRole).toHaveBeenCalledTimes(1);
    expect(second.onOpenRole).not.toHaveBeenCalled();

    await user.click(screen.getAllByRole('button', { name: '新建角色' })[0]!);
    expect(await screen.findByRole('heading', { name: '新建智能体' })).toBeVisible();
    expect(readCreateAgentForm()?.name ?? '').toBe('');
    expect(screen.queryByRole('textbox', { name: '名称' })).not.toBeInTheDocument();
  });

  it('keeps an unknown config write locked across leaving and returning without retrying', async () => {
    let rejectConfig: (error: unknown) => void = () => undefined;
    api.createRuntimeConfig.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectConfig = reject;
      })
    );
    const user = userEvent.setup();
    const first = renderCreatePage();
    await user.click(screen.getAllByRole('button', { name: '新建角色' })[0]!);
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(screen.getByText('步骤 2 / 2 · 账号、模型与角色内容')).toBeVisible());
    await user.type(screen.getByRole('textbox', { name: '名称' }), '未确认配置');
    await user.click(screen.getByRole('button', { name: '创建智能体' }));
    await waitFor(() => expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1));
    first.unmount();
    rejectConfig(new TypeError('response lost after commit'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    renderCreatePage();
    expect(await screen.findByText(/上次写入结果未确认/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: '继续未完成创建' }));
    expect(screen.getByText(/运行配置写入结果未确认/)).toBeVisible();
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);
    expect(api.createRole).not.toHaveBeenCalled();
  });

  it('keeps an unknown role write locked across leaving and returning without retrying', async () => {
    let rejectRole: (error: unknown) => void = () => undefined;
    api.createRole.mockReturnValueOnce(
      new Promise<RoleSummary>((_resolve, reject) => {
        rejectRole = reject;
      })
    );
    const user = userEvent.setup();
    const first = renderCreatePage();
    await user.click(screen.getAllByRole('button', { name: '新建角色' })[0]!);
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(screen.getByText('步骤 2 / 2 · 账号、模型与角色内容')).toBeVisible());
    await user.type(screen.getByRole('textbox', { name: '名称' }), '未确认角色');
    await user.click(screen.getByRole('button', { name: '创建智能体' }));
    await waitFor(() => expect(api.createRole).toHaveBeenCalledTimes(1));
    first.unmount();
    rejectRole(new TypeError('response lost after commit'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const second = renderCreatePage();
    expect(await screen.findByText(/上次写入结果未确认/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: '继续未完成创建' }));
    expect(screen.getByText(/写入结果未确认，已锁住同一个创建动作/)).toBeVisible();
    expect(screen.queryByRole('button', { name: '创建智能体' })).not.toBeInTheDocument();
    expect(api.createRole).toHaveBeenCalledTimes(1);
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);
    expect(second.onOpenRole).not.toHaveBeenCalled();
  });
});

describe('role directory interactions', () => {
  it('opens the role by clicking the table row', async () => {
    const user = userEvent.setup();
    const onOpenRole = renderPage();
    const row = await screen.findByRole('row', { name: '打开 目录角色' });
    expect(screen.getByRole('columnheader', { name: '运行' })).toBeVisible();
    expect(screen.getByRole('columnheader', { name: '使用量' })).toBeVisible();
    expect(screen.getAllByText('未提供').length).toBeGreaterThanOrEqual(2);
    await user.click(row);
    expect(onOpenRole).toHaveBeenCalledWith(role.roleId);
  });

  it('replaces the directory with the create workspace and restores trigger focus on cancel', async () => {
    const user = userEvent.setup();
    renderPage();
    const trigger = screen.getByRole('button', { name: '新建角色' });
    await user.click(trigger);
    expect(screen.getByRole('heading', { name: '新建智能体' })).toBeVisible();
    expect(screen.queryByRole('heading', { name: '智能体', level: 1 })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.getByRole('heading', { name: '智能体', level: 1 })).toBeVisible();
  });

  it('offers an accessible row menu and returns focus on Escape', async () => {
    const user = userEvent.setup();
    const onOpenRole = renderPage();
    const trigger = await screen.findByRole('button', { name: '更多操作 目录角色' });
    await user.click(trigger);
    expect(screen.getByRole('menu', { name: '目录角色 操作' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: '打开' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: '归档' })).toBeVisible();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    await user.click(trigger);
    await user.click(screen.getByRole('menuitem', { name: '打开' }));
    expect(onOpenRole).toHaveBeenCalledWith(role.roleId);
  });
});

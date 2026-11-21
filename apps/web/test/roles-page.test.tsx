// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ChatSummary,
  RoleSummary,
  RuntimeDiscoveryResult
} from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  resolveRole: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, resolveRole: api.resolveRole }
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

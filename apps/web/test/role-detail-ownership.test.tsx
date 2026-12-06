// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RoleSummary } from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  getRole: vi.fn(),
  resolveRole: vi.fn(),
  updateRole: vi.fn(),
  inspectModel: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      getRole: api.getRole,
      resolveRole: api.resolveRole,
      updateRole: api.updateRole,
      inspectModel: api.inspectModel
    }
  };
});

const { RoleDetailPage } = await import('../src/features/roles/RoleDetailPage.js');

function role(id: string, name: string): RoleSummary {
  return {
    roleId: id,
    name,
    description: '',
    instructions: '',
    revision: 1,
    createdAt: '2026-11-18T00:00:00.000Z',
    updatedAt: '2026-11-18T00:00:00.000Z',
    archived: false,
    resources: [],
    missing: [],
    runnable: true
  };
}

const roleA = role('role-a', '角色 A');
const roleB = role('role-b', '角色 B');

const props = {
  configs: [],
  roles: [],
  runtimes: [],
  credentials: [],
  resources: [],
  resourcesError: null,
  chats: [],
  onBack: () => undefined,
  onOpenChat: () => undefined,
  onChatWithRole: () => undefined,
  onRoleChanged: () => undefined,
  onObjectTitle: () => undefined
};

beforeEach(() => {
  window.history.replaceState({}, '', '/roles/role-a');
  api.resolveRole.mockResolvedValue({
    role: { roleId: roleB.roleId, revision: 1 },
    scopeId: roleB.roleId,
    settings: {},
    fieldSources: {},
    runnable: true,
    missing: []
  });
  api.updateRole.mockResolvedValue(roleB);
});

afterEach(() => {
  cleanup();
  window.history.replaceState({}, '', '/');
  vi.clearAllMocks();
});

describe('role route object ownership', () => {
  it('ignores an older role read after the route object changes', async () => {
    let resolveA: (value: RoleSummary) => void = () => undefined;
    api.getRole.mockImplementation((roleId: string) => {
      if (roleId === roleA.roleId) {
        return new Promise<RoleSummary>((resolve) => {
          resolveA = resolve;
        });
      }
      return Promise.resolve(roleB);
    });
    const view = render(<RoleDetailPage roleId={roleA.roleId} {...props} />);
    expect(screen.getByText('正在读取智能体…')).toBeVisible();
    view.rerender(<RoleDetailPage roleId={roleB.roleId} {...props} />);
    expect(await screen.findByRole('heading', { name: '角色 B' })).toBeVisible();
    await act(async () => {
      resolveA(roleA);
    });
    expect(screen.getByRole('heading', { name: '角色 B' })).toBeVisible();
    expect(screen.queryByRole('heading', { name: '角色 A' })).not.toBeInTheDocument();
  });

  it('adopts a newer role revision published by a settled save while mounted', async () => {
    window.history.replaceState({}, '', '/roles/role-b');
    api.getRole.mockResolvedValue(roleB);
    const view = render(<RoleDetailPage roleId={roleB.roleId} {...props} />);
    expect(await screen.findByRole('heading', { name: '角色 B' })).toBeVisible();
    view.rerender(
      <RoleDetailPage
        roleId={roleB.roleId}
        {...props}
        roles={[{ ...roleB, name: '角色 B 新修订', revision: 2 }]}
      />
    );
    expect(await screen.findByRole('heading', { name: '角色 B 新修订' })).toBeVisible();
    expect(screen.queryByRole('heading', { name: '角色 B' })).not.toBeInTheDocument();
  });

  it('syncs the visible role subview back to the URL when navigation clears the query', async () => {
    window.history.replaceState({}, '', '/roles/role-b?view=settings');
    api.getRole.mockResolvedValue(roleB);
    render(<RoleDetailPage roleId={roleB.roleId} {...props} />);
    expect(await screen.findByRole('heading', { name: '基本信息' })).toBeVisible();
    window.history.replaceState({}, '', '/roles/role-b');
    act(() => {
      window.dispatchEvent(new Event('workbench:navigate'));
    });
    await waitFor(() =>
      expect(screen.getByRole('tab', { name: /通用与模型/ })).toHaveAttribute(
        'aria-selected',
        'true'
      )
    );
    expect(
      screen.queryByRole('tab', { name: /角色指令/, selected: true })
    ).not.toBeInTheDocument();
  });
});

// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { NewChat } from '../src/features/chat/NewChat.js';
import type { RoleSummary } from '../src/features/chat/types.js';

afterEach(() => cleanup());

const props = {
  roles: [],
  busy: false,
  submitError: null,
  onCreate: async () => undefined,
  onCancel: () => undefined
};

describe('new chat role states', () => {
  it('distinguishes loading from completed success with no roles', () => {
    const { rerender } = render(<NewChat {...props} loading error={null} />);
    expect(screen.getByText('正在读取智能体…')).toBeVisible();
    rerender(<NewChat {...props} loading={false} error={null} />);
    expect(screen.queryByText('正在读取智能体…')).not.toBeInTheDocument();
    expect(screen.getByText('没有可用智能体。')).toBeVisible();
  });

  it('does not offer incomplete or archived roles and disables creation', () => {
    const incomplete: RoleSummary = {
      roleId: 'role-missing',
      name: '缺配置角色',
      description: '',
      instructions: '',
      revision: 1,
      createdAt: '2026-11-18T00:00:00.000Z',
      updatedAt: '2026-11-18T00:00:00.000Z',
      archived: false,
      runtimeConfigId: 'missing-config',
      resources: [],
      missing: ['runtimeConfig'],
      runnable: false
    };
    render(<NewChat {...props} roles={[incomplete]} loading={false} error={null} />);
    expect(screen.getByText('没有可用智能体。')).toBeVisible();
    expect(screen.getByRole('button', { name: '创建聊天' })).toBeDisabled();
  });

  it('does not silently select another role when the explicitly requested role is not ready', () => {
    const available: RoleSummary = {
      roleId: 'role-ready',
      name: '可用角色',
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
    const blocked: RoleSummary = {
      roleId: 'role-blocked',
      name: '待补角色',
      description: '',
      instructions: '',
      revision: 1,
      createdAt: '2026-11-18T00:00:00.000Z',
      updatedAt: '2026-11-18T00:00:00.000Z',
      archived: false,
      resources: [],
      missing: ['runtimeConfig'],
      runnable: false
    };
    render(
      <NewChat
        {...props}
        roles={[available, blocked]}
        initialRoleId={blocked.roleId}
        loading={false}
        error={null}
      />
    );
    expect(screen.getByText(/暂时不能开始聊天/)).toBeVisible();
    expect(screen.getByRole('radio', { name: /可用角色/ })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByRole('button', { name: '创建聊天' })).toBeDisabled();
  });

  it('shows the role service error instead of the empty-role state', () => {
    render(<NewChat {...props} loading={false} error="角色服务不可达" />);
    expect(screen.getByRole('alert')).toHaveTextContent('角色服务不可达');
    expect(screen.queryByText('没有可用智能体。')).not.toBeInTheDocument();
  });
});

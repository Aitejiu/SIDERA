// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { ChatDraftHero } from '../src/features/chat/ChatDraftHero.js';
import type { RoleSummary } from '../src/features/chat/types.js';

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
});

const props = {
  roles: [] as readonly RoleSummary[],
  loading: false,
  error: null,
  onCreated: () => undefined,
  onCancel: () => undefined
};

function readyRole(overrides: Partial<RoleSummary> = {}): RoleSummary {
  return {
    roleId: 'role-ready',
    name: '可用角色',
    description: '负责实现与验证',
    instructions: '',
    revision: 1,
    createdAt: '2026-11-18T00:00:00.000Z',
    updatedAt: '2026-11-18T00:00:00.000Z',
    archived: false,
    resources: [],
    missing: [],
    runnable: true,
    ...overrides
  };
}

describe('ChatDraftHero zero-persistence entry', () => {
  it('distinguishes loading from a completed load with no available roles', () => {
    const { rerender } = render(<ChatDraftHero {...props} loading />);
    expect(screen.getByText('正在读取智能体…')).toBeVisible();
    rerender(<ChatDraftHero {...props} loading={false} />);
    expect(screen.queryByText('正在读取智能体…')).not.toBeInTheDocument();
    expect(screen.getByText('没有可用智能体。')).toBeVisible();
  });

  it('does not offer incomplete or archived roles', () => {
    const incomplete = readyRole({
      roleId: 'role-missing',
      name: '缺配置角色',
      runnable: false,
      missing: ['runtimeConfig']
    });
    render(<ChatDraftHero {...props} roles={[incomplete]} />);
    expect(screen.getByText('没有可用智能体。')).toBeVisible();
    expect(screen.queryByRole('heading', { name: '缺配置角色' })).not.toBeInTheDocument();
  });

  it('keeps an explicitly requested blocked role visible with its real reason', () => {
    const available = readyRole();
    const blocked = readyRole({
      roleId: 'role-blocked',
      name: '待补角色',
      runnable: false,
      missing: ['runtimeConfig']
    });
    render(
      <ChatDraftHero
        {...props}
        roles={[available, blocked]}
        initialRoleId={blocked.roleId}
      />
    );
    expect(screen.getByText(/暂时不能开始聊天/)).toBeVisible();
    expect(screen.getByText(/配置不完整/)).toBeVisible();
  });

  it('shows the role service error instead of the empty-role state', () => {
    render(<ChatDraftHero {...props} error="角色服务不可达" />);
    expect(screen.getByRole('alert')).toHaveTextContent('角色服务不可达');
    expect(screen.queryByText('没有可用智能体。')).not.toBeInTheDocument();
  });

  it('fills the composer from an opening prompt without creating a chat', async () => {
    const user = userEvent.setup();
    render(<ChatDraftHero {...props} roles={[readyRole()]} />);
    await user.click(screen.getByRole('button', { name: /帮我分析这个问题的关键点/ }));
    expect(screen.getByRole('textbox', { name: '给 可用角色 发消息' })).toHaveValue(
      '帮我分析这个问题的关键点与可行方案'
    );
  });
});

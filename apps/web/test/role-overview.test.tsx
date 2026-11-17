// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ChatSummary, RoleSummary } from '../src/features/chat/types.js';

const { RoleOverview } = await import('../src/features/roles/RoleOverview.js');

const role: RoleSummary = {
  roleId: '11111111-1111-4111-8111-111111111111',
  name: '概览角色',
  description: '',
  instructions: '12345',
  revision: 1,
  createdAt: '2026-11-18T00:00:00.000Z',
  updatedAt: '2026-11-18T00:00:00.000Z',
  archived: false,
  resources: [],
  missing: ['model'],
  runnable: false
};

const chat: ChatSummary = {
  chatId: '22222222-2222-4222-8222-222222222222',
  roleId: role.roleId,
  title: '当前真实聊天',
  status: 'active',
  queuePaused: false,
  settings: {},
  revision: 1,
  currentExecutionId: '33333333-3333-4333-8333-333333333333',
  currentExecutionState: 'running',
  createdAt: '2026-11-18T00:00:00.000Z',
  updatedAt: '2026-11-18T00:00:00.000Z'
};

afterEach(() => cleanup());

describe('role overview', () => {
  it('keeps the 320-side summary and shows honest empty states without fake usage', () => {
    render(
      <RoleOverview role={role} configs={[]} runtimes={[]} chats={[]} onOpenChat={() => undefined} />
    );
    const aside = screen.getByRole('complementary', { name: '角色配置摘要' });
    expect(aside).toBeVisible();
    expect(screen.getByText('当前工作')).toBeVisible();
    expect(screen.getByText(/这个角色当前没有正在运行的聊天或执行/)).toBeVisible();
    expect(screen.getByText(/还没有属于这个角色的聊天/)).toBeVisible();
    expect(screen.getByText('指令长度')).toBeVisible();
    expect(screen.getByText('5 字符')).toBeVisible();
    expect(screen.getByText('仍需补齐')).toBeVisible();
    expect(screen.getByRole('heading', { name: '近 30 天' })).toBeVisible();
    expect(screen.getAllByText('未提供').length).toBeGreaterThanOrEqual(3);
    expect(screen.queryByText('成本')).not.toBeInTheDocument();
  });

  it('navigates to the original chat and renders its real execution state', async () => {
    const user = userEvent.setup();
    const onOpenChat = vi.fn();
    render(
      <RoleOverview role={role} configs={[]} runtimes={[]} chats={[chat]} onOpenChat={onOpenChat} />
    );
    expect(screen.getAllByText('当前真实聊天').length).toBeGreaterThan(0);
    expect(screen.getAllByText(/执行 进行中/).length).toBeGreaterThan(0);
    await user.click(screen.getAllByRole('button', { name: /当前真实聊天/ })[0]!);
    expect(onOpenChat).toHaveBeenCalledWith(chat.chatId);
  });
});

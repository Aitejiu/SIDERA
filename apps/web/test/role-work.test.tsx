// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChatInput, ChatSummary, RoleSummary } from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  listInputs: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, listInputs: api.listInputs }
  };
});

const { RoleWork } = await import('../src/features/roles/RoleWork.js');

const role: RoleSummary = {
  roleId: '11111111-1111-4111-8111-111111111111',
  name: '工作角色',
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

function chat(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId: '22222222-2222-4222-8222-222222222222',
    roleId: role.roleId,
    title: '排队聊天',
    status: 'active',
    queuePaused: false,
    settings: {},
    revision: 1,
    createdAt: '2026-11-18T00:00:00.000Z',
    updatedAt: '2026-11-18T00:00:00.000Z',
    ...overrides
  };
}

function input(status: ChatInput['status'], text = '排队中的输入'): ChatInput {
  return {
    inputId: '33333333-3333-4333-8333-333333333333',
    chatId: '22222222-2222-4222-8222-222222222222',
    kind: 'message',
    text,
    status,
    queueOrder: 1,
    revision: 1,
    createdAt: '2026-11-18T00:00:00.000Z',
    updatedAt: '2026-11-18T00:00:00.000Z'
  };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

beforeEach(() => {
  api.listInputs.mockResolvedValue([input('pending')]);
});

describe('role work stages', () => {
  it('keeps every real stage visible with zero data and opens only the original chat', async () => {
    const user = userEvent.setup();
    const onOpenChat = vi.fn();
    render(<RoleWork role={role} chats={[chat()]} onOpenChat={onOpenChat} />);
    expect(await screen.findByText(/排队中的输入/)).toBeVisible();
    expect(screen.getByRole('heading', { name: '待处理' })).toBeVisible();
    expect(screen.getByRole('heading', { name: '进行中' })).toBeVisible();
    expect(screen.getByRole('heading', { name: '需要处理' })).toBeVisible();
    expect(screen.getByRole('heading', { name: '已结束' })).toBeVisible();
    expect(screen.getByRole('heading', { name: '结果未确认' })).toBeVisible();
    expect(screen.getByRole('heading', { name: '空闲' })).toBeVisible();
    expect(screen.getByText('暂无进行中的工作')).toBeVisible();
    await user.click(screen.getByRole('button', { name: /排队聊天/ }));
    expect(onOpenChat).toHaveBeenCalledWith('22222222-2222-4222-8222-222222222222');
  });

  it('distinguishes search no-match from a successful empty chat list', async () => {
    const user = userEvent.setup();
    render(<RoleWork role={role} chats={[chat()]} onOpenChat={() => undefined} />);
    await screen.findByText(/排队中的输入/);
    const search = screen.getByLabelText('搜索角色工作');
    await user.type(search, '不存在的关键词');
    expect(screen.getByText('没有匹配的工作')).toBeVisible();
    expect(screen.queryByRole('heading', { name: '待处理' })).not.toBeInTheDocument();
    await user.clear(search);
    render(<RoleWork role={role} chats={[]} onOpenChat={() => undefined} />);
    await waitFor(() => expect(screen.getAllByText('还没有工作记录').length).toBeGreaterThan(0));
  });

  it('collapses and expands a stage while preserving its real empty/list content', async () => {
    const user = userEvent.setup();
    render(<RoleWork role={role} chats={[chat()]} onOpenChat={() => undefined} />);
    await screen.findByText(/排队中的输入/);
    const toggle = screen.getByRole('button', { name: '折叠待处理' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveAccessibleName('展开待处理');
    expect(screen.queryByText(/排队中的输入/)).not.toBeInTheDocument();
    await user.click(toggle);
    expect(screen.getByText(/排队中的输入/)).toBeVisible();
  });

  it('reads all input pages before deciding the latest/pending stage', async () => {
    const all = Array.from({ length: 201 }, (_, index) => ({
      ...input(index === 200 ? 'pending' : 'succeeded', `第 ${index + 1} 条输入`),
      inputId: `input-${index + 1}`,
      queueOrder: index + 1
    }));
    api.listInputs.mockImplementation(async (_chatId, afterOrder = 0, limit = 200) =>
      all.filter((item) => item.queueOrder > afterOrder).slice(0, limit)
    );
    render(<RoleWork role={role} chats={[chat()]} onOpenChat={() => undefined} />);
    expect(await screen.findByText(/第 201 条输入/)).toBeVisible();
    expect(screen.getByText(/待处理 1/)).toBeVisible();
    expect(api.listInputs).toHaveBeenCalledWith('22222222-2222-4222-8222-222222222222', 0, 200);
    expect(api.listInputs).toHaveBeenCalledWith('22222222-2222-4222-8222-222222222222', 200, 200);
  });

  it('keeps readable stages when one chat input read fails', async () => {
    api.listInputs.mockRejectedValue(new Error('输入服务不可用'));
    render(<RoleWork role={role} chats={[chat()]} onOpenChat={() => undefined} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('公开输入读取失败');
    expect(screen.getByText('输入读取失败，状态以聊天为准')).toBeVisible();
  });
});

// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChatSummary, RoleSummary } from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  listChats: vi.fn(),
  listRoles: vi.fn(),
  listRuntimeConfigs: vi.fn(),
  listRuntimesWithPreferences: vi.fn(),
  listCredentials: vi.fn(),
  listResources: vi.fn(),
  getChat: vi.fn(),
  getChatWorkspace: vi.fn(),
  archiveChat: vi.fn()
}));

const workspaceState = vi.hoisted(() => ({
  background: null as ChatSummary | null
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, ...api }
  };
});

vi.mock('../src/features/chat/ChatWorkspace.js', async () => {
  const React = await import('react');
  return {
    ChatWorkspace: (props: {
      readonly chat: ChatSummary;
      readonly onChatChanged: (chat: ChatSummary) => void;
    }) =>
      React.createElement(
        'div',
        null,
        React.createElement(
          'button',
          {
            type: 'button',
            onClick: () =>
              props.onChatChanged({
                ...props.chat,
                updatedAt: '2026-12-08T04:00:00.000Z'
              })
          },
          '推进当前会话'
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            onClick: () => {
              if (workspaceState.background !== null) {
                props.onChatChanged(workspaceState.background);
              }
            }
          },
          '推进后台会话'
        )
      )
  };
});

const { App } = await import('../src/App.js');

const ROLE: RoleSummary = {
  roleId: '11111111-1111-4111-8111-111111111111',
  name: '日常助手',
  description: '',
  instructions: '',
  revision: 1,
  createdAt: '2026-12-08T00:00:00.000Z',
  updatedAt: '2026-12-08T00:00:00.000Z',
  archived: false,
  resources: [],
  missing: [],
  runnable: true
};

function chat(overrides: Partial<ChatSummary>): ChatSummary {
  return {
    chatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    roleId: ROLE.roleId,
    title: '会话',
    directory: '/repo/sidera',
    status: 'active',
    queuePaused: false,
    settings: {},
    revision: 1,
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T01:00:00.000Z',
    ...overrides
  };
}

const chatA = chat({
  chatId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  title: '会话 A'
});
const chatB = chat({
  chatId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  title: '会话 B',
  updatedAt: '2026-12-08T01:30:00.000Z'
});

beforeEach(() => {
  window.history.replaceState({}, '', `/chats/${chatA.chatId}`);
  window.localStorage.removeItem('sidera.chat-read-state.v1');
  window.sessionStorage.clear();
  workspaceState.background = null;
  api.listChats.mockResolvedValue([chatB, chatA]);
  api.listRoles.mockResolvedValue([ROLE]);
  api.listRuntimeConfigs.mockResolvedValue([]);
  api.listRuntimesWithPreferences.mockResolvedValue({ installations: [], preferences: {} });
  api.listCredentials.mockResolvedValue([]);
  api.listResources.mockResolvedValue([]);
  api.getChat.mockImplementation(async (chatId: string) =>
    chatId === chatA.chatId ? chatA : chatB
  );
  api.getChatWorkspace.mockResolvedValue(undefined as never);
  api.archiveChat.mockResolvedValue({ ...chatA, status: 'archived', revision: 2 });
});

afterEach(() => {
  cleanup();
  window.localStorage.removeItem('sidera.chat-read-state.v1');
  vi.clearAllMocks();
});

describe('CHAT-M1 R2 unread lifecycle', () => {
  it('keeps a viewed chat read after its updatedAt advances, marks only background completions, and clears on entry', async () => {
    const user = userEvent.setup();
    render(<App />);
    const sidebar = await screen.findByRole('complementary', { name: '对话与智能体列表' });
    await screen.findByRole('button', { name: '推进当前会话' });

    // A is viewed: advancing its server updatedAt must not create an unread dot.
    await user.click(screen.getByRole('button', { name: '推进当前会话' }));
    await waitFor(() =>
      expect(
        within(sidebar).getByText('会话 A').closest('.workbench-row-wrap')?.querySelector(
          '.workbench-unread-dot'
        )
      ).toBeNull()
    );

    // B is not viewed: a background update must light the blue dot.
    workspaceState.background = { ...chatB, updatedAt: '2026-12-08T05:00:00.000Z' };
    await user.click(screen.getByRole('button', { name: '推进后台会话' }));
    await waitFor(() =>
      expect(
        within(sidebar).getByText('会话 B').closest('.workbench-row-wrap')?.querySelector(
          '.workbench-unread-dot'
        )
      ).not.toBeNull()
    );

    // Entering B clears its dot; A remains read.
    await user.click(
      within(sidebar).getByText('会话 B').closest('button') as HTMLButtonElement
    );
    await waitFor(() =>
      expect(
        within(sidebar).getByText('会话 B').closest('.workbench-row-wrap')?.querySelector(
          '.workbench-unread-dot'
        )
      ).toBeNull()
    );
    expect(
      within(sidebar).getByText('会话 A').closest('.workbench-row-wrap')?.querySelector(
        '.workbench-unread-dot'
      )
    ).toBeNull();
  });

  it('surfaces sidebar archive failures without an unhandled rejection', async () => {
    const user = userEvent.setup();
    api.archiveChat.mockRejectedValueOnce(new Error('409 conflict'));
    render(<App />);
    const sidebar = await screen.findByRole('complementary', { name: '对话与智能体列表' });
    fireEvent.contextMenu(await within(sidebar).findByText('会话 A'));
    await user.click(screen.getByRole('menuitem', { name: '归档' }));
    expect(await screen.findByText('409 conflict')).toBeVisible();
    expect(window.location.pathname).toBe(`/chats/${chatA.chatId}`);
  });

  it('opens an empty archived view from the command palette without immediately closing it', async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('button', { name: '推进当前会话' });
    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    const dialog = await screen.findByRole('dialog', { name: '快速跳转' });
    await user.click(
      within(dialog).getByRole('option', { name: /切换到已归档会话视图/ })
    );
    expect(await screen.findByText('还没有归档会话。')).toBeVisible();
    expect(screen.getByRole('button', { name: '已归档 · 0' })).toBeVisible();
  });
});

describe('CHAT-M1 R3 manual unread clearing', () => {
  it('clears manualUnread when entering the chat and keeps it cleared after switching away', async () => {
    const user = userEvent.setup();
    render(<App />);
    const sidebar = await screen.findByRole('complementary', { name: '对话与智能体列表' });
    await screen.findByRole('button', { name: '推进当前会话' });

    fireEvent.contextMenu(within(sidebar).getByText('会话 B'));
    const menu = screen.getByRole('menu', { name: '会话 B 的会话操作' });
    await user.click(within(menu).getByRole('menuitem', { name: /标为未读/ }));

    await waitFor(() =>
      expect(
        within(sidebar).getByText('会话 B').closest('.workbench-row-wrap')?.querySelector(
          '.workbench-unread-dot'
        )
      ).not.toBeNull()
    );
    const marked = JSON.parse(
      window.localStorage.getItem('sidera.chat-read-state.v1') ?? '{}'
    ) as { manualUnread?: Record<string, true> };
    expect(marked.manualUnread?.[chatB.chatId]).toBe(true);

    await user.click(
      within(sidebar).getByText('会话 B').closest('button') as HTMLButtonElement
    );
    await waitFor(() =>
      expect(
        within(sidebar).getByText('会话 B').closest('.workbench-row-wrap')?.querySelector(
          '.workbench-unread-dot'
        )
      ).toBeNull()
    );
    await user.click(
      within(sidebar).getByText('会话 A').closest('button') as HTMLButtonElement
    );
    await waitFor(() =>
      expect(
        within(sidebar).getByText('会话 B').closest('.workbench-row-wrap')?.querySelector(
          '.workbench-unread-dot'
        )
      ).toBeNull()
    );
    const cleared = JSON.parse(
      window.localStorage.getItem('sidera.chat-read-state.v1') ?? '{}'
    ) as { manualUnread?: Record<string, true> };
    expect(cleared.manualUnread?.[chatB.chatId]).toBeUndefined();
  });
});

describe('CHAT-M1 QA background completion polling', () => {
  it('refreshes a background running chat within one second and lights its unread dot', async () => {
    const runningB = {
      ...chatB,
      currentExecutionState: 'running' as const,
      updatedAt: '2026-12-08T02:00:00.000Z'
    };
    api.listChats.mockResolvedValue([chatA, runningB]);
    render(<App />);
    const sidebar = await screen.findByRole('complementary', { name: '对话与智能体列表' });
    await waitFor(() => expect(api.listChats).toHaveBeenCalled());
    expect(api.listChats).toHaveBeenCalledTimes(1);

    api.listChats.mockResolvedValue([
      chatA,
      { ...runningB, currentExecutionState: 'succeeded', updatedAt: '2026-12-08T06:00:00.000Z' }
    ]);
    await waitFor(
      () =>
        expect(
          within(sidebar).getByText('会话 B').closest('.workbench-row-wrap')?.querySelector(
            '.workbench-unread-dot'
          )
        ).not.toBeNull(),
      { timeout: 4000 }
    );
  });
});

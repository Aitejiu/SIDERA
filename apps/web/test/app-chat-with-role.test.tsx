// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RoleSummary } from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  listChats: vi.fn(),
  listRoles: vi.fn(),
  listRuntimeConfigs: vi.fn(),
  listRuntimes: vi.fn(),
  listCredentials: vi.fn(),
  listResources: vi.fn(),
  getRole: vi.fn(),
  createChat: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, ...api }
  };
});

const { App } = await import('../src/App.js');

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

const first = role('role-first', '第一个角色');
const second = role('role-second', '第二个角色');

beforeEach(() => {
  window.history.replaceState({}, '', `/roles/${second.roleId}`);
  window.sessionStorage.clear();
  api.listChats.mockResolvedValue([]);
  api.listRoles.mockResolvedValue([first, second]);
  api.listRuntimeConfigs.mockResolvedValue([]);
  api.listRuntimes.mockResolvedValue([]);
  api.listCredentials.mockResolvedValue([]);
  api.listResources.mockResolvedValue([]);
  api.getRole.mockImplementation(async (roleId: string) => (roleId === second.roleId ? second : first));
  api.createChat.mockImplementation(() => new Promise(() => undefined));
});

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  window.history.replaceState({}, '', '/');
  vi.clearAllMocks();
});

describe('chat with the selected role', () => {
  it('opens the zero-persistence draft hero for the selected role without creating a chat', async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('heading', { name: '第二个角色' });
    await user.click(screen.getByRole('button', { name: '开始对话' }));
    await waitFor(() => expect(window.location.pathname).toBe('/chats/new'));
    expect(window.location.search).toContain(`roleId=${second.roleId}`);
    expect(api.createChat).not.toHaveBeenCalled();
    expect(await screen.findByRole('heading', { name: '第二个角色' })).toBeVisible();
  });
});

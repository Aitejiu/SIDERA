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
  it('preserves a non-first role id through navigation and uses it for creation', async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('heading', { name: '第二个角色' });
    await user.click(screen.getByRole('button', { name: '与它聊天' }));
    expect(await screen.findByRole('radio', { name: /第二个角色/ })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: /第一个角色/ })).toHaveAttribute('aria-checked', 'false');
    await user.click(screen.getByRole('button', { name: '创建聊天' }));
    await waitFor(() => expect(api.createChat).toHaveBeenCalledWith({ roleId: second.roleId }));
  });
});

// @vitest-environment jsdom
import * as React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteStatus } from '../src/shared/types';
import { WorkbenchShell } from '../src/shell/WorkbenchShell';

class MockEventSource {
  static instances: MockEventSource[] = [];
  readonly url: string;
  closed = false;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }
  close(): void {
    this.closed = true;
  }
}

const NOW = '2026-12-21T08:00:00.000Z';
const STATUS: RemoteStatus = {
  authMode: 'local_loopback',
  remoteEnabled: false,
  machineLabel: 'Studio Mac',
  addresses: [],
  devices: []
};

function installFetch() {
  const calls: Array<{ readonly method: string; readonly path: string }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl, 'http://localhost');
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ method, path: url.pathname });
      let payload: unknown = {};
      if (url.pathname === '/api/remote/status') payload = STATUS;
      else if (url.pathname === '/api/task-spaces') payload = { spaces: [] };
      else if (url.pathname === '/api/roles') {
        payload = {
          roles: [
            {
              id: 'assistant',
              name: '日常助手',
              description: '通用助手',
              skillSlugs: [],
              mcpServerNames: []
            }
          ],
          avatars: []
        };
      } else if (url.pathname === '/api/chats') {
        payload = {
          chats: [
            {
              id: 's1',
              sessionId: 's1',
              title: '跨 CLI 对话',
              pinned: false,
              archived: false,
              createdAt: NOW,
              updatedAt: NOW,
              runtimeId: 'claude',
              cwd: '/tmp/project',
              model: 'sonnet',
              effort: null,
              turnCount: 0,
              running: false,
              status: 'idle'
            }
          ]
        };
      } else if (url.pathname === '/api/runtimes') payload = { runtimes: [] };
      else if (url.pathname === '/api/chats/s1') {
        payload = {
          chat: {
            id: 's1',
            sessionId: 's1',
            title: '跨 CLI 对话',
            pinned: false,
            archived: false,
            createdAt: NOW,
            updatedAt: NOW,
            runtimeId: 'claude',
            cwd: '/tmp/project',
            model: 'sonnet',
            effort: null,
            turnCount: 0,
            running: false,
            status: 'idle'
          },
          state: {
            sessionId: 's1',
            runtimeId: 'claude',
            cwd: '/tmp/project',
            model: 'sonnet',
            effort: null,
            turnCount: 0,
            nativeCursors: {},
            queuedInputs: [],
            createdAt: NOW,
            updatedAt: NOW
          },
          running: false,
          latestEventSeq: 0,
          ledger: [],
          pendingAskUser: null,
          queuedInputs: []
        };
      }
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify(payload);
        }
      } as unknown as Response;
    })
  );
  return { calls };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe('L4-V2-B WorkbenchShell global command palette, pinyin deep search and Cmd/Ctrl+B sidebar collapse', () => {
  it('searches chats/projects/branches/roles/actions through pinyin and toggles sidebar with Ctrl+B', async () => {
    vi.stubGlobal('EventSource', MockEventSource as unknown as typeof EventSource);
    window.localStorage.clear();
    const { calls } = installFetch();
    render(<WorkbenchShell />);
    const nav = await screen.findByRole('navigation', { name: '主导航' });
    expect(nav).toBeTruthy();
    const workbench = document.querySelector('.workbench') as HTMLElement;
    expect(workbench.classList.contains('sidebar-collapsed')).toBe(false);
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    expect(workbench.classList.contains('sidebar-collapsed')).toBe(true);
    expect(window.localStorage.getItem('sidera.sidebarCollapsed')).toBe('1');
    fireEvent.keyDown(window, { key: 'b', metaKey: true });
    expect(workbench.classList.contains('sidebar-collapsed')).toBe(false);

    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    const dialog = await screen.findByRole('dialog', { name: '命令面板' });
    const input = within(dialog).getByLabelText('搜索命令');
    fireEvent.change(input, { target: { value: 'kuacli' } });
    const option = await within(dialog).findByRole('option', { name: /会话：跨 CLI 对话/ });
    expect(option).toBeTruthy();
    expect(within(dialog).queryByText('没有匹配的命令')).toBeNull();
    fireEvent.change(input, { target: { value: 'znt' } });
    expect(await within(dialog).findByRole('option', { name: /智能体：日常助手/ })).toBeTruthy();
    fireEvent.change(input, { target: { value: 'kuacli' } });
    fireEvent.click(await within(dialog).findByRole('option', { name: /会话：跨 CLI 对话/ }));
    await waitFor(() =>
      expect(window.localStorage.getItem('sidera.pendingChatId')).toBe('s1')
    );
    await waitFor(() =>
      expect(calls.some((call) => call.path === '/api/chats/s1')).toBe(true)
    );
  }, 15_000);
});

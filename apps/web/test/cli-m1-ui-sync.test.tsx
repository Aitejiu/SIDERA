// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { extractTodoSummaryFromRecords } from '../src/features/chat/todoSummary.js';
import { isChatUnread, loadChatReadState } from '../src/features/chat/unreadState.js';
import type { ChatRecord, ChatSummary, RoleSummary } from '../src/features/chat/types.js';

class MockUiEventSource {
  static instances: MockUiEventSource[] = [];
  readonly url: string;
  readonly listeners = new Map<string, Set<(event: MessageEvent<string>) => void>>();
  closed = false;

  constructor(url: string) {
    this.url = url;
    MockUiEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    const fn =
      typeof listener === 'function'
        ? (listener as (event: MessageEvent<string>) => void)
        : (event: MessageEvent<string>) => listener.handleEvent(event);
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    const set = this.listeners.get(type);
    if (set === undefined) return;
    for (const entry of set) {
      if (entry === listener) set.delete(entry);
    }
  }

  emit(type: string, payload: unknown): void {
    const evt = new MessageEvent<string>(type, {
      data: JSON.stringify(payload)
    });
    for (const listener of this.listeners.get(type) ?? []) {
      listener(evt);
    }
  }

  close(): void {
    this.closed = true;
  }
}

const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const CHAT_ID = '22222222-2222-4222-8222-222222222222';
const CHAT_2_ID = '33333333-3333-4333-8333-333333333333';
const INPUT_ID = '44444444-4444-4444-8444-444444444444';
const EXEC_ID = '55555555-5555-4555-8555-555555555555';

function makeRole(): RoleSummary {
  return {
    roleId: ROLE_ID,
    name: 'Developer',
    description: 'CLI test role',
    instructions: '',
    revision: 1,
    createdAt: '2026-12-12T00:00:00.000Z',
    updatedAt: '2026-12-12T00:00:00.000Z',
    archived: false,
    resources: [],
    missing: [],
    runnable: true
  };
}

function makeChat(id: string, title: string): ChatSummary {
  return {
    chatId: id,
    roleId: ROLE_ID,
    title,
    directory: '/tmp/sidera-ui-repo',
    status: 'active',
    queuePaused: false,
    settings: {},
    revision: 1,
    createdAt: '2026-12-12T00:00:00.000Z',
    updatedAt: '2026-12-12T00:00:00.000Z'
  };
}

function makeWorkspaceSummary(chatId: string) {
  return {
    chatId,
    status: 'ready' as const,
    workspaceDirectory: '/tmp/sidera-ui-repo',
    directoryName: 'sidera-ui-repo',
    projectContextAuthorized: true,
    isGitRepo: true,
    git: {
      branch: 'main',
      detached: false,
      headShortSha: 'abc1234',
      ahead: 0,
      behind: 0,
      worktreeRoot: '/tmp/sidera-ui-repo',
      repoRoot: '/tmp/sidera-ui-repo',
      isWorktree: false,
      statusAvailable: true,
      dirtySummary: {
        modified: 1,
        added: 0,
        deleted: 0,
        renamed: 0,
        untracked: 0,
        conflicted: 0,
        total: 1
      },
      changedFiles: [
        {
          path: 'src/store.mjs',
          status: 'modified' as const,
          staged: false,
          unstaged: true,
          referenceable: true
        }
      ],
      changedFilesTruncated: false
    }
  };
}

const { App } = await import('../src/App.js');
const { ChatWorkspace } = await import('../src/features/chat/ChatWorkspace.js');

beforeEach(() => {
  MockUiEventSource.instances = [];
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState({}, '', '/chats');
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn()
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe('CLI-M1 Web UI live SSE & ui.command synchronization', () => {
  it('extractTodoSummaryFromRecords handles chat.todo_updated overrides and empty clears', () => {
    const records: ChatRecord[] = [
      {
        chatId: CHAT_ID,
        sequence: 1,
        kind: 'tool.start',
        data: {
          toolCallId: 'c1',
          name: 'todowrite',
          input: JSON.stringify({ todos: [{ content: 'Tool task', status: 'pending' }] })
        },
        createdAt: '2026-12-12T00:00:01.000Z'
      },
      {
        chatId: CHAT_ID,
        sequence: 2,
        kind: 'chat.todo_updated',
        data: {
          items: [
            { content: 'CLI task A', status: 'completed' },
            { content: 'CLI task B', status: 'in_progress', activeForm: 'Working on B' }
          ]
        },
        createdAt: '2026-12-12T00:00:02.000Z'
      }
    ];

    const populated = extractTodoSummaryFromRecords(records, '2026-12-12T00:00:02.000Z');
    expect(populated?.total).toBe(2);
    expect(populated?.completed).toBe(1);
    expect(populated?.inProgress).toBe(1);
    expect(populated?.activeText).toBe('Working on B');

    const cleared = extractTodoSummaryFromRecords(
      [
        ...records,
        {
          chatId: CHAT_ID,
          sequence: 3,
          kind: 'chat.todo_updated',
          data: { items: [] },
          createdAt: '2026-12-12T00:00:03.000Z'
        }
      ],
      '2026-12-12T00:00:03.000Z'
    );
    expect(cleared).toBeUndefined();
  });

  it('ignores pre-existing ui.command records on mount, then executes live ui.command, todo_updated, and agent_note SSE updates', async () => {
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const encoder = new TextEncoder();
    const getChatCalls: number[] = [];
    let currentChat = makeChat(CHAT_ID, 'Live CLI Sync Chat');

    const initialRecords: ChatRecord[] = [
      {
        chatId: CHAT_ID,
        sequence: 1,
        kind: 'ui.command',
        data: { action: 'open_file', path: 'src/stale-before-mount.ts' },
        createdAt: '2026-12-12T00:00:01.000Z'
      },
      {
        chatId: CHAT_ID,
        sequence: 2,
        executionId: EXEC_ID,
        kind: 'terminal',
        data: {
          outcome: 'succeeded',
          text: 'Updated store.mjs',
          turnChangesSummary: {
            source: 'git_snapshot',
            fileCount: 1,
            additions: 1,
            deletions: 1,
            truncated: false,
            files: [{ file: 'src/store.mjs', status: 'modified', additions: 1, deletions: 1 }]
          }
        },
        createdAt: '2026-12-12T00:00:02.000Z'
      }
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(`/api/chats/${CHAT_ID}/events`)) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
          }
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' }
        });
      }
      if (url === `/api/chats/${CHAT_ID}`) {
        getChatCalls.push(Date.now());
        return new Response(JSON.stringify({ data: currentChat }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (url.startsWith(`/api/chats/${CHAT_ID}/inputs`)) {
        return new Response(
          JSON.stringify({
            data: [
              {
                inputId: INPUT_ID,
                chatId: CHAT_ID,
                kind: 'message',
                text: 'edit store',
                status: 'succeeded',
                queueOrder: 1,
                revision: 2,
                executionId: EXEC_ID,
                createdAt: '2026-12-12T00:00:00.000Z',
                updatedAt: '2026-12-12T00:00:02.000Z'
              }
            ]
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' }
          }
        );
      }
      if (url.startsWith(`/api/chats/${CHAT_ID}/executions/${EXEC_ID}/turn-snapshot`)) {
        return new Response(
          JSON.stringify({
            data: {
              executionId: EXEC_ID,
              source: 'git-worktree',
              status: 'ready',
              files: [
                {
                  path: 'src/store.mjs',
                  status: 'modified',
                  additions: 1,
                  deletions: 1,
                  patch: '--- a/src/store.mjs\n+++ b/src/store.mjs\n@@ -1 +1 @@\n-old\n+new\n'
                }
              ],
              truncated: false
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.startsWith(`/api/chats/${CHAT_ID}/records`)) {
        return new Response(
          JSON.stringify({
            data: { records: initialRecords, hasMore: false, nextAfterSequence: 2 }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url === `/api/chats/${CHAT_ID}/workspace`) {
        return new Response(JSON.stringify({ data: makeWorkspaceSummary(CHAT_ID) }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (url.startsWith(`/api/chats/${CHAT_ID}/workspace/tree`)) {
        return new Response(
          JSON.stringify({
            data: {
              chatId: CHAT_ID,
              directory: '/tmp/sidera-ui-repo',
              relativePath: '',
              status: 'ready',
              entries: [
                {
                  name: 'src',
                  path: 'src',
                  kind: 'directory',
                  expandable: true,
                  ignoredOrHeavy: false,
                  referenceable: true
                }
              ],
              totalEntries: 1,
              truncated: false
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.startsWith(`/api/chats/${CHAT_ID}/workspace/file-preview`)) {
        return new Response(
          JSON.stringify({
            data: {
              kind: 'text',
              path: 'src/store.mjs',
              sizeBytes: 66,
              truncated: false,
              content: 'const line1 = 1;\nexport const storeReady = true;\nconst line3 = 3;\n'
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.startsWith(`/api/chats/${CHAT_ID}/workspace/file-diff`)) {
        return new Response(
          JSON.stringify({
            data: {
              path: 'src/store.mjs',
              status: 'ready',
              untracked: false,
              truncated: false,
              patch:
                'diff --git a/src/store.mjs b/src/store.mjs\n--- a/src/store.mjs\n+++ b/src/store.mjs\n@@ -1,2 +1,2 @@\n-const storeReady = false;\n+export const storeReady = true;\n'
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.startsWith(`/api/chats/${CHAT_ID}/workspace/diff`)) {
        return new Response(
          JSON.stringify({
            data: {
              status: 'ready',
              files: [
                {
                  path: 'src/store.mjs',
                  status: 'modified',
                  additions: 1,
                  deletions: 1,
                  patch: '@@ -1 +1 @@\n-old\n+new\n'
                }
              ],
              truncated: false
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url === `/api/chats/${CHAT_ID}/project-context`) {
        return new Response(
          JSON.stringify({
            data: {
              chatId: CHAT_ID,
              workspaceDirectory: '/tmp/sidera-ui-repo',
              authorized: true,
              projectRoots: ['/tmp/sidera-ui-repo']
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url === `/api/chats/${CHAT_ID}/directory-suggestions`) {
        return new Response(JSON.stringify({ data: { suggestions: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (url === `/api/executions/${EXEC_ID}`) {
        return new Response(
          JSON.stringify({
            data: {
              executionId: EXEC_ID,
              runtimeId: ROLE_ID,
              state: 'succeeded',
              requestedModel: { providerId: 'codex', modelId: 'gpt-5' },
              lastEventSequence: 1,
              updatedAt: '2026-12-12T00:00:02.000Z'
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url === '/api/local-apps') {
        return new Response(JSON.stringify({ data: { apps: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const role = makeRole();
    render(
      <ChatWorkspace
        chat={currentChat}
        role={role}
        roles={[role]}
        configs={[]}
        runtimes={[]}
        onChatChanged={vi.fn()}
        onArchive={vi.fn()}
      />
    );

    await waitFor(() => expect(streamController).toBeDefined());
    // Historical ui.command from before mount MUST NOT open the drawer/preview!
    expect(screen.queryByText('src/stale-before-mount.ts')).toBeNull();

    const pushSse = (record: ChatRecord) => {
      act(() => {
        streamController!.enqueue(
          encoder.encode(`id: ${record.sequence}\ndata: ${JSON.stringify(record)}\n\n`)
        );
      });
    };

    // 1. Live chat.todo_updated renders in dock, then empty items clears it
    pushSse({
      chatId: CHAT_ID,
      sequence: 3,
      kind: 'chat.todo_updated',
      data: {
        items: [{ content: 'Finish CLI integration', status: 'in_progress', activeForm: 'Integrating CLI' }]
      },
      createdAt: '2026-12-12T00:00:03.000Z'
    });
    await waitFor(() => {
      expect(screen.getAllByText('Integrating CLI').length).toBeGreaterThan(0);
    });

    currentChat = { ...currentChat, todoSummary: undefined, updatedAt: '2026-12-12T00:00:04.000Z' };
    pushSse({
      chatId: CHAT_ID,
      sequence: 4,
      kind: 'chat.todo_updated',
      data: { items: [] },
      createdAt: '2026-12-12T00:00:04.000Z'
    });
    await waitFor(() => expect(screen.queryByText('Integrating CLI')).toBeNull());

    // 2. Live chat.agent_note schedules chat refresh
    const callsBeforeNote = getChatCalls.length;
    pushSse({
      chatId: CHAT_ID,
      sequence: 5,
      kind: 'chat.agent_note',
      data: { text: 'Agent milestone complete', status: 'done' },
      createdAt: '2026-12-12T00:00:05.000Z'
    });
    await waitFor(() => expect(getChatCalls.length).toBeGreaterThan(callsBeforeNote));

    // 3. Live ui.command open_file with lineStart/lineEnd opens drawer, previews src/store.mjs & highlights lines 2-3
    pushSse({
      chatId: CHAT_ID,
      sequence: 6,
      kind: 'ui.command',
      data: { action: 'open_file', path: 'src/store.mjs', lineStart: 2, lineEnd: 3 },
      createdAt: '2026-12-12T00:00:06.000Z'
    });
    await screen.findByText(/storeReady/);
    await waitFor(() => {
      expect(document.querySelector('[data-line="2"]')).toHaveClass('is-highlighted-line');
      expect(document.querySelector('[data-line="3"]')).toHaveClass('is-highlighted-line');
      expect(document.querySelector('[data-line="1"]')).not.toHaveClass('is-highlighted-line');
    });

    // 4. Live ui.command open_diff with source='working-tree' & layout='split' renders Split diff view (no MutationObserver)
    pushSse({
      chatId: CHAT_ID,
      sequence: 7,
      kind: 'ui.command',
      data: { action: 'open_diff', source: 'working-tree', layout: 'split' },
      createdAt: '2026-12-12T00:00:07.000Z'
    });
    await waitFor(() => {
      const splitBtn = screen.getByRole('button', { name: 'Split' });
      expect(splitBtn).toHaveAttribute('aria-pressed', 'true');
      expect(document.querySelector('.diff-view__split-table, .diff-view--split')).not.toBeNull();
    });
  });

  it('connects /api/ui-events in App.tsx when EventSource exists and avoids extra requests when EventSource is absent', async () => {
    const fetchCalls: string[] = [];
    let chatList = [makeChat(CHAT_ID, 'Chat One')];
    const role = makeRole();

    const makeFetch = () =>
      vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        fetchCalls.push(url);
        if (url.startsWith('/api/chats?')) {
          return new Response(JSON.stringify({ data: chatList }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        if (url.startsWith('/api/roles?')) {
          return new Response(JSON.stringify({ data: [role] }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        if (url.startsWith('/api/runtime-configs?')) {
          return new Response(JSON.stringify({ data: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        if (url === '/api/runtimes') {
          return new Response(JSON.stringify({ data: [], preferences: {} }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        if (url === '/api/credentials' || url.startsWith('/api/resources?')) {
          return new Response(JSON.stringify({ data: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        if (url === `/api/chats/${CHAT_2_ID}`) {
          return new Response(JSON.stringify({ data: makeChat(CHAT_2_ID, 'Chat Two') }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        if (url.startsWith(`/api/chats/${CHAT_2_ID}/records`)) {
          return new Response(
            JSON.stringify({ data: { records: [], hasMore: false, nextAfterSequence: 0 } }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (url.startsWith(`/api/chats/${CHAT_2_ID}/inputs`)) {
          return new Response(JSON.stringify({ data: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        if (url.startsWith(`/api/chats/${CHAT_2_ID}/workspace`)) {
          return new Response(JSON.stringify({ data: makeWorkspaceSummary(CHAT_2_ID) }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        if (url === `/api/chats/${CHAT_2_ID}/project-context`) {
          return new Response(
            JSON.stringify({
              data: {
                chatId: CHAT_2_ID,
                workspaceDirectory: '/tmp/sidera-ui-repo',
                authorized: true,
                projectRoots: []
              }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (url === `/api/chats/${CHAT_2_ID}/directory-suggestions`) {
          return new Response(JSON.stringify({ data: { suggestions: [] } }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      });

    // 1. Without EventSource: 0 requests to /api/ui-events
    vi.stubGlobal('EventSource', undefined);
    vi.stubGlobal('fetch', makeFetch());
    const firstMount = render(<App />);
    await waitFor(() => expect(fetchCalls.some((u) => u.startsWith('/api/chats?'))).toBe(true));
    expect(fetchCalls.some((u) => u.includes('/api/ui-events'))).toBe(false);
    firstMount.unmount();

    // 2. With EventSource: opens /api/ui-events once and processes chats.changed / catalog.changed / chat.unread / ui.open_chat
    fetchCalls.length = 0;
    vi.stubGlobal('EventSource', MockUiEventSource as unknown as typeof EventSource);
    render(<App />);

    await waitFor(() => expect(MockUiEventSource.instances).toHaveLength(1));
    const uiEs = MockUiEventSource.instances[0]!;
    expect(uiEs.url).toBe('/api/ui-events');

    const chatsFetchCountBefore = fetchCalls.filter((u) => u.startsWith('/api/chats?')).length;
    const rolesFetchCountBefore = fetchCalls.filter((u) => u.startsWith('/api/roles?')).length;

    chatList = [makeChat(CHAT_ID, 'Chat One'), makeChat(CHAT_2_ID, 'Chat Two')];
    act(() => {
      uiEs.emit('chats.changed', { type: 'chats.changed', chatId: CHAT_2_ID });
      uiEs.emit('catalog.changed', { type: 'catalog.changed', resource: 'roles' });
      uiEs.emit('chat.unread', { type: 'chat.unread', chatId: CHAT_ID });
    });

    await waitFor(() => {
      expect(fetchCalls.filter((u) => u.startsWith('/api/chats?')).length).toBeGreaterThan(
        chatsFetchCountBefore
      );
      expect(fetchCalls.filter((u) => u.startsWith('/api/roles?')).length).toBeGreaterThan(
        rolesFetchCountBefore
      );
    });
    expect(isChatUnread(chatList[0]!, loadChatReadState(), null)).toBe(true);

    // focus: false MUST NOT hijack/switch the active chat!
    act(() => {
      uiEs.emit('ui.open_chat', { type: 'ui.open_chat', chatId: CHAT_2_ID, focus: false });
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(window.location.pathname).not.toContain(CHAT_2_ID);

    // focus: true navigates cleanly
    act(() => {
      uiEs.emit('ui.open_chat', { type: 'ui.open_chat', chatId: CHAT_2_ID, focus: true });
    });
    await waitFor(() => expect(window.location.pathname).toContain(CHAT_2_ID));

    // Only a single EventSource instance remained connected across state refreshes!
    expect(MockUiEventSource.instances).toHaveLength(1);
    cleanup();
    expect(uiEs.closed).toBe(true);
  });
});

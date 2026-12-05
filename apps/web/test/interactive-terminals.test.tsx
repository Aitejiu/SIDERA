// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, chatApi } from '../src/shared/api/client.js';
import type { RuntimeInstallation } from '../src/features/chat/types.js';
import { isComposingKey } from '../src/shared/ui/imeGuard.js';
import { createPtyResizeCoalescer, PTY_RESIZE_SETTLE_MS } from '../src/features/terminals/ptyResizeCoalescer.js';
import { createTerminalWriteQueue } from '../src/features/terminals/terminalWriteQueue.js';
import { textToKeyTokens } from '../src/features/terminals/terminalKeyTokens.js';
import type {
  InteractiveTerminalEvent,
  InteractiveTerminalScreenSnapshot,
  InteractiveTerminalSnapshot
} from '../src/features/terminals/types.js';
import { TerminalsListPage } from '../src/features/terminals/TerminalsListPage.js';
import { TerminalDetailPage } from '../src/features/terminals/TerminalDetailPage.js';
import { App } from '../src/App.js';

const TERMINAL_ID = '11111111-1111-4111-8111-111111111111';
const RUNTIME_CODEX_ID = '22222222-2222-4222-8222-222222222222';
const RUNTIME_OPENCODE_ID = '33333333-3333-4333-8333-333333333333';
const RUNTIME_CLAUDE_ID = '44444444-4444-4444-8444-444444444444';
const RUNTIME_PI_ID = '55555555-5555-4555-8555-555555555555';
const LEASE_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const LEASE_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function makeSnapshot(
  overrides: Partial<InteractiveTerminalSnapshot> = {}
): InteractiveTerminalSnapshot {
  return {
    terminalId: TERMINAL_ID,
    runtimeId: RUNTIME_CODEX_ID,
    runtimeKind: 'codex',
    workspaceDirectory: '/tmp/wb-project',
    generation: 1,
    identity: {
      coreId: 'core-1',
      address: 't1',
      pid: 41001,
      createdMs: 1700000000000
    },
    state: 'live',
    cols: 100,
    rows: 30,
    nativeStatus: 'idle',
    turn: 0,
    exitCode: null,
    signal: null,
    exitReason: null,
    control: null,
    createdAt: '2026-12-02T10:00:00.000Z',
    closedAt: null,
    ...overrides
  };
}

function makeScreen(
  overrides: Partial<InteractiveTerminalScreenSnapshot> = {}
): InteractiveTerminalScreenSnapshot {
  return {
    terminalId: TERMINAL_ID,
    generation: 1,
    cols: 100,
    rows: 30,
    text: 'Codex TUI initial prompt >',
    complete: true,
    how: 'screen',
    capturedAt: '2026-12-02T10:00:00.000Z',
    ...overrides
  };
}

function makeRuntimes(): readonly RuntimeInstallation[] {
  return [
    {
      runtimeId: RUNTIME_CODEX_ID,
      kind: 'codex',
      executablePath: '/opt/bin/codex',
      version: '0.172.0',
      capabilities: {
        interactiveTerminal: {
          status: 'supported',
          reasonCode: 'codex_interactive_herdr_core',
          constraints: { backend: 'herdr-core', requiresNoDaemon: true }
        }
      },
      registeredAt: '2026-12-02T09:00:00.000Z'
    },
    {
      runtimeId: RUNTIME_OPENCODE_ID,
      kind: 'opencode',
      executablePath: '/opt/bin/opencode',
      version: '2.2.7',
      capabilities: {
        interactiveTerminal: {
          status: 'unsupported',
          reasonCode: 'protocol_adapter_no_pty',
          constraints: {}
        }
      },
      registeredAt: '2026-12-02T09:00:00.000Z'
    },
    {
      runtimeId: RUNTIME_CLAUDE_ID,
      kind: 'claude',
      executablePath: '/opt/bin/claude',
      version: '2.1.322',
      capabilities: {
        interactiveTerminal: {
          status: 'unsupported',
          reasonCode: 'protocol_adapter_no_pty',
          constraints: {}
        }
      },
      registeredAt: '2026-12-02T09:00:00.000Z'
    },
    {
      runtimeId: RUNTIME_PI_ID,
      kind: 'pi',
      executablePath: '/opt/bin/pi',
      version: '1.5.2',
      capabilities: {
        interactiveTerminal: {
          status: 'unsupported',
          reasonCode: 'protocol_adapter_no_pty',
          constraints: {}
        }
      },
      registeredAt: '2026-12-02T09:00:00.000Z'
    }
  ];
}

class MockEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: MockEventSource[] = [];

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSED = 2;
  readonly url: string;
  readyState = MockEventSource.OPEN;
  onopen: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  private listeners = new Map<string, Set<(ev: MessageEvent<string>) => void>>();

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: (ev: MessageEvent<string>) => void): void {
    let bucket = this.listeners.get(type);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(type, bucket);
    }
    bucket.add(listener);
  }

  removeEventListener(type: string, listener: (ev: MessageEvent<string>) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(event: InteractiveTerminalEvent): void {
    if (this.readyState === MockEventSource.CLOSED) return;
    const msg = new MessageEvent(event.type, {
      data: JSON.stringify(event),
      lastEventId: String(event.sequence)
    });
    for (const listener of [...(this.listeners.get(event.type) ?? [])]) {
      listener(msg);
    }
  }

  emitOpen(): void {
    if (this.readyState === MockEventSource.CLOSED) return;
    this.readyState = MockEventSource.OPEN;
    this.onopen?.(new Event('open'));
  }

  emitError(nextState: number = MockEventSource.CONNECTING): void {
    this.readyState = nextState;
    this.onerror?.(new Event('error'));
  }

  close(): void {
    this.readyState = MockEventSource.CLOSED;
  }
}

const originalEventSource = globalThis.EventSource;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  MockEventSource.instances = [];
  globalThis.EventSource = MockEventSource as unknown as typeof EventSource;
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.history.replaceState({}, '', '/');
});

afterEach(() => {
  cleanup();
  globalThis.EventSource = originalEventSource;
  globalThis.fetch = originalFetch;
  window.sessionStorage.clear();
  window.localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('W14-T2 pure helpers', () => {
  it('detects IME composition via both nativeEvent.isComposing and keyCode 229', () => {
    expect(isComposingKey({ isComposing: true, keyCode: 13 })).toBe(true);
    expect(isComposingKey({ nativeEvent: { isComposing: true, keyCode: 13 } })).toBe(true);
    expect(isComposingKey({ nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true);
    expect(isComposingKey({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(isComposingKey({ nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false);
    expect(isComposingKey({ isComposing: false, keyCode: 13 })).toBe(false);
  });

  it('coalesces resize bursts over 150ms, skips origin===target, and cancels cleanly', () => {
    const sent: Array<{ cols: number; rows: number }> = [];
    const timers = new Map<number, () => void>();
    let nextId = 1;
    const coalescer = createPtyResizeCoalescer({
      initialSize: { cols: 100, rows: 30 },
      settleMs: PTY_RESIZE_SETTLE_MS,
      setTimer: (fn) => {
        const id = nextId++;
        timers.set(id, fn);
        return id;
      },
      clearTimer: (id) => {
        timers.delete(id as number);
      },
      onSend: (cols, rows) => {
        sent.push({ cols, rows });
      }
    });

    // Rapid burst ending back at origin sends zero requests.
    coalescer.schedule(110, 32);
    coalescer.schedule(120, 36);
    coalescer.schedule(100, 30);
    for (const fn of [...timers.values()]) fn();
    expect(sent).toEqual([]);

    // Burst settling at a new size sends exactly once with final dimensions.
    coalescer.schedule(108, 31);
    coalescer.schedule(116, 34);
    expect(timers.size).toBe(1);
    for (const fn of [...timers.values()]) fn();
    expect(sent).toEqual([{ cols: 116, rows: 34 }]);

    // Cancel drops pending resize on lease loss or unmount.
    coalescer.schedule(130, 40);
    coalescer.cancel();
    expect(timers.size).toBe(0);
    expect(sent).toEqual([{ cols: 116, rows: 34 }]);
  });

  it('serializes per-terminal write tasks in strict FIFO order without poisoning after an error', async () => {
    const queue = createTerminalWriteQueue();
    const order: string[] = [];
    let releaseFirst!: () => void;

    const first = queue.enqueue(
      () =>
        new Promise<string>((resolve) => {
          order.push('start-1');
          releaseFirst = () => {
            order.push('end-1');
            resolve('ok-1');
          };
        })
    );
    const second = queue.enqueue(async () => {
      order.push('start-2');
      throw new Error('boom');
    });
    const third = queue.enqueue(async () => {
      order.push('start-3');
      return 'ok-3';
    });

    await Promise.resolve();
    expect(order).toEqual(['start-1']);
    releaseFirst();
    await expect(first).resolves.toBe('ok-1');
    await expect(second).rejects.toThrow('boom');
    await expect(third).resolves.toBe('ok-3');
    expect(order).toEqual(['start-1', 'end-1', 'start-2', 'start-3']);
  });

  it('maps single-line key text to valid herdr-core key tokens without Enter', () => {
    expect(textToKeyTokens('wb-tab1')).toEqual({
      ok: true,
      keys: ['w', 'b', '-', 't', 'a', 'b', '1']
    });
    expect(textToKeyTokens('a b\tc')).toEqual({
      ok: true,
      keys: ['a', 'space', 'b', 'tab', 'c']
    });
    expect(textToKeyTokens('line1\nline2').ok).toBe(false);
    expect(textToKeyTokens('').ok).toBe(false);
  });
});

describe('W14-T2 strict interactive terminal HTTP decoder', () => {
  it('rejects malformed 2xx payloads lacking exact data envelope or core fields', async () => {
    const badPayloads: Array<[number, unknown]> = [
      [200, makeSnapshot()],
      [200, { data: makeSnapshot(), error: 'oops' }],
      [200, { data: { ...makeSnapshot(), runtimeKind: 'opencode' } }],
      [200, { data: { ...makeSnapshot(), generation: 0 } }],
      [200, 'not-json']
    ];
    for (const [status, body] of badPayloads) {
      globalThis.fetch = vi.fn(async () =>
        new Response(typeof body === 'string' ? body : JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' }
        })
      ) as typeof fetch;
      await expect(chatApi.getInteractiveTerminal(TERMINAL_ID)).rejects.toMatchObject({
        reasonCode: 'interactive_terminal_response_invalid'
      });
    }
  });
});

describe('W14-T2 TerminalsListPage and capability-gated creation', () => {
  it('only allows Codex installations with supported interactiveTerminal and disables protocol adapters with reason', async () => {
    const user = userEvent.setup();
    vi.spyOn(chatApi, 'listInteractiveTerminals').mockResolvedValue([]);
    const createSpy = vi
      .spyOn(chatApi, 'createInteractiveTerminal')
      .mockResolvedValue(makeSnapshot());
    const onOpenTerminal = vi.fn();

    render(
      <TerminalsListPage
        runtimes={makeRuntimes()}
        onOpenTerminal={onOpenTerminal}
        onOpenRuntimes={vi.fn()}
      />
    );

    await waitFor(() => expect(chatApi.listInteractiveTerminals).toHaveBeenCalledTimes(1));
    await user.click(screen.getAllByRole('button', { name: /新建交互终端/ })[0]!);
    const dialog = await screen.findByRole('dialog', { name: '新建交互终端' });

    const codexRadio = within(dialog).getByRole('radio', { name: /Codex/i });
    expect(codexRadio).not.toBeDisabled();
    expect(codexRadio).toBeChecked();

    for (const label of [/OpenCode/i, /Claude/i, /Pi/i]) {
      const radio = within(dialog).getByRole('radio', { name: label });
      expect(radio).toBeDisabled();
    }
    expect(
      within(dialog).getAllByText(/协议型后端不支持交互终端，请在聊天工作区使用/).length
    ).toBeGreaterThanOrEqual(3);

    const dirInput = within(dialog).getByLabelText(/工作目录/);
    expect(dirInput).toHaveValue('');
    await user.type(dirInput, '/tmp/wb-project');

    const submit = within(dialog).getByRole('button', { name: '创建交互终端' });
    await user.click(submit);

    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeId: RUNTIME_CODEX_ID,
        directory: '/tmp/wb-project',
        cols: 100,
        rows: 30,
        operationId: expect.any(String)
      })
    );
    expect(onOpenTerminal).toHaveBeenCalledWith(expect.objectContaining({ terminalId: TERMINAL_ID }));
  });
});

describe('W14-T2 closing terminal ObjectTab never calls /close', () => {
  it('closes the terminal ObjectTab cleanly without invoking POST /close', async () => {
    const user = userEvent.setup();
    window.history.replaceState({}, '', `/terminals/${TERMINAL_ID}`);
    vi.spyOn(chatApi, 'listChats').mockResolvedValue([]);
    vi.spyOn(chatApi, 'listRoles').mockResolvedValue([]);
    vi.spyOn(chatApi, 'listRuntimeConfigs').mockResolvedValue([]);
    vi.spyOn(chatApi, 'listRuntimes').mockResolvedValue(makeRuntimes());
    vi.spyOn(chatApi, 'listCredentials').mockResolvedValue([]);
    vi.spyOn(chatApi, 'listResources').mockResolvedValue([]);
    vi.spyOn(chatApi, 'listInteractiveTerminals').mockResolvedValue([makeSnapshot()]);
    const closeSpy = vi.spyOn(chatApi, 'closeInteractiveTerminal');

    render(<App />);

    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    act(() => {
      MockEventSource.instances[0]!.emit({
        type: 'snapshot',
        sequence: 1,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:00.000Z',
        snapshot: makeSnapshot(),
        screen: makeScreen()
      });
    });

    await user.click(screen.getByRole('button', { name: '对话' }));
    await waitFor(() => expect(window.location.pathname).toBe('/chats'));
    const closeTabButton = await screen.findByRole('button', { name: /关闭 .*t1|关闭 交互终端/ });
    await user.click(closeTabButton);

    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: /关闭 .*t1|关闭 交互终端/ })
      ).not.toBeInTheDocument()
    );
    expect(window.location.pathname).toBe('/chats');
    expect(closeSpy).not.toHaveBeenCalled();
  });
});

describe('W14-T2 dual-tab observation, takeover, fencing, IME, generation guard and focus', () => {
  it('starts read-only with zero writes/resize, never persists viewerId, and handoffs cleanly between Tab 1 and Tab 2', async () => {
    const user = userEvent.setup();
    const inputSpy = vi.spyOn(chatApi, 'sendInteractiveTerminalInput');
    const keysSpy = vi.spyOn(chatApi, 'sendInteractiveTerminalKeys');
    const interruptSpy = vi.spyOn(chatApi, 'interruptInteractiveTerminal');
    const resizeSpy = vi.spyOn(chatApi, 'resizeInteractiveTerminal');
    const readScreenSpy = vi.spyOn(chatApi, 'readInteractiveTerminalScreen');

    const acquiredByTab1 = makeSnapshot({
      control: {
        leaseId: LEASE_1,
        viewerId: 'tab-1',
        leaseVersion: 1,
        acquiredAt: '2026-12-02T10:00:01.000Z'
      }
    });
    const releasedSnap = makeSnapshot({ control: null });
    const acquiredByTab2 = makeSnapshot({
      control: {
        leaseId: LEASE_2,
        viewerId: 'tab-2',
        leaseVersion: 3,
        acquiredAt: '2026-12-02T10:00:05.000Z'
      }
    });

    vi.spyOn(chatApi, 'acquireInteractiveTerminalControl').mockImplementation(async (_id, req) => {
      if (req.viewerId === 'tab-1') return acquiredByTab1;
      if (req.viewerId === 'tab-2') return acquiredByTab2;
      throw new ApiError(409, 'terminal_control_held', 'Control held');
    });
    vi.spyOn(chatApi, 'releaseInteractiveTerminalControl').mockResolvedValue(releasedSnap);

    render(
      <div>
        <div data-testid="tab-1">
          <TerminalDetailPage terminalId={TERMINAL_ID} viewerId="tab-1" onBack={vi.fn()} />
        </div>
        <div data-testid="tab-2">
          <TerminalDetailPage terminalId={TERMINAL_ID} viewerId="tab-2" onBack={vi.fn()} />
        </div>
      </div>
    );

    await waitFor(() => expect(MockEventSource.instances).toHaveLength(2));
    const [es1, es2] = MockEventSource.instances as [MockEventSource, MockEventSource];
    expect(es1.url).toContain('viewerId=tab-1');
    expect(es2.url).toContain('viewerId=tab-2');

    // viewerId MUST NEVER be stored in sessionStorage or localStorage.
    expect(window.sessionStorage.length).toBe(0);
    expect(window.localStorage.length).toBe(0);

    act(() => {
      const snapEvent: InteractiveTerminalEvent = {
        type: 'snapshot',
        sequence: 1,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:00.000Z',
        snapshot: makeSnapshot(),
        screen: makeScreen()
      };
      es1.emit(snapEvent);
      es2.emit(snapEvent);
    });

    const tab1 = within(screen.getByTestId('tab-1'));
    const tab2 = within(screen.getByTestId('tab-2'));

    expect(tab1.getByText('只读观察（可接管）')).toBeInTheDocument();
    expect(tab2.getByText('只读观察（可接管）')).toBeInTheDocument();
    expect(tab1.getByLabelText('终端输入')).toBeDisabled();
    expect(tab2.getByLabelText('终端输入')).toBeDisabled();
    expect(inputSpy).not.toHaveBeenCalled();
    expect(keysSpy).not.toHaveBeenCalled();
    expect(interruptSpy).not.toHaveBeenCalled();
    expect(resizeSpy).not.toHaveBeenCalled();
    expect(readScreenSpy).not.toHaveBeenCalled();

    // Tab 1 acquires control -> focus moves cleanly to Tab 1 input, Tab 2 becomes disabled observer.
    const tab1AcquireBtn = tab1.getByRole('button', { name: '接管控制' });
    tab1AcquireBtn.focus();
    await user.click(tab1AcquireBtn);

    act(() => {
      const leaseEvent: InteractiveTerminalEvent = {
        type: 'lease',
        sequence: 2,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:01.000Z',
        control: acquiredByTab1.control,
        leaseVersion: 1
      };
      es1.emit(leaseEvent);
      es2.emit(leaseEvent);
    });

    expect(tab1.getByText('本视图控制中（单写者）')).toBeInTheDocument();
    expect(tab2.getByText('只读观察（另一视图控制中）')).toBeInTheDocument();
    expect(tab2.getByRole('button', { name: '接管控制' })).toBeDisabled();
    expect(document.activeElement).toBe(tab1.getByLabelText('终端输入'));

    // IME Enter (isComposing / keyCode 229) MUST NOT submit.
    const tab1Input = tab1.getByLabelText('终端输入');
    await user.type(tab1Input, '你好');
    fireEvent.keyDown(tab1Input, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(tab1Input, { key: 'Enter', keyCode: 229 });
    expect(inputSpy).not.toHaveBeenCalled();
    expect(tab1Input).toHaveValue('你好');

    // Tab 1 releases control -> focus moves back to Tab 1 "接管控制" button (never document.body).
    const tab1ReleaseBtn = tab1.getByRole('button', { name: '释放控制' });
    tab1ReleaseBtn.focus();
    await user.click(tab1ReleaseBtn);

    act(() => {
      const leaseEvent: InteractiveTerminalEvent = {
        type: 'lease',
        sequence: 3,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:03.000Z',
        control: null,
        leaseVersion: 2
      };
      es1.emit(leaseEvent);
      es2.emit(leaseEvent);
    });

    await waitFor(() =>
      expect(document.activeElement).toBe(tab1.getByRole('button', { name: '接管控制' }))
    );

    // Tab 2 acquires control -> remote SSE MUST NOT steal focus from Tab 1.
    const tab2AcquireBtn = tab2.getByRole('button', { name: '接管控制' });
    await user.click(tab2AcquireBtn);
    act(() => {
      es1.emit({
        type: 'lease',
        sequence: 4,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:05.000Z',
        control: acquiredByTab2.control,
        leaseVersion: 3
      });
    });

    expect(tab2.getByText('本视图控制中（单写者）')).toBeInTheDocument();
    expect(tab1.getByText('只读观察（另一视图控制中）')).toBeInTheDocument();
    expect(document.activeElement).not.toBe(tab1.getByLabelText('终端输入'));
  });

  it('preserves unsent draft on 409 lease_expired/generation_mismatch and keeps same operationId on 503 ambiguous retry', async () => {
    const user = userEvent.setup();
    const controlled = makeSnapshot({
      control: {
        leaseId: LEASE_1,
        viewerId: 'tab-1',
        leaseVersion: 1,
        acquiredAt: '2026-12-02T10:00:01.000Z'
      }
    });
    const getSpy = vi.spyOn(chatApi, 'getInteractiveTerminal').mockResolvedValue(
      makeSnapshot({ control: null })
    );
    const keysSpy = vi.spyOn(chatApi, 'sendInteractiveTerminalKeys');

    render(<TerminalDetailPage terminalId={TERMINAL_ID} viewerId="tab-1" onBack={vi.fn()} />);
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    act(() => {
      MockEventSource.instances[0]!.emit({
        type: 'snapshot',
        sequence: 1,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:01.000Z',
        snapshot: controlled,
        screen: makeScreen()
      });
    });

    const input = screen.getByLabelText('终端输入');
    await user.type(input, 'wb-draft');

    // First: 503 ambiguous error keeps exact operationId and allows explicit same-ID retry.
    keysSpy.mockRejectedValueOnce(
      new ApiError(503, 'herdr_core_unavailable', 'Transport unavailable')
    );
    await user.click(screen.getByRole('button', { name: '发送按键文本（不回车）' }));

    await waitFor(() => expect(screen.getByRole('button', { name: '按原操作重试' })).toBeInTheDocument());
    expect(input).toHaveValue('wb-draft');
    const firstOperationId = keysSpy.mock.calls[0]![1].operationId;

    keysSpy.mockResolvedValueOnce({
      operationId: firstOperationId,
      terminalId: TERMINAL_ID,
      generation: 1,
      kind: 'keys',
      accepted: true,
      turn: 0,
      recordedAt: '2026-12-02T10:00:02.000Z'
    });
    await user.click(screen.getByRole('button', { name: '按原操作重试' }));
    await waitFor(() => expect(keysSpy).toHaveBeenCalledTimes(2));
    expect(keysSpy.mock.calls[1]![1].operationId).toBe(firstOperationId);
    expect(input).toHaveValue('');

    // Next: 409 terminal_lease_expired preserves draft and refreshes authoritative GET snapshot.
    await user.type(input, 'keep-my-draft');
    keysSpy.mockRejectedValueOnce(
      new ApiError(409, 'terminal_lease_expired', 'Lease expired')
    );
    await user.click(screen.getByRole('button', { name: '发送按键文本（不回车）' }));

    await waitFor(() => expect(getSpy).toHaveBeenCalledWith(TERMINAL_ID));
    expect(input).toHaveValue('keep-my-draft');
    expect(screen.getByText(/租约已失效/)).toBeInTheDocument();
  });

  it('preserves unsent draft on 409 terminal_generation_mismatch and resyncs authoritative snapshot', async () => {
    const user = userEvent.setup();
    const controlledGen1 = makeSnapshot({
      generation: 1,
      control: {
        leaseId: LEASE_1,
        viewerId: 'tab-1',
        leaseVersion: 1,
        acquiredAt: '2026-12-02T10:00:01.000Z'
      }
    });
    const gen2Snapshot = makeSnapshot({
      generation: 2,
      control: null,
      identity: { coreId: 'core-1', address: 't2', pid: 41002, createdMs: 1700000002000 }
    });
    const getSpy = vi.spyOn(chatApi, 'getInteractiveTerminal').mockResolvedValue(gen2Snapshot);
    vi.spyOn(chatApi, 'sendInteractiveTerminalInput').mockRejectedValueOnce(
      new ApiError(409, 'terminal_generation_mismatch', 'Generation mismatch')
    );

    render(<TerminalDetailPage terminalId={TERMINAL_ID} viewerId="tab-1" onBack={vi.fn()} />);
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    act(() => {
      MockEventSource.instances[0]!.emit({
        type: 'snapshot',
        sequence: 1,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:01.000Z',
        snapshot: controlledGen1,
        screen: makeScreen()
      });
    });

    const input = screen.getByLabelText('终端输入');
    await user.type(input, 'keep-across-gen');
    await user.click(screen.getByRole('button', { name: '发送并回车' }));

    await waitFor(() => expect(getSpy).toHaveBeenCalledWith(TERMINAL_ID));
    expect(input).toHaveValue('keep-across-gen');
    expect(screen.getByRole('alert')).toHaveTextContent(/旧世代操作已被拦截/);
    expect(screen.getByText('第 2 代')).toBeInTheDocument();
  });

  it('cancels pending coalesced resize on lease loss and sends zero resize requests', async () => {
    const user = userEvent.setup();
    const controlled = makeSnapshot({
      control: {
        leaseId: LEASE_1,
        viewerId: 'tab-1',
        leaseVersion: 1,
        acquiredAt: '2026-12-02T10:00:01.000Z'
      }
    });
    const resizeSpy = vi.spyOn(chatApi, 'resizeInteractiveTerminal');

    render(<TerminalDetailPage terminalId={TERMINAL_ID} viewerId="tab-1" onBack={vi.fn()} />);
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    const es = MockEventSource.instances[0]!;
    act(() => {
      es.emit({
        type: 'snapshot',
        sequence: 1,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:01.000Z',
        snapshot: controlled,
        screen: makeScreen()
      });
    });

    const colsInput = screen.getByLabelText('终端列数');
    await user.clear(colsInput);
    await user.type(colsInput, '116');
    await user.click(screen.getByRole('button', { name: '应用尺寸' }));

    // Immediately lose control before the 150ms settle window expires.
    act(() => {
      es.emit({
        type: 'lease',
        sequence: 2,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:02.000Z',
        control: null,
        leaseVersion: 2
      });
    });

    await new Promise((resolve) => setTimeout(resolve, 220));
    expect(resizeSpy).not.toHaveBeenCalled();
  });

  it('shows non-blocking reconnect notice, clears it on snapshot, and stops reconnecting on 404', async () => {
    const getSpy = vi.spyOn(chatApi, 'getInteractiveTerminal');

    render(<TerminalDetailPage terminalId={TERMINAL_ID} viewerId="tab-1" onBack={vi.fn()} />);
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    const es = MockEventSource.instances[0]!;

    act(() => {
      es.emit({
        type: 'snapshot',
        sequence: 1,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:00.000Z',
        snapshot: makeSnapshot(),
        screen: makeScreen({ text: 'LIVE SCREEN' })
      });
    });

    act(() => {
      es.emitError(MockEventSource.CONNECTING);
    });
    expect(screen.getByText('实时流重连中…')).toBeInTheDocument();
    expect(screen.getByText('LIVE SCREEN')).toBeInTheDocument();

    act(() => {
      es.emitOpen();
      es.emit({
        type: 'snapshot',
        sequence: 1,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:04.000Z',
        snapshot: makeSnapshot(),
        screen: makeScreen({ text: 'RECONNECTED SCREEN' })
      });
    });
    expect(screen.queryByText('实时流重连中…')).not.toBeInTheDocument();
    expect(screen.getByText('RECONNECTED SCREEN')).toBeInTheDocument();

    // Closed stream + 404 probe stops reconnecting cleanly.
    getSpy.mockRejectedValueOnce(new ApiError(404, 'interactive_terminal_not_found', 'Not found'));
    act(() => {
      es.emitError(MockEventSource.CLOSED);
    });
    await waitFor(() => expect(getSpy).toHaveBeenCalledTimes(1));
    expect(MockEventSource.instances).toHaveLength(1);
  });

  it('requires explicit confirmation before calling POST /close and supports explicit recreate', async () => {
    const user = userEvent.setup();
    const recreateSpy = vi.spyOn(chatApi, 'recreateInteractiveTerminal').mockResolvedValue(
      makeSnapshot({
        generation: 2,
        identity: { coreId: 'core-1', address: 't2', pid: 41002, createdMs: 1700000002000 }
      })
    );
    const closeSpy = vi.spyOn(chatApi, 'closeInteractiveTerminal').mockResolvedValue(
      makeSnapshot({
        generation: 2,
        state: 'closed',
        exitCode: 0,
        exitReason: 'closed_by_user',
        closedAt: '2026-12-02T10:00:10.000Z',
        identity: { coreId: 'core-1', address: 't2', pid: 41002, createdMs: 1700000002000 }
      })
    );
    vi.spyOn(chatApi, 'readInteractiveTerminalScreen').mockResolvedValue(
      makeScreen({ generation: 2, text: 'GEN-2 SCREEN' })
    );

    render(<TerminalDetailPage terminalId={TERMINAL_ID} viewerId="tab-1" onBack={vi.fn()} />);
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    act(() => {
      MockEventSource.instances[0]!.emit({
        type: 'snapshot',
        sequence: 1,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:00.000Z',
        snapshot: makeSnapshot(),
        screen: makeScreen()
      });
    });

    await user.click(screen.getByRole('button', { name: '重建终端（新世代）' }));
    await waitFor(() => expect(recreateSpy).toHaveBeenCalledTimes(1));
    expect(recreateSpy).toHaveBeenCalledWith(
      TERMINAL_ID,
      expect.objectContaining({ expectedGeneration: 1, operationId: expect.any(String) })
    );
    expect(screen.getByText('第 2 代')).toBeInTheDocument();

    // Cancel close confirmation -> ZERO calls to /close.
    await user.click(screen.getByRole('button', { name: '关闭并销毁终端' }));
    const dialog = await screen.findByRole('dialog', { name: '关闭并销毁终端' });
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(closeSpy).not.toHaveBeenCalled();

    // Confirm close -> calls POST /close.
    await user.click(screen.getByRole('button', { name: '关闭并销毁终端' }));
    const dialog2 = await screen.findByRole('dialog', { name: '关闭并销毁终端' });
    await user.click(within(dialog2).getByRole('button', { name: '确认关闭并销毁' }));
    await waitFor(() => expect(closeSpy).toHaveBeenCalledWith(TERMINAL_ID));
  });

  it('sends best-effort keepalive release on pagehide only while controlling and never calls /close', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const controlled = makeSnapshot({
      control: {
        leaseId: LEASE_1,
        viewerId: 'tab-1',
        leaseVersion: 1,
        acquiredAt: '2026-12-02T10:00:01.000Z'
      }
    });

    render(<TerminalDetailPage terminalId={TERMINAL_ID} viewerId="tab-1" onBack={vi.fn()} />);
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    act(() => {
      MockEventSource.instances[0]!.emit({
        type: 'snapshot',
        sequence: 1,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:01.000Z',
        snapshot: controlled,
        screen: makeScreen()
      });
    });

    window.dispatchEvent(new Event('pagehide'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`/api/interactive-terminals/${TERMINAL_ID}/control/release`);
    expect(init.keepalive).toBe(true);
    expect(JSON.parse(String(init.body))).toEqual({
      viewerId: 'tab-1',
      leaseId: LEASE_1,
      generation: 1
    });
  });

  it('R1-01: locks new submissions on 503 and undecodable 2xx, preserves post-submit draft edits on retry, and locks CreateTerminalDialog pendingRetry', async () => {
    const user = userEvent.setup();
    const controlled = makeSnapshot({
      control: {
        leaseId: LEASE_1,
        viewerId: 'tab-1',
        leaseVersion: 1,
        acquiredAt: '2026-12-02T10:00:01.000Z'
      }
    });
    const inputSpy = vi.spyOn(chatApi, 'sendInteractiveTerminalInput');
    const keysSpy = vi.spyOn(chatApi, 'sendInteractiveTerminalKeys');

    render(<TerminalDetailPage terminalId={TERMINAL_ID} viewerId="tab-1" onBack={vi.fn()} />);
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    act(() => {
      MockEventSource.instances[0]!.emit({
        type: 'snapshot',
        sequence: 1,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:01.000Z',
        snapshot: controlled,
        screen: makeScreen()
      });
    });

    const input = screen.getByLabelText('终端输入');
    await user.type(input, 'first-line');

    // Undecodable 2xx MUST enter ambiguousOp and lock new submissions / Enter key.
    inputSpy.mockRejectedValueOnce(
      new ApiError(200, 'interactive_terminal_response_invalid', '交互终端响应字段结构无效。')
    );
    await user.click(screen.getByRole('button', { name: '发送并回车' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '按原操作重试' })).toBeInTheDocument()
    );
    expect(screen.getByRole('button', { name: '放弃未决操作' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '发送并回车' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '发送按键文本（不回车）' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '发送 Esc 键' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '重建终端（新世代）' })).toBeDisabled();

    // User edits draft while ambiguousOp is pending; pressing Enter MUST NOT allocate a new operationId.
    await user.clear(input);
    await user.type(input, 'edited-later-draft');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(inputSpy).toHaveBeenCalledTimes(1);
    const originalOpId = inputSpy.mock.calls[0]![1].operationId;

    // Explicit same-ID retry succeeds -> retries original text with original operationId,
    // AND preserves the user's post-submit edited draft!
    inputSpy.mockResolvedValueOnce({
      operationId: originalOpId,
      terminalId: TERMINAL_ID,
      generation: 1,
      kind: 'input',
      accepted: true,
      turn: 1,
      recordedAt: '2026-12-02T10:00:02.000Z'
    });
    await user.click(screen.getByRole('button', { name: '按原操作重试' }));
    await waitFor(() => expect(inputSpy).toHaveBeenCalledTimes(2));
    expect(inputSpy.mock.calls[1]![1]).toMatchObject({
      operationId: originalOpId,
      text: 'first-line'
    });
    expect(input).toHaveValue('edited-later-draft');
    expect(keysSpy).not.toHaveBeenCalled();

    // CreateTerminalDialog locks pendingRetry across 503 and requires explicit retry or abandon.
    cleanup();
    vi.spyOn(chatApi, 'listInteractiveTerminals').mockResolvedValue([]);
    const createSpy = vi
      .spyOn(chatApi, 'createInteractiveTerminal')
      .mockRejectedValueOnce(new ApiError(503, 'herdr_core_unavailable', 'Temporary unavailable'))
      .mockResolvedValueOnce(makeSnapshot());

    render(
      <TerminalsListPage
        runtimes={makeRuntimes()}
        onOpenTerminal={vi.fn()}
        onOpenRuntimes={vi.fn()}
      />
    );
    await waitFor(() => expect(chatApi.listInteractiveTerminals).toHaveBeenCalledTimes(1));
    await user.click(screen.getAllByRole('button', { name: /新建交互终端/ })[0]!);
    const dialog = await screen.findByRole('dialog', { name: '新建交互终端' });
    const dirInput = within(dialog).getByLabelText(/工作目录/);
    await user.type(dirInput, '/tmp/wb-project');
    await user.click(within(dialog).getByRole('button', { name: '创建交互终端' }));

    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: '按原操作重试创建' })).toBeInTheDocument()
    );
    expect(within(dialog).getByRole('button', { name: '放弃未决创建并修改参数' })).toBeInTheDocument();
    expect(dirInput).toBeDisabled();
    const createOpId = createSpy.mock.calls[0]![0].operationId;

    await user.click(within(dialog).getByRole('button', { name: '按原操作重试创建' }));
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(2));
    expect(createSpy.mock.calls[1]![0].operationId).toBe(createOpId);

    // Explicit abandon unlocks editing and allows a fresh operationId on next create.
    cleanup();
    const createSpy2 = vi
      .spyOn(chatApi, 'createInteractiveTerminal')
      .mockRejectedValueOnce(new ApiError(200, 'interactive_terminal_response_invalid', 'Bad 2xx'))
      .mockResolvedValueOnce(makeSnapshot());
    render(
      <TerminalsListPage
        runtimes={makeRuntimes()}
        onOpenTerminal={vi.fn()}
        onOpenRuntimes={vi.fn()}
      />
    );
    await waitFor(() => expect(chatApi.listInteractiveTerminals).toHaveBeenCalled());
    await user.click(screen.getAllByRole('button', { name: /新建交互终端/ })[0]!);
    const dialog2 = await screen.findByRole('dialog', { name: '新建交互终端' });
    const dirInput2 = within(dialog2).getByLabelText(/工作目录/);
    await user.type(dirInput2, '/tmp/wb-project-a');
    await user.click(within(dialog2).getByRole('button', { name: '创建交互终端' }));
    await waitFor(() =>
      expect(within(dialog2).getByRole('button', { name: '放弃未决创建并修改参数' })).toBeInTheDocument()
    );
    expect(dirInput2).toBeDisabled();
    await user.click(within(dialog2).getByRole('button', { name: '放弃未决创建并修改参数' }));
    expect(dirInput2).not.toBeDisabled();
    await user.clear(dirInput2);
    await user.type(dirInput2, '/tmp/wb-project-b');
    await user.click(within(dialog2).getByRole('button', { name: '创建交互终端' }));
    await waitFor(() => expect(createSpy2).toHaveBeenCalledTimes(2));
    expect(createSpy2.mock.calls[1]![0].operationId).not.toBe(
      createSpy2.mock.calls[0]![0].operationId
    );
  });

  it('R1-02: prevents delayed HTTP release null from overwriting newer SSE lease and prevents stale GET live from reverting closed', async () => {
    const user = userEvent.setup();
    const tab1Control = {
      leaseId: LEASE_1,
      viewerId: 'tab-1',
      leaseVersion: 1,
      acquiredAt: '2026-12-02T10:00:01.000Z'
    };
    const tab2Control = {
      leaseId: LEASE_2,
      viewerId: 'tab-2',
      leaseVersion: 2,
      acquiredAt: '2026-12-02T10:00:02.000Z'
    };

    let resolveRelease!: (snap: InteractiveTerminalSnapshot) => void;
    vi.spyOn(chatApi, 'releaseInteractiveTerminalControl').mockImplementation(
      () =>
        new Promise<InteractiveTerminalSnapshot>((resolve) => {
          resolveRelease = resolve;
        })
    );

    render(<TerminalDetailPage terminalId={TERMINAL_ID} viewerId="tab-1" onBack={vi.fn()} />);
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    const es = MockEventSource.instances[0]!;

    act(() => {
      es.emit({
        type: 'snapshot',
        sequence: 1,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:01.000Z',
        snapshot: makeSnapshot({ control: tab1Control }),
        screen: makeScreen()
      });
    });

    // Tab 1 clicks release -> HTTP hangs.
    await user.click(screen.getByRole('button', { name: '释放控制' }));

    // Meanwhile SSE already delivers Tab 2 taking over at leaseVersion 2.
    act(() => {
      es.emit({
        type: 'lease',
        sequence: 2,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:02.000Z',
        control: tab2Control,
        leaseVersion: 2
      });
    });
    expect(screen.getByText('只读观察（另一视图控制中）')).toBeInTheDocument();

    // Now delayed release HTTP returns control: null -> MUST keep Tab 2 controlling!
    await act(async () => {
      resolveRelease(makeSnapshot({ control: null }));
      await Promise.resolve();
    });
    expect(screen.getByText('只读观察（另一视图控制中）')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '接管控制' })).toBeDisabled();

    // Delayed same-generation GET returning live MUST NOT revert closed or restart SSE.
    cleanup();
    MockEventSource.instances = [];
    let resolveDelayedLiveGet!: (snap: InteractiveTerminalSnapshot) => void;
    vi.spyOn(chatApi, 'getInteractiveTerminal').mockImplementationOnce(
      () =>
        new Promise<InteractiveTerminalSnapshot>((resolve) => {
          resolveDelayedLiveGet = resolve;
        })
    );
    vi.spyOn(chatApi, 'sendInteractiveTerminalKeys').mockRejectedValueOnce(
      new ApiError(409, 'terminal_lease_expired', 'Lease expired')
    );

    render(<TerminalDetailPage terminalId={TERMINAL_ID} viewerId="tab-1" onBack={vi.fn()} />);
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    const es2 = MockEventSource.instances[0]!;
    act(() => {
      es2.emit({
        type: 'snapshot',
        sequence: 1,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:01.000Z',
        snapshot: makeSnapshot({ control: tab1Control }),
        screen: makeScreen({ text: 'FINAL LIVE FRAME' })
      });
    });

    // Trigger 409 conflict which starts refreshSnapshot() (GET hangs).
    await user.click(screen.getByRole('button', { name: '发送 Esc 键' }));
    await waitFor(() => expect(resolveDelayedLiveGet).toBeTypeOf('function'));

    // Before GET resolves, SSE delivers closed state and stops stream.
    act(() => {
      es2.emit({
        type: 'state',
        sequence: 2,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:03.000Z',
        snapshot: makeSnapshot({
          state: 'closed',
          control: null,
          exitReason: 'closed_by_user',
          closedAt: '2026-12-02T10:00:03.000Z'
        })
      });
    });
    expect(screen.getByText('已关闭')).toBeInTheDocument();
    expect(es2.readyState).toBe(MockEventSource.CLOSED);

    // Delayed same-generation live GET resolves -> MUST remain closed and NOT restart SSE!
    await act(async () => {
      resolveDelayedLiveGet(makeSnapshot({ state: 'live', control: null }));
      await Promise.resolve();
    });
    expect(screen.getByText('已关闭')).toBeInTheDocument();
    expect(screen.getByText('FINAL LIVE FRAME')).toBeInTheDocument();
    expect(MockEventSource.instances).toHaveLength(1);
    expect(es2.readyState).toBe(MockEventSource.CLOSED);
  });

  it('R1-03: re-verifies write fence on queue dequeue and retry so read-only views emit zero POSTs', async () => {
    const user = userEvent.setup();
    const controlled = makeSnapshot({
      control: {
        leaseId: LEASE_1,
        viewerId: 'tab-1',
        leaseVersion: 1,
        acquiredAt: '2026-12-02T10:00:01.000Z'
      }
    });

    let resolveFirstWrite!: () => void;
    const keysSpy = vi
      .spyOn(chatApi, 'sendInteractiveTerminalKeys')
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstWrite = () =>
              resolve({
                operationId: 'op-1',
                terminalId: TERMINAL_ID,
                generation: 1,
                kind: 'keys',
                accepted: true,
                turn: 0,
                recordedAt: '2026-12-02T10:00:02.000Z'
              });
          })
      );
    const resizeSpy = vi.spyOn(chatApi, 'resizeInteractiveTerminal');

    render(<TerminalDetailPage terminalId={TERMINAL_ID} viewerId="tab-1" onBack={vi.fn()} />);
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    const es = MockEventSource.instances[0]!;
    act(() => {
      es.emit({
        type: 'snapshot',
        sequence: 1,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:01.000Z',
        snapshot: controlled,
        screen: makeScreen()
      });
    });

    // 1) Start write #1 (Esc) which hangs in flight.
    await user.click(screen.getByRole('button', { name: '发送 Esc 键' }));
    await waitFor(() => expect(keysSpy).toHaveBeenCalledTimes(1));

    // 2) While write #1 is pending, queue write #2 (Tab) AND trigger coalesced resize (wait 170ms so it enqueues into writeQueue).
    await user.click(screen.getByRole('button', { name: '发送 Tab 键' }));
    const colsInput = screen.getByLabelText('终端列数');
    await user.clear(colsInput);
    await user.type(colsInput, '118');
    await user.click(screen.getByRole('button', { name: '应用尺寸' }));
    await new Promise((resolve) => setTimeout(resolve, 180));

    // Still only 1 POST issued because writeQueue is serialized behind write #1.
    expect(keysSpy).toHaveBeenCalledTimes(1);
    expect(resizeSpy).toHaveBeenCalledTimes(0);

    // 3) Lose control via SSE BEFORE write #1 finishes.
    act(() => {
      es.emit({
        type: 'lease',
        sequence: 2,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:02.000Z',
        control: null,
        leaseVersion: 2
      });
    });

    // 4) Finish write #1 -> queued Tab and queued resize MUST be blocked at dequeue (0 extra POSTs!).
    await act(async () => {
      resolveFirstWrite();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(keysSpy).toHaveBeenCalledTimes(1);
    expect(resizeSpy).toHaveBeenCalledTimes(0);

    // 5) Ambiguous write retry button MUST be disabled with 0 POSTs after losing control.
    cleanup();
    MockEventSource.instances = [];
    const keysSpy2 = vi
      .spyOn(chatApi, 'sendInteractiveTerminalKeys')
      .mockRejectedValueOnce(new ApiError(503, 'herdr_core_unavailable', 'Unavailable'));
    render(<TerminalDetailPage terminalId={TERMINAL_ID} viewerId="tab-1" onBack={vi.fn()} />);
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    const es2 = MockEventSource.instances[0]!;
    act(() => {
      es2.emit({
        type: 'snapshot',
        sequence: 1,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:01.000Z',
        snapshot: controlled,
        screen: makeScreen()
      });
    });

    const input2 = screen.getByLabelText('终端输入');
    await user.type(input2, 'ambig-draft');
    await user.click(screen.getByRole('button', { name: '发送按键文本（不回车）' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '按原操作重试' })).toBeInTheDocument()
    );
    expect(keysSpy2).toHaveBeenCalledTimes(1);

    // Lose control via SSE -> retry button MUST be disabled and emit 0 POSTs.
    act(() => {
      es2.emit({
        type: 'lease',
        sequence: 2,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:02.000Z',
        control: null,
        leaseVersion: 2
      });
    });

    const retryBtn = screen.getByRole('button', { name: '按原操作重试' });
    expect(retryBtn).toBeDisabled();
    expect(screen.getByText(/只读态不重发写请求/)).toBeInTheDocument();
    expect(input2).toHaveValue('ambig-draft');
    await user.click(retryBtn);
    expect(keysSpy2).toHaveBeenCalledTimes(1);
  });

  it('R1-05: shows terminal invalid-link error immediately for non-UUID terminalId with zero EventSource reconnects', async () => {
    vi.useFakeTimers();
    const getSpy = vi.spyOn(chatApi, 'getInteractiveTerminal');
    const onBack = vi.fn();

    render(<TerminalDetailPage terminalId="not-a-uuid" viewerId="tab-1" onBack={onBack} />);

    expect(screen.getByRole('alert')).toHaveTextContent(/无效的交互终端链接/);
    expect(screen.getByRole('button', { name: '返回列表' })).toBeInTheDocument();
    expect(MockEventSource.instances).toHaveLength(0);
    expect(getSpy).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(MockEventSource.instances).toHaveLength(0);
    expect(getSpy).not.toHaveBeenCalled();

    // Server-returned 400 on a syntactically valid UUID also stops reconnecting immediately.
    cleanup();
    vi.useRealTimers();
    MockEventSource.instances = [];
    const getSpy2 = vi
      .spyOn(chatApi, 'getInteractiveTerminal')
      .mockRejectedValueOnce(new ApiError(400, 'invalid_request', 'Invalid terminal id'));
    render(<TerminalDetailPage terminalId={TERMINAL_ID} viewerId="tab-1" onBack={onBack} />);
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    act(() => {
      MockEventSource.instances[0]!.emitError(MockEventSource.CLOSED);
    });
    await waitFor(() => expect(getSpy2).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('alert')).toHaveTextContent(/无效的交互终端链接/);
    expect(screen.getByRole('button', { name: '返回列表' })).toBeInTheDocument();
    expect(MockEventSource.instances).toHaveLength(1);
  });

  it('rejects stale screen responses from an older generation and preserves last screen on finished/closed', async () => {
    let resolveStaleScreen!: (screen: InteractiveTerminalScreenSnapshot) => void;
    vi.spyOn(chatApi, 'readInteractiveTerminalScreen').mockImplementation(
      () =>
        new Promise<InteractiveTerminalScreenSnapshot>((resolve) => {
          resolveStaleScreen = resolve;
        })
    );

    render(<TerminalDetailPage terminalId={TERMINAL_ID} viewerId="tab-1" onBack={vi.fn()} />);
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    const es = MockEventSource.instances[0]!;

    act(() => {
      es.emit({
        type: 'snapshot',
        sequence: 1,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:00.000Z',
        snapshot: makeSnapshot({ generation: 1 }),
        screen: makeScreen({ generation: 1, text: 'GEN-1 SCREEN' })
      });
    });
    expect(screen.getByText('GEN-1 SCREEN')).toBeInTheDocument();

    // Trigger an output event on gen 1 -> schedules GET /screen (50ms micro-batch).
    act(() => {
      es.emit({
        type: 'output',
        sequence: 2,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:01.000Z',
        data: 'delta',
        encoding: 'utf8'
      });
    });

    await waitFor(() => expect(chatApi.readInteractiveTerminalScreen).toHaveBeenCalledTimes(1));

    // Generation advances to 2 before the gen-1 GET /screen resolves.
    act(() => {
      es.emit({
        type: 'snapshot',
        sequence: 3,
        terminalId: TERMINAL_ID,
        generation: 2,
        occurredAt: '2026-12-02T10:00:02.000Z',
        snapshot: makeSnapshot({
          generation: 2,
          identity: { coreId: 'core-1', address: 't2', pid: 41002, createdMs: 1700000002000 }
        }),
        screen: makeScreen({ generation: 2, text: 'GEN-2 FRESH SCREEN' })
      });
    });
    expect(screen.getByText('GEN-2 FRESH SCREEN')).toBeInTheDocument();

    // Late gen-1 screen resolves -> MUST NOT overwrite gen-2 screen.
    await act(async () => {
      resolveStaleScreen(makeScreen({ generation: 1, text: 'STALE GEN-1 OVERWRITE' }));
      await Promise.resolve();
    });
    expect(screen.getByText('GEN-2 FRESH SCREEN')).toBeInTheDocument();
    expect(screen.queryByText('STALE GEN-1 OVERWRITE')).not.toBeInTheDocument();

    // Terminal transitions to closed -> keeps last same-generation screen readable and stops SSE.
    act(() => {
      es.emit({
        type: 'state',
        sequence: 4,
        terminalId: TERMINAL_ID,
        generation: 2,
        occurredAt: '2026-12-02T10:00:05.000Z',
        snapshot: makeSnapshot({
          generation: 2,
          state: 'closed',
          exitCode: 0,
          exitReason: 'closed_by_user',
          closedAt: '2026-12-02T10:00:05.000Z',
          identity: { coreId: 'core-1', address: 't2', pid: 41002, createdMs: 1700000002000 }
        })
      });
    });
    expect(screen.getByText('GEN-2 FRESH SCREEN')).toBeInTheDocument();
    expect(es.readyState).toBe(MockEventSource.CLOSED);
  });

  it('R2-01 (R1-01): blocks Escape, backdrop click, and implicit cancel while CreateTerminalDialog has pendingRetry', async () => {
    const user = userEvent.setup();
    vi.spyOn(chatApi, 'listInteractiveTerminals').mockResolvedValue([]);
    vi.spyOn(chatApi, 'createInteractiveTerminal').mockRejectedValueOnce(
      new ApiError(503, 'herdr_core_unavailable', 'Temporary unavailable')
    );

    render(
      <TerminalsListPage
        runtimes={makeRuntimes()}
        onOpenTerminal={vi.fn()}
        onOpenRuntimes={vi.fn()}
      />
    );
    await waitFor(() => expect(chatApi.listInteractiveTerminals).toHaveBeenCalledTimes(1));

    await user.click(screen.getAllByRole('button', { name: /新建交互终端/ })[0]!);
    const dialog = await screen.findByRole('dialog', { name: '新建交互终端' });
    await user.type(within(dialog).getByLabelText(/工作目录/), '/tmp/wb-pending-close');
    await user.click(within(dialog).getByRole('button', { name: '创建交互终端' }));

    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: '按原操作重试创建' })).toBeInTheDocument()
    );
    expect(within(dialog).queryByRole('button', { name: '取消' })).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '放弃未决创建并修改参数' })).toBeInTheDocument();
    const abandonCloseBtn = within(dialog).getByRole('button', { name: '放弃未决创建并关闭' });

    // Escape MUST NOT close the dialog while pendingRetry is active.
    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog', { name: '新建交互终端' })).toBeInTheDocument();

    // Clicking the dialog backdrop MUST NOT close the dialog while pendingRetry is active.
    const backdrop = document.querySelector('.dialog-backdrop');
    expect(backdrop).not.toBeNull();
    fireEvent.mouseDown(backdrop!);
    expect(screen.getByRole('dialog', { name: '新建交互终端' })).toBeInTheDocument();

    // Only clicking the explicit abandon-and-close button closes the dialog.
    await user.click(abandonCloseBtn);
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '新建交互终端' })).not.toBeInTheDocument()
    );
  });

  it('R2-02 (R1-03a): blocks queued write and resize with zero POSTs when SSE lease loss and prior write settlement happen in the same microtask before re-render', async () => {
    const user = userEvent.setup();
    const controlled = makeSnapshot({
      control: {
        leaseId: LEASE_1,
        viewerId: 'tab-1',
        leaseVersion: 1,
        acquiredAt: '2026-12-02T10:00:01.000Z'
      }
    });

    let resolveFirstWrite!: () => void;
    const keysSpy = vi
      .spyOn(chatApi, 'sendInteractiveTerminalKeys')
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstWrite = () =>
              resolve({
                operationId: 'op-same-tick-1',
                terminalId: TERMINAL_ID,
                generation: 1,
                kind: 'keys',
                accepted: true,
                turn: 0,
                recordedAt: '2026-12-02T10:00:02.000Z'
              });
          })
      );
    const resizeSpy = vi.spyOn(chatApi, 'resizeInteractiveTerminal');

    render(<TerminalDetailPage terminalId={TERMINAL_ID} viewerId="tab-1" onBack={vi.fn()} />);
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    const es = MockEventSource.instances[0]!;
    act(() => {
      es.emit({
        type: 'snapshot',
        sequence: 1,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:01.000Z',
        snapshot: controlled,
        screen: makeScreen()
      });
    });

    // 1) Start write #1 (Esc) hanging in flight.
    await user.click(screen.getByRole('button', { name: '发送 Esc 键' }));
    await waitFor(() => expect(keysSpy).toHaveBeenCalledTimes(1));

    // 2) Queue write #2 (Tab) and coalesced resize behind write #1.
    await user.click(screen.getByRole('button', { name: '发送 Tab 键' }));
    const colsInput = screen.getByLabelText('终端列数');
    await user.clear(colsInput);
    await user.type(colsInput, '124');
    await user.click(screen.getByRole('button', { name: '应用尺寸' }));
    await new Promise((resolve) => setTimeout(resolve, 180));

    expect(keysSpy).toHaveBeenCalledTimes(1);
    expect(resizeSpy).toHaveBeenCalledTimes(0);

    // 3) CRITICAL: Emit SSE lease loss AND settle write #1 in the SAME turn with NO
    // intermediate React render boundary! Dequeue MUST read the synchronous hook snapshot
    // and issue ZERO additional POSTs.
    await act(async () => {
      es.emit({
        type: 'lease',
        sequence: 2,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:02.000Z',
        control: null,
        leaseVersion: 2
      });
      resolveFirstWrite();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    expect(keysSpy).toHaveBeenCalledTimes(1);
    expect(resizeSpy).toHaveBeenCalledTimes(0);
  });

  it('R2-03 (R1-03b): does not re-lock ambiguousOp when recreate HTTP fails after SSE already advanced generation or closed terminal', async () => {
    const user = userEvent.setup();
    let rejectRecreate!: (err: Error) => void;
    const recreateSpy = vi.spyOn(chatApi, 'recreateInteractiveTerminal').mockImplementationOnce(
      () =>
        new Promise<InteractiveTerminalSnapshot>((_resolve, reject) => {
          rejectRecreate = reject;
        })
    );

    render(<TerminalDetailPage terminalId={TERMINAL_ID} viewerId="tab-1" onBack={vi.fn()} />);
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    const es = MockEventSource.instances[0]!;
    act(() => {
      es.emit({
        type: 'snapshot',
        sequence: 1,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:01.000Z',
        snapshot: makeSnapshot({ generation: 1 }),
        screen: makeScreen({ generation: 1, text: 'GEN-1' })
      });
    });

    // Click recreate -> HTTP hangs while backend emits generation 2 via SSE first.
    await user.click(screen.getByRole('button', { name: '重建终端（新世代）' }));
    await waitFor(() => expect(recreateSpy).toHaveBeenCalledTimes(1));

    act(() => {
      es.emit({
        type: 'snapshot',
        sequence: 2,
        terminalId: TERMINAL_ID,
        generation: 2,
        occurredAt: '2026-12-02T10:00:02.000Z',
        snapshot: makeSnapshot({
          generation: 2,
          identity: { coreId: 'core-1', address: 't2', pid: 41002, createdMs: 1700000002000 }
        }),
        screen: makeScreen({ generation: 2, text: 'GEN-2 READY' })
      });
    });
    expect(screen.getByText('GEN-2 READY')).toBeInTheDocument();

    // Now the HTTP response fails with undecodable 200 -> MUST NOT hang stale ambiguous lock!
    await act(async () => {
      rejectRecreate(new ApiError(200, 'interactive_terminal_response_invalid', 'Truncated 200'));
      await Promise.resolve();
    });

    expect(screen.queryByRole('button', { name: '按原操作重试' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '放弃未决操作' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重建终端（新世代）' })).not.toBeDisabled();

    // Case B: terminal transitions to closed via SSE before recreate HTTP rejects with 503.
    cleanup();
    MockEventSource.instances = [];
    let rejectRecreateClosed!: (err: Error) => void;
    vi.spyOn(chatApi, 'recreateInteractiveTerminal').mockImplementationOnce(
      () =>
        new Promise<InteractiveTerminalSnapshot>((_resolve, reject) => {
          rejectRecreateClosed = reject;
        })
    );
    render(<TerminalDetailPage terminalId={TERMINAL_ID} viewerId="tab-1" onBack={vi.fn()} />);
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    const es2 = MockEventSource.instances[0]!;
    act(() => {
      es2.emit({
        type: 'snapshot',
        sequence: 1,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:01.000Z',
        snapshot: makeSnapshot({ generation: 1 }),
        screen: makeScreen()
      });
    });
    await user.click(screen.getByRole('button', { name: '重建终端（新世代）' }));
    act(() => {
      es2.emit({
        type: 'state',
        sequence: 2,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:02.000Z',
        snapshot: makeSnapshot({
          generation: 1,
          state: 'closed',
          control: null,
          exitReason: 'closed_by_user',
          closedAt: '2026-12-02T10:00:02.000Z'
        })
      });
    });
    await act(async () => {
      rejectRecreateClosed(new ApiError(503, 'herdr_core_unavailable', 'Unavailable'));
      await Promise.resolve();
    });
    expect(screen.queryByRole('button', { name: '按原操作重试' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '放弃未决操作' })).not.toBeInTheDocument();
  });

  it('R2-D1 (R1-02): preserves new-generation SSE lease when an in-flight cross-generation GET resolves with control: null', async () => {
    const user = userEvent.setup();
    let resolveCrossGenGet!: (snap: InteractiveTerminalSnapshot) => void;
    vi.spyOn(chatApi, 'getInteractiveTerminal').mockImplementationOnce(
      () =>
        new Promise<InteractiveTerminalSnapshot>((resolve) => {
          resolveCrossGenGet = resolve;
        })
    );
    vi.spyOn(chatApi, 'sendInteractiveTerminalKeys').mockRejectedValueOnce(
      new ApiError(409, 'terminal_lease_expired', 'Lease expired')
    );

    render(<TerminalDetailPage terminalId={TERMINAL_ID} viewerId="tab-1" onBack={vi.fn()} />);
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    const es = MockEventSource.instances[0]!;
    act(() => {
      es.emit({
        type: 'snapshot',
        sequence: 1,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:01.000Z',
        snapshot: makeSnapshot({
          generation: 1,
          control: {
            leaseId: LEASE_1,
            viewerId: 'tab-1',
            leaseVersion: 3,
            acquiredAt: '2026-12-02T10:00:01.000Z'
          }
        }),
        screen: makeScreen()
      });
    });

    // Trigger 409 conflict refresh -> slow GET starts at (generation=1, leaseVersion=3).
    await user.click(screen.getByRole('button', { name: '发送 Esc 键' }));
    await waitFor(() => expect(resolveCrossGenGet).toBeTypeOf('function'));

    // While GET is still in flight, SSE advances to generation 2 AND tab-2 acquires leaseVersion 1!
    act(() => {
      es.emit({
        type: 'snapshot',
        sequence: 2,
        terminalId: TERMINAL_ID,
        generation: 2,
        occurredAt: '2026-12-02T10:00:02.000Z',
        snapshot: makeSnapshot({
          generation: 2,
          control: null,
          identity: { coreId: 'core-1', address: 't2', pid: 41002, createdMs: 1700000002000 }
        }),
        screen: makeScreen({ generation: 2, text: 'GEN-2' })
      });
      es.emit({
        type: 'lease',
        sequence: 3,
        terminalId: TERMINAL_ID,
        generation: 2,
        occurredAt: '2026-12-02T10:00:03.000Z',
        control: {
          leaseId: LEASE_2,
          viewerId: 'tab-2',
          leaseVersion: 1,
          acquiredAt: '2026-12-02T10:00:03.000Z'
        },
        leaseVersion: 1
      });
    });
    expect(screen.getByText('只读观察（另一视图控制中）')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '接管控制' })).toBeDisabled();

    // Now the cross-generation GET resolves with generation 2 control: null -> MUST keep tab-2 lease!
    await act(async () => {
      resolveCrossGenGet(
        makeSnapshot({
          generation: 2,
          state: 'live',
          control: null,
          identity: { coreId: 'core-1', address: 't2', pid: 41002, createdMs: 1700000002000 }
        })
      );
      await Promise.resolve();
    });
    expect(screen.getByText('只读观察（另一视图控制中）')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '接管控制' })).toBeDisabled();
  });

  it('R2-D2 (R1-05): stops stream permanently on 403 probeAfterClosedStream error with zero reconnects', async () => {
    vi.useFakeTimers();
    const getSpy = vi
      .spyOn(chatApi, 'getInteractiveTerminal')
      .mockRejectedValueOnce(new ApiError(403, 'local_boundary_forbidden', 'Forbidden'));

    render(<TerminalDetailPage terminalId={TERMINAL_ID} viewerId="tab-1" onBack={vi.fn()} />);
    expect(MockEventSource.instances).toHaveLength(1);
    const es = MockEventSource.instances[0]!;

    act(() => {
      es.emit({
        type: 'snapshot',
        sequence: 1,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:01.000Z',
        snapshot: makeSnapshot(),
        screen: makeScreen()
      });
    });

    // SSE closes -> probeAfterClosedStream gets 403 -> MUST stop permanently with 0 reconnects.
    await act(async () => {
      es.emitError(MockEventSource.CLOSED);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert')).toHaveTextContent(/本机安全边界/);
    expect(screen.getByRole('button', { name: '返回列表' })).toBeInTheDocument();
    expect(MockEventSource.instances).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(MockEventSource.instances).toHaveLength(1);
    expect(getSpy).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('Post-R3 R3-01: refuses to re-bind stale rendered generation-1 recreate or write clicks to unrendered generation-2 authoritative state', async () => {
    const user = userEvent.setup();
    const recreateSpy = vi.spyOn(chatApi, 'recreateInteractiveTerminal').mockResolvedValue(
      makeSnapshot({
        generation: 3,
        identity: { coreId: 'core-1', address: 't3', pid: 41003, createdMs: 1700000003000 }
      })
    );
    const keysSpy = vi.spyOn(chatApi, 'sendInteractiveTerminalKeys').mockResolvedValue({
      operationId: 'op-gen2-key',
      terminalId: TERMINAL_ID,
      generation: 2,
      kind: 'keys',
      accepted: true,
      turn: 0,
      recordedAt: '2026-12-02T10:00:05.000Z'
    });

    render(<TerminalDetailPage terminalId={TERMINAL_ID} viewerId="tab-1" onBack={vi.fn()} />);
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    const es = MockEventSource.instances[0]!;

    // Render generation 1 with tab-1 holding LEASE_1.
    act(() => {
      es.emit({
        type: 'snapshot',
        sequence: 1,
        terminalId: TERMINAL_ID,
        generation: 1,
        occurredAt: '2026-12-02T10:00:01.000Z',
        snapshot: makeSnapshot({
          generation: 1,
          control: {
            leaseId: LEASE_1,
            viewerId: 'tab-1',
            leaseVersion: 1,
            acquiredAt: '2026-12-02T10:00:01.000Z'
          }
        }),
        screen: makeScreen({ generation: 1, text: 'GEN-1 VIEW' })
      });
    });
    expect(screen.getByText('GEN-1 VIEW')).toBeInTheDocument();

    const recreateBtn = screen.getByRole('button', { name: '重建终端（新世代）' });
    const escBtn = screen.getByRole('button', { name: '发送 Esc 键' });

    // Interleaved window: SSE advances authoritative snapshot to generation 2 (even with tab-1
    // holding a brand-new LEASE_2), and BEFORE React commits the generation-2 re-render, the
    // user clicks the still-rendered generation-1 Recreate and Esc buttons.
    act(() => {
      es.emit({
        type: 'snapshot',
        sequence: 2,
        terminalId: TERMINAL_ID,
        generation: 2,
        occurredAt: '2026-12-02T10:00:02.000Z',
        snapshot: makeSnapshot({
          generation: 2,
          control: {
            leaseId: LEASE_2,
            viewerId: 'tab-1',
            leaseVersion: 1,
            acquiredAt: '2026-12-02T10:00:02.000Z'
          },
          identity: { coreId: 'core-1', address: 't2', pid: 41002, createdMs: 1700000002000 }
        }),
        screen: makeScreen({ generation: 2, text: 'GEN-2 LIVE' })
      });
      // Synchronously fire clicks against the un-rerendered generation-1 DOM handlers:
      fireEvent.click(recreateBtn);
      fireEvent.click(escBtn);
    });

    // Neither handler may silently re-bind a gen-1 click onto gen-2!
    expect(recreateSpy).toHaveBeenCalledTimes(0);
    expect(keysSpy).toHaveBeenCalledTimes(0);

    // Once React has committed the generation-2 UI, explicit clicks cleanly target generation 2.
    expect(screen.getByText('GEN-2 LIVE')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '发送 Esc 键' }));
    await waitFor(() => expect(keysSpy).toHaveBeenCalledTimes(1));
    expect(keysSpy.mock.calls[0]![1]).toMatchObject({
      generation: 2,
      leaseId: LEASE_2,
      viewerId: 'tab-1'
    });

    await user.click(screen.getByRole('button', { name: '重建终端（新世代）' }));
    await waitFor(() => expect(recreateSpy).toHaveBeenCalledTimes(1));
    expect(recreateSpy.mock.calls[0]![1]).toMatchObject({
      expectedGeneration: 2
    });
  });
});

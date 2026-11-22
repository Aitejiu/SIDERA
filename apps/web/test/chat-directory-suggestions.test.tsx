// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLayoutEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ChatComposer } from '../src/features/chat/ChatComposer.js';
import {
  directorySuggestionPrefix,
  filterDirectorySuggestions,
  formatDirectoryCommand
} from '../src/features/chat/directorySuggestions.js';
import type {
  ChatDirectorySuggestion,
  ChatProjectRef
} from '../src/features/chat/types.js';

const suggestions: readonly ChatDirectorySuggestion[] = [
  { path: '/synthetic/team-root', label: 'team-root' },
  { path: '/synthetic/team root with space', label: 'team root with space' }
];

interface HarnessProps {
  readonly initialValue?: string;
  readonly directorySuggestions?: readonly ChatDirectorySuggestion[];
  readonly suggestionsState?: 'idle' | 'loading' | 'ready' | 'error';
  readonly onRequest?: () => void;
  readonly onClose?: () => void;
  readonly onSend?: (text: string, refs: readonly ChatProjectRef[]) => Promise<void>;
  readonly context?: string;
}

function Harness({
  initialValue = '',
  directorySuggestions = suggestions,
  suggestionsState = 'ready',
  onRequest = () => undefined,
  onClose = () => undefined,
  onSend = async () => undefined,
  context = 'chat-1\0/synthetic/team-root'
}: HarnessProps) {
  const [value, setValue] = useState(initialValue);
  const [refs, setRefs] = useState<readonly ChatProjectRef[]>([]);
  return (
    <ChatComposer
      value={value}
      onChange={setValue}
      projectRefs={refs}
      onProjectRefsChange={setRefs}
      projectContext={{ authorized: true }}
      directorySuggestions={directorySuggestions}
      directorySuggestionsState={suggestionsState}
      directorySuggestionContext={context}
      onRequestDirectorySuggestions={onRequest}
      onCloseDirectorySuggestions={onClose}
      draftUnsaved={false}
      attachments={[]}
      onFiles={() => undefined}
      onRemoveAttachment={() => undefined}
      onCheckAttachment={() => undefined}
      onRetryAttachment={() => undefined}
      onSend={onSend}
      onStop={async () => undefined}
      sending={false}
      stopping={false}
      running={false}
      disabled={false}
      error={null}
      blockedReason={null}
      roleName="测试角色"
    />
  );
}

interface ContextObservation {
  readonly context: string;
  readonly listbox: boolean;
  readonly activeDescendant: string | null;
  readonly value: string | null;
  readonly sends: number;
}

function ContextShiftHarness({ onSend }: { onSend: () => void }) {
  const [context, setContext] = useState('chat-1\0/old');
  const [before, setBefore] = useState<ContextObservation | null>(null);
  const [after, setAfter] = useState<ContextObservation | null>(null);
  const observe = (): ContextObservation => {
    const textarea = document.querySelector('textarea');
    return {
      context,
      listbox: document.querySelector('[role="listbox"]') !== null,
      activeDescendant: textarea?.getAttribute('aria-activedescendant') ?? null,
      value: textarea?.value ?? null,
      sends: 0
    };
  };
  useLayoutEffect(() => {
    if (context !== 'chat-1\0/new') return;
    const observation = observe();
    const textarea = document.querySelector('textarea');
    textarea?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    );
    setAfter({ ...observation, sends: onSend.mock.calls.length });
  }, [context, onSend]);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          const snapshot = observe();
          setBefore(snapshot);
          flushSync(() => setContext('chat-1\0/new'));
        }}
      >
        shift context
      </button>
      <ChatComposer
        value="/cd"
        onChange={() => undefined}
        projectRefs={[]}
        onProjectRefsChange={() => undefined}
        projectContext={{ authorized: true }}
        directorySuggestions={suggestions}
        directorySuggestionsState="ready"
        directorySuggestionContext={context}
        onRequestDirectorySuggestions={() => undefined}
        onCloseDirectorySuggestions={() => undefined}
        draftUnsaved={false}
        attachments={[]}
        onFiles={() => undefined}
        onRemoveAttachment={() => undefined}
        onCheckAttachment={() => undefined}
        onRetryAttachment={() => undefined}
        onSend={async () => onSend()}
        onStop={async () => undefined}
        sending={false}
        stopping={false}
        running={false}
        disabled={false}
        error={null}
        blockedReason={null}
        roleName="测试角色"
      />
      <output data-testid="before">{JSON.stringify(before)}</output>
      <output data-testid="after">{JSON.stringify(after)}</output>
    </>
  );
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('directory suggestion literals', () => {
  it('recognizes bare/absolute command intent and rejects prose or relative guesses', () => {
    expect(directorySuggestionPrefix('/cd')).toBe('');
    expect(directorySuggestionPrefix('/cd /syn')).toBe('/syn');
    expect(directorySuggestionPrefix('/cd\t/syn')).toBe('/syn');
    expect(directorySuggestionPrefix('  /cd /syn')).toBe('/syn');
    expect(directorySuggestionPrefix('/cd ../next')).toBeNull();
    expect(directorySuggestionPrefix('/cdx')).toBeNull();
    expect(directorySuggestionPrefix('please /cd /syn')).toBeNull();
    expect(directorySuggestionPrefix('/cd\n/syn')).toBeNull();
    expect(directorySuggestionPrefix('/cd "/syn')).toBe('/syn');
    expect(directorySuggestionPrefix("/cd '/syn")).toBe('/syn');
    expect(directorySuggestionPrefix('/cd "/synthetic/team r')).toBe(
      '/synthetic/team r'
    );
    expect(directorySuggestionPrefix('/cd "/synthetic/team root"')).toBe(
      '/synthetic/team root'
    );
    expect(directorySuggestionPrefix('/cd /synthetic/team ')).toBe('/synthetic/team');
    expect(directorySuggestionPrefix('/cd "/synthetic/team root" ')).toBe(
      '/synthetic/team root'
    );
    expect(directorySuggestionPrefix('/cd "/synthetic/team r')).toBe(
      '/synthetic/team r'
    );
    expect(directorySuggestionPrefix('/cd "/synthetic/team root" extra')).toBeNull();
    expect(directorySuggestionPrefix('/cd /synthetic/team\u00A0')).toBe(
      '/synthetic/team'
    );
    expect(directorySuggestionPrefix('/cd "/synthetic/team"\u00A0')).toBe(
      '/synthetic/team'
    );
    expect(directorySuggestionPrefix('/cd \u00A0/synthetic/team')).toBe(
      '/synthetic/team'
    );
    expect(directorySuggestionPrefix('/cd "/synthetic/team\u00A0r')).toBe(
      '/synthetic/team\u00A0r'
    );
    expect(directorySuggestionPrefix('/cd /synthetic/team\u00A0extra')).toBeNull();
  });

  it('filters roots locally and quotes only when the grammar needs it', () => {
    expect(filterDirectorySuggestions(suggestions, '')).toEqual(suggestions);
    expect(filterDirectorySuggestions(suggestions, '/synthetic/team-r')).toEqual([
      suggestions[0]
    ]);
    expect(filterDirectorySuggestions(suggestions, null)).toEqual([]);
    expect(formatDirectoryCommand('/synthetic/team-root')).toBe(
      '/cd /synthetic/team-root'
    );
    expect(formatDirectoryCommand('/synthetic/team root with space')).toBe(
      '/cd "/synthetic/team root with space"'
    );
    expect(formatDirectoryCommand('/synthetic/a"b')).toBe('/cd \'/synthetic/a"b\'');
    expect(formatDirectoryCommand('/synthetic/a\'b"c')).toBeNull();
    expect(formatDirectoryCommand('/synthetic/a\nb')).toBeNull();
  });
});

describe('directory root menu', () => {
  it('opens on standalone /cd, filters without another request, and selects by pointer without sending', async () => {
    const onRequest = vi.fn();
    const onClose = vi.fn();
    const onSend = vi.fn(async () => undefined);
    render(
      <Harness
        onRequest={onRequest}
        onClose={onClose}
        onSend={onSend}
        directorySuggestions={suggestions}
      />
    );
    const box = screen.getByRole('textbox', { name: '给 测试角色 发消息' });
    await userEvent.type(box, '/cd');
    expect(onRequest).not.toHaveBeenCalled();
    expect(screen.getByRole('listbox', { name: '授权目录根' })).toBeVisible();
    await userEvent.type(box, ' /synthetic/team');
    expect(onRequest).not.toHaveBeenCalled();
    expect(screen.getAllByRole('option')).toHaveLength(2);
    const option = screen.getByRole('option', { name: /team root with space/ });
    await userEvent.click(option);
    expect(box).toHaveValue('/cd "/synthetic/team root with space"');
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox', { name: '授权目录根' })).toBeNull();
    expect(box).toHaveFocus();
  });

  it('requests once on opening /cd and filters subsequent typing without another request', async () => {
    const onRequest = vi.fn();
    render(
      <Harness
        suggestionsState="idle"
        onRequest={onRequest}
        directorySuggestions={suggestions}
      />
    );
    const box = screen.getByRole('textbox');
    await userEvent.type(box, '/cd');
    expect(onRequest).toHaveBeenCalledTimes(1);
    await userEvent.type(box, ' /synthetic/team');
    expect(onRequest).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/正在读取授权目录根/)).toBeVisible();
  });

  it('keeps loading/empty/error states non-selectable and leaves manual B1 usable', async () => {
    const onSend = vi.fn(async () => undefined);
    const first = render(
      <Harness initialValue="/cd" suggestionsState="loading" onSend={onSend} />
    );
    await userEvent.click(screen.getByRole('textbox'));
    expect(screen.getByText(/正在读取授权目录根/)).toBeVisible();
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    first.unmount();

    const second = render(
      <Harness initialValue="/cd" suggestionsState="error" onSend={onSend} />
    );
    await userEvent.click(screen.getByRole('textbox'));
    expect(screen.getByText(/目录根建议暂不可用/)).toBeVisible();
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    second.unmount();

    render(<Harness initialValue="/cd" directorySuggestions={[]} onSend={onSend} />);
    const box = screen.getByRole('textbox');
    await userEvent.click(box);
    expect(screen.getByText(/没有可显示的授权目录根/)).toBeVisible();
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    await userEvent.clear(box);
    await userEvent.type(box, '/cd /synthetic/manual');
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('/cd /synthetic/manual', []));
  });

  it('selects by keyboard only after explicit navigation and sends only on a later Enter', async () => {
    const onSend = vi.fn(async () => undefined);
    render(<Harness initialValue="/cd" onSend={onSend} />);
    const box = screen.getByRole('textbox');
    await userEvent.click(box);
    await waitFor(() => expect(screen.getAllByRole('option').length).toBe(2));
    fireEvent.keyDown(box, { key: 'ArrowDown', code: 'ArrowDown' });
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter' });
    expect(box).toHaveValue('/cd /synthetic/team-root');
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyUp(box, { key: 'Enter', code: 'Enter' });
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('/cd /synthetic/team-root', []));
  });

  it('keeps Shift+Enter as a newline while a suggestion is highlighted', async () => {
    const onSend = vi.fn(async () => undefined);
    render(<Harness initialValue="/cd" onSend={onSend} />);
    const box = screen.getByRole('textbox');
    await userEvent.click(box);
    await waitFor(() => expect(screen.getAllByRole('option').length).toBe(2));
    fireEvent.keyDown(box, { key: 'ArrowDown', code: 'ArrowDown' });
    fireEvent.keyDown(box, {
      key: 'Enter',
      code: 'Enter',
      shiftKey: true
    });
    expect(box).toHaveValue('/cd');
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole('listbox', { name: '授权目录根' })).toBeVisible();
  });

  it('does not send from a repeated Enter after keyboard selection', async () => {
    const onSend = vi.fn(async () => undefined);
    render(<Harness initialValue="/cd" onSend={onSend} />);
    const box = screen.getByRole('textbox');
    await userEvent.click(box);
    await waitFor(() => expect(screen.getAllByRole('option').length).toBe(2));
    fireEvent.keyDown(box, { key: 'ArrowDown', code: 'ArrowDown' });
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter' });
    expect(box).toHaveValue('/cd /synthetic/team-root');
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter', repeat: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onSend).not.toHaveBeenCalled();
    // No keyup: a fresh non-repeat Enter must still work after focus moved away.
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  });

  it('scrolls the keyboard-highlighted option into view', async () => {
    const scrollIntoView = vi.fn();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    try {
      render(<Harness initialValue="/cd" />);
      const box = screen.getByRole('textbox');
      await userEvent.click(box);
      await waitFor(() => expect(screen.getAllByRole('option').length).toBe(2));
      fireEvent.keyDown(box, { key: 'ArrowDown', code: 'ArrowDown' });
      await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });

  it('keeps the menu open for argument-edge NBSP forms accepted by Chat', async () => {
    const forms = [
      '/cd /synthetic/team-root\u00A0',
      '/cd "/synthetic/team-root"\u00A0',
      '/cd \u00A0/synthetic/team-root'
    ];
    for (const form of forms) {
      const view = render(<Harness initialValue={form} directorySuggestions={suggestions} />);
      const box = screen.getByRole('textbox');
      await userEvent.click(box);
      await waitFor(() =>
        expect(screen.getByRole('option', { name: /team-root/ })).toBeVisible()
      );
      expect(screen.getByRole('listbox', { name: '授权目录根' })).toBeVisible();
      view.unmount();
    }
  });

  it('filters a partial quoted absolute prefix and keeps the menu open', async () => {
    render(
      <Harness initialValue={'/cd "/synthetic/team r'} directorySuggestions={suggestions} />
    );
    const box = screen.getByRole('textbox');
    await userEvent.click(box);
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(1));
    expect(screen.getByRole('option', { name: /team root with space/ })).toBeVisible();
    await userEvent.clear(box);
    await userEvent.type(box, '/cd "/synthetic/team root with space"');
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(1));
    expect(screen.getByRole('option', { name: /team root with space/ })).toBeVisible();
  });

  it('shows full paths for same-basename roots in keyboard and pointer-visible text', async () => {
    const sameLabel = [
      { path: '/synthetic/team a/shared', label: 'shared' },
      { path: '/synthetic/team  a/shared', label: 'shared' }
    ];
    render(<Harness initialValue="/cd" directorySuggestions={sameLabel} />);
    const box = screen.getByRole('textbox');
    await userEvent.click(box);
    const options = await screen.findAllByRole('option');
    expect(options).toHaveLength(2);
    expect(options[0]?.textContent).toContain('/synthetic/team a/shared');
    expect(options[1]?.textContent).toContain('/synthetic/team  a/shared');
    expect(options[0]?.querySelector('.composer-suggestion__path')?.getAttribute('title')).toBe(
      '/synthetic/team a/shared'
    );
    expect(options[1]?.querySelector('.composer-suggestion__path')?.getAttribute('title')).toBe(
      '/synthetic/team  a/shared'
    );
  });

  it('does not auto-select a complete hand-typed command without navigation', async () => {
    const onSend = vi.fn(async () => undefined);
    render(<Harness initialValue="/cd /synthetic/team-root" onSend={onSend} />);
    const box = screen.getByRole('textbox');
    await userEvent.click(box);
    await waitFor(() => expect(screen.getAllByRole('option').length).toBe(1));
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter' });
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith('/cd /synthetic/team-root', [])
    );
  });

  it('does not open for prose or relative paths, and respects IME/Escape', async () => {
    const onRequest = vi.fn();
    const onSend = vi.fn(async () => undefined);
    const first = render(
      <Harness initialValue="hello /cd /synthetic/team-root" onRequest={onRequest} onSend={onSend} />
    );
    await userEvent.click(screen.getByRole('textbox'));
    expect(onRequest).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox')).toBeNull();
    first.unmount();

    const second = render(
      <Harness initialValue="/cd ../next" onRequest={onRequest} onSend={onSend} />
    );
    await userEvent.click(screen.getByRole('textbox'));
    expect(onRequest).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox')).toBeNull();
    second.unmount();

    const third = render(<Harness initialValue="/cd" onSend={onSend} />);
    const box = screen.getByRole('textbox');
    await userEvent.click(box);
    fireEvent.compositionStart(box);
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.compositionEnd(box);
    fireEvent.keyDown(box, { key: 'Escape', code: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
    third.unmount();
  });

  it('hides old options synchronously when the owning context changes', async () => {
    const onSend = vi.fn(() => undefined);
    render(<ContextShiftHarness onSend={onSend} />);
    const box = screen.getByRole('textbox');
    await userEvent.click(box);
    expect(screen.getByRole('listbox')).toBeVisible();
    fireEvent.keyDown(box, { key: 'ArrowDown', code: 'ArrowDown' });
    const highlighted = screen.getAllByRole('option').find((option) =>
      option.getAttribute('aria-selected') === 'true'
    );
    expect(highlighted).toBeDefined();
    expect(box.getAttribute('aria-activedescendant')).toBe(highlighted?.id);

    await userEvent.click(screen.getByRole('button', { name: 'shift context' }));
    const before = JSON.parse(screen.getByTestId('before').textContent ?? 'null');
    const after = JSON.parse(screen.getByTestId('after').textContent ?? 'null');
    expect(before).toMatchObject({
      context: 'chat-1\0/old',
      listbox: true,
      activeDescendant: highlighted?.id,
      value: '/cd'
    });
    expect(after).toMatchObject({
      context: 'chat-1\0/new',
      listbox: false,
      activeDescendant: null,
      value: '/cd',
      sends: 0
    });
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('closes and discards when the chat/cwd context changes', async () => {
    const first = render(<Harness initialValue="/cd" />);
    const box = screen.getByRole('textbox');
    await userEvent.click(box);
    expect(screen.getByRole('listbox')).toBeVisible();
    first.rerender(<Harness initialValue="/cd" context="chat-2\0/synthetic/other" />);
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
  });
});

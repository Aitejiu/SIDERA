// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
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
    expect(directorySuggestionPrefix('/cd "/syn')).toBeNull();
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
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('/cd /synthetic/team-root', []));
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

  it('closes and discards when the chat/cwd context changes', async () => {
    const first = render(<Harness initialValue="/cd" />);
    const box = screen.getByRole('textbox');
    await userEvent.click(box);
    expect(screen.getByRole('listbox')).toBeVisible();
    first.rerender(<Harness initialValue="/cd" context="chat-2\0/synthetic/other" />);
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
  });
});

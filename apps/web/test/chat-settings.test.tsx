// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ChatSettingsDialog } from '../src/features/chat/ChatSettingsDialog.js';
import type {
  ChatSummary,
  RoleSummary,
  RuntimeConfigSummary
} from '../src/features/chat/types.js';
import { chatApi } from '../src/shared/api/client.js';

const role: RoleSummary = {
  roleId: 'role-1',
  name: '测试角色',
  description: '测试',
  instructions: '',
  revision: 5,
  createdAt: '2026-11-18T00:00:00.000Z',
  updatedAt: '2026-11-18T00:00:00.000Z',
  archived: false,
  runtimeConfigId: 'config-1',
  model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
  thinking: { variant: 'max' },
  resources: [],
  missing: [],
  runnable: true
};

const config: RuntimeConfigSummary = {
  runtimeConfigId: 'config-1',
  name: '配置',
  runtimeId: 'runtime-1',
  revision: 1,
  createdAt: '2026-11-18T00:00:00.000Z',
  updatedAt: '2026-11-18T00:00:00.000Z',
  archived: false,
  model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
  thinking: { variant: 'max' },
  credentialIds: [],
  missing: [],
  runnable: true
};

function chat(settings: ChatSummary['settings']): ChatSummary {
  return {
    chatId: 'chat-1',
    roleId: 'role-1',
    title: '聊天',
    status: 'active',
    queuePaused: false,
    settings,
    revision: 2,
    createdAt: '2026-11-18T00:00:00.000Z',
    updatedAt: '2026-11-18T00:00:00.000Z'
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('independent model and thinking settings', () => {

  it('moves focus into the dialog and wraps Tab at its boundary', () => {
    const current = chat({});
    const { unmount } = render(
      <ChatSettingsDialog
        chat={current}
        role={role}
        configs={[config]}
        onClose={() => undefined}
        onSaved={() => undefined}
      />
    );
    const close = screen.getByRole('button', { name: '关闭设置' });
    expect(close).toHaveFocus();
    const save = screen.getByRole('button', { name: '保存设置' });
    save.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(close).toHaveFocus();
    unmount();
  });
  it('closes a thinking-only chat without materializing an inherited model override', async () => {
    const current = chat({ thinking: { variant: 'high' } });
    const update = vi.spyOn(chatApi, 'updateSettings');
    const onClose = vi.fn();
    render(
      <ChatSettingsDialog
        chat={current}
        role={role}
        configs={[config]}
        onClose={onClose}
        onSaved={() => undefined}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(update).not.toHaveBeenCalled();
  });

  it('preserves a thinking override when only the model is changed', async () => {
    const current = chat({ thinking: { variant: 'high' } });
    const update = vi.spyOn(chatApi, 'updateSettings').mockResolvedValue({
      ...current,
      settings: {
        model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
        thinking: { variant: 'high' }
      },
      revision: 3
    });
    const onSaved = vi.fn();
    render(
      <ChatSettingsDialog
        chat={current}
        role={role}
        configs={[config]}
        onClose={() => undefined}
        onSaved={onSaved}
      />
    );
    const checkboxes = screen.getAllByRole('checkbox');
    expect(checkboxes[0]).toBeChecked();
    expect(checkboxes[1]).not.toBeChecked();
    fireEvent.click(checkboxes[0]!);
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    const payload = update.mock.calls[0]?.[1];
    expect(payload).toMatchObject({
      expectedRevision: 2,
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' }
    });
    expect(payload).not.toHaveProperty('thinking');
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  });

  it('preserves a model override when only thinking is changed', async () => {
    const current = chat({
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' }
    });
    const update = vi.spyOn(chatApi, 'updateSettings').mockResolvedValue({
      ...current,
      settings: {
        model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
        thinking: { variant: 'high' }
      },
      revision: 3
    });
    render(
      <ChatSettingsDialog
        chat={current}
        role={role}
        configs={[config]}
        onClose={() => undefined}
        onSaved={() => undefined}
      />
    );
    const checkboxes = screen.getAllByRole('checkbox');
    expect(checkboxes[0]).not.toBeChecked();
    expect(checkboxes[1]).toBeChecked();
    fireEvent.click(checkboxes[1]!);
    fireEvent.change(screen.getByLabelText('Thinking variant'), {
      target: { value: 'high' }
    });
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    const payload = update.mock.calls[0]?.[1];
    expect(payload).toMatchObject({ expectedRevision: 2, thinking: { variant: 'high' } });
    expect(payload).not.toHaveProperty('model');
  });

  it('keeps focus in the dialog while saving and blocks Escape until the save settles', async () => {
    const current = chat({});
    let resolveUpdate!: (value: ChatSummary) => void;
    const update = vi.spyOn(chatApi, 'updateSettings').mockReturnValue(
      new Promise<ChatSummary>((resolve) => {
        resolveUpdate = resolve;
      })
    );
    const onClose = vi.fn();
    render(
      <ChatSettingsDialog
        chat={current}
        role={role}
        configs={[config]}
        onClose={onClose}
        onSaved={() => undefined}
      />
    );
    fireEvent.click(screen.getAllByRole('checkbox')[0]!);
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    const busySave = screen.getByRole('button', { name: '保存中…' });
    expect(busySave).toBeDisabled();
    const dialog = screen.getByRole('dialog');
    await waitFor(() => expect(dialog).toHaveFocus());
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(dialog).toHaveFocus();
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(dialog).toHaveFocus();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      resolveUpdate({
        ...current,
        settings: {
          model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' }
        },
        revision: 3
      });
      await Promise.resolve();
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('keeps the failed save editable and traps both Tab directions from the dialog container', async () => {
    const current = chat({});
    let rejectUpdate!: (error: Error) => void;
    const update = vi.spyOn(chatApi, 'updateSettings').mockReturnValue(
      new Promise<ChatSummary>((_resolve, reject) => {
        rejectUpdate = reject;
      })
    );
    const onClose = vi.fn();
    render(
      <ChatSettingsDialog
        chat={current}
        role={role}
        configs={[config]}
        onClose={onClose}
        onSaved={() => undefined}
      />
    );
    fireEvent.click(screen.getAllByRole('checkbox')[0]!);
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('button', { name: '保存中…' })).toBeDisabled());
    await act(async () => {
      rejectUpdate(new Error('样例保存失败'));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('样例保存失败'));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveFocus();
    expect(screen.getByDisplayValue('opencode-go')).toBeEnabled();
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('clears both fields independently when both are returned to follow', async () => {
    const current = chat({
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' },
      thinking: { variant: 'high' }
    });
    const update = vi.spyOn(chatApi, 'updateSettings').mockResolvedValue({
      ...current,
      settings: {},
      revision: 3
    });
    render(
      <ChatSettingsDialog
        chat={current}
        role={role}
        configs={[config]}
        onClose={() => undefined}
        onSaved={() => undefined}
      />
    );
    const checkboxes = screen.getAllByRole('checkbox');
    fireEvent.click(checkboxes[0]!);
    fireEvent.click(checkboxes[1]!);
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0]?.[1]).toMatchObject({ model: null, thinking: null });
  });
});

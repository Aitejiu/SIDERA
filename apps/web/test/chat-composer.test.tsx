// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ChatComposer } from '../src/features/chat/ChatComposer.js';

afterEach(() => {
  cleanup();
});

function renderComposer(overrides: Partial<Parameters<typeof ChatComposer>[0]> = {}) {
  const onSend = vi.fn<(_: string) => Promise<void>>().mockResolvedValue(undefined);
  const onStop = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const props: Parameters<typeof ChatComposer>[0] = {
    value: '',
    onChange: vi.fn(),
    onSend,
    onStop,
    sending: false,
    stopping: false,
    running: false,
    disabled: false,
    error: null,
    blockedReason: null,
    roleName: '测试角色',
    ...overrides
  };
  render(<ChatComposer {...props} />);
  return { ...props, onSend, onStop };
}

describe('chat composer', () => {
  it('sends on Enter but leaves Shift+Enter for a newline', async () => {
    const { onSend } = renderComposer({ value: '你好' });
    const box = screen.getByRole('textbox', { name: '给 测试角色 发消息' });
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('你好'));
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter', shiftKey: true });
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('does not submit while an IME composition is active', () => {
    const { onSend } = renderComposer({ value: '正在输入' });
    const box = screen.getByRole('textbox', { name: '给 测试角色 发消息' });
    fireEvent.compositionStart(box);
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.compositionEnd(box);
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('正在输入');
  });

  it('keeps /cd as a preserved unsupported command rather than a prompt', () => {
    const { onSend } = renderComposer({ value: '/cd /tmp/project' });
    expect(screen.getByText(/W11 开放/)).toBeVisible();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', code: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
  });


  it('blocks only sending while an unconfirmed submission is owned', () => {
    renderComposer({ value: '待核对文本', blockedReason: '上次发送结果未确认，请先核对原提交' });
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
    expect(screen.getByText('上次发送结果未确认，请先核对原提交')).toBeVisible();
  });
  it('disables empty sends and exposes a real stop action only while running', () => {
    const { onStop } = renderComposer({ value: '  ' });
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();

    render(
      <ChatComposer
        value="进行中"
        onChange={() => undefined}
        onSend={async () => undefined}
        onStop={onStop}
        sending={false}
        stopping={false}
        running
        disabled={false}
        error={null}
        blockedReason={null}
        roleName="测试角色"
      />
    );
    fireEvent.click(screen.getAllByRole('button', { name: '停止当前轮' })[0]!);
    expect(onStop).toHaveBeenCalledTimes(1);
  });
});

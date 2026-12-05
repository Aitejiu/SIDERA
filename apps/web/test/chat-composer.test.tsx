// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ChatComposer } from '../src/features/chat/ChatComposer.js';
import type { ChatDraftAttachment } from '../src/features/chat/draft.js';
import type { ChatProjectRef } from '../src/features/chat/types.js';

afterEach(() => {
  cleanup();
});

function renderComposer(overrides: Partial<Parameters<typeof ChatComposer>[0]> = {}) {
  const onSend = vi
    .fn<(text: string, refs: readonly ChatProjectRef[]) => Promise<void>>()
    .mockResolvedValue(undefined);
  const onStop = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const onSendOrdinary = vi
    .fn<(text: string, refs: readonly ChatProjectRef[]) => Promise<void>>()
    .mockResolvedValue(undefined);
  const props: Parameters<typeof ChatComposer>[0] = {
    value: '',
    onChange: vi.fn(),
    projectRefs: [],
    onProjectRefsChange: vi.fn(),
    projectContext: { authorized: true },
    draftUnsaved: false,
    attachments: [],
    onFiles: vi.fn(),
    onRemoveAttachment: vi.fn(),
    onCheckAttachment: vi.fn(),
    onRetryAttachment: vi.fn(),
    onSend,
    onSendOrdinary,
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
  const rendered = render(<ChatComposer {...props} />);
  return { ...props, onSend, onSendOrdinary, onStop, rerender: rendered.rerender };
}

describe('chat composer', () => {
  it('sends on Enter but leaves Shift+Enter for a newline', async () => {
    const { onSend } = renderComposer({ value: '你好' });
    const box = screen.getByRole('textbox', { name: '给 测试角色 发消息' });
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('你好', []));
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter', shiftKey: true });
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('keeps the draft editable but disables send while a role switch is pending', () => {
    renderComposer({
      value: '保留草稿',
      blockedReason: '更换智能体待核对，暂不能发送；草稿仍可编辑'
    });
    expect(screen.getByRole('textbox', { name: '给 测试角色 发消息' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
    expect(screen.getByText(/更换智能体待核对/)).toBeVisible();
  });

  it('keeps a local command sendable while a role switch blocks ordinary sends', () => {
    renderComposer({
      value: '/help',
      blockedReason: '更换智能体待核对，普通消息和模型/思考设置暂不可用；草稿和本机命令仍可用',
      allowLocalCommandsWhileBlocked: true
    });
    expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled();
    expect(screen.getByText(/将记录本机命令/)).toBeVisible();
  });

  it('does not submit while an IME composition is active', () => {
    const { onSend } = renderComposer({ value: '正在输入' });
    const box = screen.getByRole('textbox', { name: '给 测试角色 发消息' });
    fireEvent.compositionStart(box);
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.compositionEnd(box);
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('正在输入', []);
  });

  it('allows a valid /cd command as an explicit ordered submission', async () => {
    const { onSend } = renderComposer({ value: '/cd /tmp/project' });
    expect(screen.getByText(/将作为目录命令排队/)).toBeVisible();
    const send = screen.getByRole('button', { name: '发送消息' });
    expect(send).toBeEnabled();
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('/cd /tmp/project', []));
  });

  it('keeps bare or malformed /cd intent in the draft with an actionable reason', () => {
    const { onSend, rerender } = renderComposer({ value: '/cd' });
    expect(screen.getByText(/请填写一个目录路径/)).toBeVisible();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', code: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();

    rerender(
      <ChatComposer
        {...{
          value: '/cd two words',
          onChange: () => undefined,
          projectRefs: [],
          onProjectRefsChange: () => undefined,
          projectContext: { authorized: true },
          draftUnsaved: false,
          attachments: [],
          onFiles: () => undefined,
          onRemoveAttachment: () => undefined,
          onCheckAttachment: () => undefined,
          onRetryAttachment: () => undefined,
          onSend,
          onStop: async () => undefined,
          sending: false,
          stopping: false,
          running: false,
          disabled: false,
          error: null,
          blockedReason: null,
          roleName: '测试角色'
        }}
      />
    );
    expect(screen.getByText(/含空格的路径需要整段加引号/)).toBeVisible();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
  });

  it('blocks a /cd command split across a line break instead of sending it as a message', () => {
    const { onSend } = renderComposer({ value: '/cd\n../next' });
    expect(screen.getByText(/目录命令必须写在一行内/)).toBeVisible();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', code: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
  });

  it('does not silently discard refs or attachments from a /cd command', () => {
    renderComposer({
      value: '/cd ../next',
      projectRefs: [{ relativePath: 'README.md' }]
    });
    expect(screen.getByText(/目录命令不能附带项目引用或附件/)).toBeVisible();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
  });

  it('keeps /cdx and prose containing /cd as ordinary messages', () => {
    const first = renderComposer({ value: '/cdx later' });
    expect(first.onSend).toBeDefined();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled();
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', code: 'Enter' });
    expect(first.onSend).toHaveBeenCalledWith('/cdx later', []);
    cleanup();
    const second = renderComposer({ value: 'please keep /cd in this sentence' });
    expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled();
    cleanup();
    const third = renderComposer({ value: '/cdx\n../next' });
    expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled();
  });


  it('submits exact /help and /status as explicit local commands', async () => {
    const help = renderComposer({ value: '  /help\t' });
    expect(screen.getByText(/将记录本机命令 \/help/)).toBeVisible();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled();
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(help.onSend).toHaveBeenCalledWith('  /help\t', []));
    expect(help.onSendOrdinary).not.toHaveBeenCalled();
    cleanup();
    const status = renderComposer({ value: '/status' });
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(status.onSend).toHaveBeenCalledWith('/status', []));
  });

  it('blocks a local command with refs or attachments without dropping them', () => {
    const attachment: ChatDraftAttachment = {
      clientUploadId: 'ready-id',
      filename: 'notes.txt',
      contentType: 'text/plain',
      sizeBytes: 4,
      attachmentId: 'attachment-id',
      sha256: 'a'.repeat(64),
      status: 'ready'
    };
    renderComposer({ value: '/help', projectRefs: [{ relativePath: 'README.md' }] });
    expect(screen.getByText(/本机命令不能附带项目引用或附件/)).toBeVisible();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
    cleanup();
    renderComposer({ value: '/status', attachments: [attachment] });
    expect(screen.getByText(/本机命令不能附带项目引用或附件/)).toBeVisible();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
  });

  it('requires a deliberate ordinary-message action for unknown or malformed commands', async () => {
    const refs: ChatProjectRef[] = [{ relativePath: 'README.md', lineStart: 1, lineEnd: 2 }];
    const first = renderComposer({ value: '/deploy now', projectRefs: refs });
    expect(screen.getByText(/命令样式的输入/)).toBeVisible();
    const send = screen.getByRole('button', { name: '发送消息' });
    expect(send).toBeDisabled();
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', code: 'Enter' });
    expect(first.onSend).not.toHaveBeenCalled();
    expect(first.onSendOrdinary).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '作为普通消息发送' }));
    await waitFor(() =>
      expect(first.onSendOrdinary).toHaveBeenCalledWith('/deploy now', refs)
    );
    expect(first.onSend).not.toHaveBeenCalled();

    cleanup();
    const malformed = renderComposer({ value: '/help now' });
    expect(screen.getByRole('button', { name: '作为普通消息发送' })).toBeVisible();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', code: 'Enter' });
    expect(malformed.onSend).not.toHaveBeenCalled();
    expect(malformed.onSendOrdinary).not.toHaveBeenCalled();
  });

  it('keeps a NUL-bearing command-like draft behind ordinary opt-in, not Enter or priority', async () => {
    const { onSend, onSendOrdinary } = renderComposer({
      value: '/help \0',
      running: true,
      interruptEligible: true,
      onInterruptAndSend: async () => undefined
    });
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
    expect(
      screen.getByRole('button', { name: '中断并发送当前消息' })
    ).toBeDisabled();
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', code: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    expect(onSendOrdinary).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '作为普通消息发送' }));
    await waitFor(() =>
      expect(onSendOrdinary).toHaveBeenCalledWith('/help \0', [])
    );
    expect(onSend).not.toHaveBeenCalled();
  });

  it('drops the ordinary-message action when the command-like draft is replaced', () => {
    const { rerender, onSendOrdinary } = renderComposer({ value: '/deploy now' });
    expect(screen.getByRole('button', { name: '作为普通消息发送' })).toBeVisible();
    rerender(
      <ChatComposer
        value="普通消息"
        onChange={() => undefined}
        projectRefs={[]}
        onProjectRefsChange={() => undefined}
        projectContext={{ authorized: true }}
        draftUnsaved={false}
        attachments={[]}
        onFiles={() => undefined}
        onRemoveAttachment={() => undefined}
        onCheckAttachment={() => undefined}
        onRetryAttachment={() => undefined}
        onSend={async () => undefined}
        onSendOrdinary={onSendOrdinary}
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
    expect(screen.queryByRole('button', { name: '作为普通消息发送' })).toBeNull();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled();
  });

  it('keeps /usr/bin and /cdx as ordinary messages and disables priority for local commands', () => {
    const binary = renderComposer({ value: '/usr/bin/env node' });
    expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled();
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', code: 'Enter' });
    expect(binary.onSend).toHaveBeenCalledWith('/usr/bin/env node', []);
    cleanup();
    const cdx = renderComposer({ value: '/cdx later' });
    expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled();
    cleanup();
    const local = renderComposer({
      value: '/help',
      running: true,
      interruptEligible: true,
      onInterruptAndSend: async () => undefined
    });
    expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled();
    expect(
      screen.getByRole('button', { name: '中断并发送当前消息' })
    ).toBeDisabled();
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
        projectRefs={[]}
        onProjectRefsChange={() => undefined}
        projectContext={{ authorized: true }}
        draftUnsaved={false}
        attachments={[]}
        onFiles={() => undefined}
        onRemoveAttachment={() => undefined}
        onCheckAttachment={() => undefined}
        onRetryAttachment={() => undefined}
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

  it('adds a relative line selection and sends it with the message', async () => {
    const { onSend, onProjectRefsChange } = renderComposer({ value: '请说明这段' });
    fireEvent.click(screen.getByRole('button', { name: '添加附件或引用' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /引用工作区文件/ }));
    fireEvent.change(screen.getByLabelText('项目相对路径'), {
      target: { value: 'src/app.ts' }
    });
    fireEvent.change(screen.getByLabelText('起始行（可选）'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('结束行（可选）'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: '添加引用' }));
    expect(onProjectRefsChange).toHaveBeenCalledWith([
      { relativePath: 'src/app.ts', lineStart: 3, lineEnd: 5 }
    ]);
  });

  it('allows a reference-only send and rejects absolute or partial ranges locally', async () => {
    const refs: ChatProjectRef[] = [{ relativePath: 'README.md', lineStart: 1, lineEnd: 2 }];
    const { onSend, onProjectRefsChange } = renderComposer({ projectRefs: refs });
    expect(screen.getByText('README.md:1-2')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('', refs));

    fireEvent.click(screen.getByRole('button', { name: '添加附件或引用' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /引用工作区文件/ }));
    fireEvent.change(screen.getByLabelText('项目相对路径'), {
      target: { value: '/etc/passwd' }
    });
    fireEvent.click(screen.getByRole('button', { name: '添加引用' }));
    expect(screen.getByText(/不接受本机绝对路径/)).toBeVisible();
    fireEvent.change(screen.getByLabelText('项目相对路径'), {
      target: { value: 'src/app.ts' }
    });
    fireEvent.change(screen.getByLabelText('起始行（可选）'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: '添加引用' }));
    expect(screen.getByText(/起止行必须同时填写/)).toBeVisible();
    expect(onProjectRefsChange).not.toHaveBeenCalled();
  });

  it('exposes an explicit interrupt-and-send action without hijacking Enter', async () => {
    const onInterruptAndSend = vi
      .fn<(text: string, refs: readonly ChatProjectRef[]) => Promise<void>>()
      .mockResolvedValue(undefined);
    const { onSend } = renderComposer({
      value: '优先消息',
      running: true,
      interruptEligible: true,
      onInterruptAndSend
    });
    const action = screen.getByRole('button', { name: '中断并发送当前消息' });
    expect(action).toBeEnabled();
    fireEvent.click(action);
    await waitFor(() =>
      expect(onInterruptAndSend).toHaveBeenCalledWith('优先消息', [])
    );
    expect(onSend).not.toHaveBeenCalled();

    fireEvent.keyDown(screen.getByRole('textbox', { name: '给 测试角色 发消息' }), {
      key: 'Enter',
      code: 'Enter'
    });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('优先消息', []));
    expect(onInterruptAndSend).toHaveBeenCalledTimes(1);
  });

  it('does not offer interrupt-and-send for an empty or directory draft', () => {
    const first = renderComposer({
      value: '',
      running: true,
      interruptEligible: true,
      onInterruptAndSend: async () => undefined
    });
    expect(
      screen.getByRole('button', { name: '中断并发送当前消息' })
    ).toBeDisabled();
    first.rerender(
      <ChatComposer
        value="/cd /tmp/project"
        onChange={() => undefined}
        projectRefs={[]}
        onProjectRefsChange={() => undefined}
        projectContext={{ authorized: true }}
        draftUnsaved={false}
        attachments={[]}
        onFiles={() => undefined}
        onRemoveAttachment={() => undefined}
        onCheckAttachment={() => undefined}
        onRetryAttachment={() => undefined}
        onSend={async () => undefined}
        onInterruptAndSend={async () => undefined}
        onStop={async () => undefined}
        sending={false}
        interrupting={false}
        stopping={false}
        running
        interruptEligible
        disabled={false}
        error={null}
        blockedReason={null}
        roleName="测试角色"
      />
    );
    expect(
      screen.getByRole('button', { name: '中断并发送当前消息' })
    ).toBeDisabled();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled();
  });

  it('keeps Stop available while an attachment upload is pending and disables send', () => {
    const uploading: ChatDraftAttachment[] = [
      {
        clientUploadId: 'uploading-id',
        filename: 'pending.png',
        contentType: 'image/png',
        sizeBytes: 3,
        status: 'uploading'
      }
    ];
    renderComposer({
      value: '',
      attachments: uploading,
      running: true,
      interruptEligible: true,
      onInterruptAndSend: async () => undefined
    });
    expect(screen.getByRole('button', { name: '停止当前轮' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
    expect(
      screen.getByRole('button', { name: '中断并发送当前消息' })
    ).toBeDisabled();
    expect(screen.getByText('上传中…')).toBeVisible();
  });

  it('routes pasted and dropped files through the same selection callback', () => {
    const onFiles = vi.fn();
    renderComposer({ onFiles });
    const textarea = screen.getByRole('textbox', { name: '给 测试角色 发消息' });
    fireEvent.paste(textarea, {
      clipboardData: {
        files: [new File(['paste'], 'paste.png', { type: 'image/png' })]
      }
    });
    expect(onFiles).toHaveBeenCalledTimes(1);
    expect((onFiles.mock.calls[0]![0] as readonly File[])[0]!.name).toBe('paste.png');
    fireEvent.drop(textarea.closest('.composer')!, {
      dataTransfer: {
        files: [new File(['drop'], 'drop.txt', { type: 'text/plain' })]
      }
    });
    expect(onFiles).toHaveBeenCalledTimes(2);
    expect((onFiles.mock.calls[1]![0] as readonly File[])[0]!.name).toBe('drop.txt');
  });

  it('disables project selection when the host has not authorized a root', () => {
    renderComposer({ value: '普通文本', projectContext: { authorized: false, reasonCode: 'project_not_authorized' } });
    expect(screen.getByText(/项目文件读取未授权/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '添加附件或引用' }));
    expect(screen.getByRole('menuitem', { name: /引用工作区文件/ })).toBeDisabled();
  });

  it('ignores keyCode 229 IME confirmation Enter for both sending and directory suggestion selection (W14A-F02)', () => {
    const { onSend } = renderComposer({ value: '中文输入法测试' });
    const textarea = screen.getByRole('textbox', { name: '给 测试角色 发消息' });
    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter', isComposing: false, keyCode: 229, which: 229 });
    expect(onSend).not.toHaveBeenCalled();

    cleanup();
    const onChange = vi.fn();
    const suggestionSend = vi.fn().mockResolvedValue(undefined);
    render(
      <ChatComposer
        value="/cd "
        onChange={onChange}
        projectRefs={[]}
        onProjectRefsChange={() => undefined}
        projectContext={{ authorized: true }}
        directorySuggestions={[{ label: 'repo', path: '/tmp/repo' }]}
        directorySuggestionsState="ready"
        directorySuggestionContext="ctx-1"
        draftUnsaved={false}
        attachments={[]}
        onFiles={() => undefined}
        onRemoveAttachment={() => undefined}
        onCheckAttachment={() => undefined}
        onRetryAttachment={() => undefined}
        onSend={suggestionSend}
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
    const ta2 = screen.getByRole('textbox', { name: '给 测试角色 发消息' });
    fireEvent.focus(ta2);
    fireEvent.keyDown(ta2, { key: 'ArrowDown' });
    fireEvent.keyDown(ta2, { key: 'Enter', code: 'Enter', isComposing: false, keyCode: 229, which: 229 });
    expect(onChange).not.toHaveBeenCalled();
    expect(suggestionSend).not.toHaveBeenCalled();
  });
});

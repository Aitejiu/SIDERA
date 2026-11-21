// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChatSummary, RoleSummary } from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  submitInput: vi.fn(),
  getInput: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      submitInput: api.submitInput,
      getInput: api.getInput
    }
  };
});

const data = vi.hoisted(() => ({
  refresh: vi.fn(async () => undefined)
}));

vi.mock('../src/features/chat/useChatData.js', () => ({
  useChatData: () => ({
    chat: chatValue,
    inputs: [],
    records: [],
    loading: false,
    error: null,
    streamState: 'live',
    refresh: data.refresh,
    retry: () => undefined
  })
}));

const chatValue: ChatSummary = {
  chatId: 'chat-recovery',
  roleId: 'role-recovery',
  title: '草稿恢复',
  status: 'active',
  queuePaused: false,
  settings: {},
  revision: 1,
  createdAt: '2026-11-21T00:00:00.000Z',
  updatedAt: '2026-11-21T00:00:00.000Z'
};

const role: RoleSummary = {
  roleId: 'role-recovery',
  name: '恢复角色',
  description: '',
  instructions: '',
  revision: 1,
  createdAt: '2026-11-21T00:00:00.000Z',
  updatedAt: '2026-11-21T00:00:00.000Z',
  archived: false,
  resources: [],
  missing: [],
  runnable: true
};

const { ChatWorkspace } = await import('../src/features/chat/ChatWorkspace.js');
const { clearPendingSubmissions, getPendingSubmission } = await import(
  '../src/features/chat/pendingSubmissions.js'
);
const { clearChatDraft, loadChatDraft } = await import('../src/features/chat/draft.js');

beforeEach(() => {
  window.sessionStorage.clear();
  clearPendingSubmissions();
  clearChatDraft(chatValue.chatId);
  data.refresh.mockClear();
  api.submitInput.mockReset();
  api.getInput.mockReset();
});

afterEach(() => {
  cleanup();
  clearPendingSubmissions();
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

function renderWorkspace() {
  return render(
    <ChatWorkspace
      chat={chatValue}
      role={role}
      configs={[]}
      onChatChanged={() => undefined}
      onArchive={async () => undefined}
    />
  );
}

describe('W10 D1 draft recovery boundaries', () => {
  it('does not POST when the original input id cannot be persisted', async () => {
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key.startsWith('workbench.chat-pending.v1:')) {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      }
      return original.call(this, key, value);
    });
    const user = userEvent.setup();
    renderWorkspace();
    await user.type(screen.getByLabelText('给 恢复角色 发消息'), '不能丢的输入');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    expect(api.submitInput).not.toHaveBeenCalled();
    expect(screen.getByText(/本页未能保存原提交身份/)).toBeVisible();
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('不能丢的输入');
    expect(getPendingSubmission(chatValue.chatId)).toBeNull();
  });

  it('keeps the original input and draft when a receipt names another input', async () => {
    api.submitInput.mockResolvedValue({
      inputId: 'wrong-input',
      chatId: chatValue.chatId,
      status: 'accepted'
    });
    const user = userEvent.setup();
    renderWorkspace();
    await user.type(screen.getByLabelText('给 恢复角色 发消息'), '原提交');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(screen.getByText(/服务回执不属于原提交身份/)).toBeVisible());
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('原提交');
    expect(getPendingSubmission(chatValue.chatId)).toMatchObject({ phase: 'unknown' });
    expect(loadChatDraft(chatValue.chatId).text).toBe('原提交');
  });

  it('treats a receipt without chatId as unknown and keeps the pending identity', async () => {
    api.submitInput.mockImplementation(async (_chatId: string, input: { inputId: string }) => ({
      inputId: input.inputId,
      status: 'accepted'
    }));
    const user = userEvent.setup();
    renderWorkspace();
    await user.type(screen.getByLabelText('给 恢复角色 发消息'), '无 chatId 回执');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(screen.getByText(/服务回执不属于原提交身份/)).toBeVisible());
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('无 chatId 回执');
    expect(getPendingSubmission(chatValue.chatId)).toMatchObject({ phase: 'unknown' });
  });

  it('treats an out-of-contract receipt status as unknown', async () => {
    api.submitInput.mockImplementation(async (_chatId: string, input: { inputId: string }) => ({
      inputId: input.inputId,
      chatId: chatValue.chatId,
      status: 'mystery'
    }));
    const user = userEvent.setup();
    renderWorkspace();
    await user.type(screen.getByLabelText('给 恢复角色 发消息'), '未知状态回执');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(screen.getByText(/服务回执不属于原提交身份/)).toBeVisible());
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('未知状态回执');
    expect(getPendingSubmission(chatValue.chatId)).toMatchObject({ phase: 'unknown' });
  });

  it('keeps the original input and draft when reconciliation names another chat', async () => {
    const { setPendingSubmission } = await import('../src/features/chat/pendingSubmissions.js');
    setPendingSubmission(chatValue.chatId, {
      inputId: 'pending-input',
      snapshot: '待核对',
      phase: 'unknown',
      draftRevision: loadChatDraft(chatValue.chatId).revision
    });
    api.getInput.mockResolvedValue({
      inputId: 'pending-input',
      chatId: 'other-chat',
      kind: 'message',
      text: '待核对',
      status: 'pending',
      queueOrder: 1,
      revision: 1,
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-21T00:00:00.000Z'
    });
    const user = userEvent.setup();
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() => expect(screen.getByText(/核对结果不属于原提交身份/)).toBeVisible());
    expect(getPendingSubmission(chatValue.chatId)).toMatchObject({
      inputId: 'pending-input',
      phase: 'unknown'
    });
  });
});

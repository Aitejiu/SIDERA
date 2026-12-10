// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { createHash } from 'node:crypto';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ChatInput,
  ChatInterruptAndSendReceipt,
  ChatSummary,
  RoleSummary
} from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  submitInput: vi.fn(),
  interruptAndSend: vi.fn(),
  getInput: vi.fn(),
  getProjectContext: vi.fn(),
  getDirectorySuggestions: vi.fn(),
  editInput: vi.fn(),
  uploadAttachment: vi.fn(),
  getAttachment: vi.fn()
}));

const fileStore = vi.hoisted(() => ({
  put: vi.fn(async () => true),
  get: vi.fn(),
  delete: vi.fn(async () => undefined)
}));

vi.mock('../src/features/chat/attachmentStorage.js', () => ({
  putAttachmentBlob: fileStore.put,
  getAttachmentBlob: fileStore.get,
  deleteAttachmentBlob: fileStore.delete
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      submitInput: api.submitInput,
      interruptAndSend: api.interruptAndSend,
      getInput: api.getInput,
      getProjectContext: api.getProjectContext,
      getDirectorySuggestions: api.getDirectorySuggestions,
      editInput: api.editInput,
      uploadAttachment: api.uploadAttachment,
      getAttachment: api.getAttachment
    }
  };
});

const data = vi.hoisted(() => ({
  refresh: vi.fn(async () => undefined),
  inputs: [] as import('../src/features/chat/types.js').ChatInput[],
  records: [] as import('../src/features/chat/types.js').ChatRecord[],
  chat: null as ChatSummary | null
}));

vi.mock('../src/features/chat/useChatData.js', () => ({
  useChatData: () => ({
    chat: data.chat ?? chatValue,
    inputs: data.inputs,
    records: data.records,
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
const {
  clearPendingSubmissions,
  getPendingSubmission,
  markPendingSubmissionUnknown,
  setPendingSubmission,
  settlePendingSubmission
} =
  await import('../src/features/chat/pendingSubmissions.js');
const { clearChatDraft, loadChatDraft, updateChatDraft } = await import(
  '../src/features/chat/draft.js'
);
const {
  clearPriorityControls,
  getPriorityControl,
  setPriorityControl,
  updatePriorityControl
} = await import('../src/features/chat/priorityControl.js');

beforeEach(() => {
  window.sessionStorage.clear();
  clearPendingSubmissions();
  clearPriorityControls();
  clearChatDraft(chatValue.chatId);
  data.refresh.mockClear();
  data.inputs = [];
  data.records = [];
  data.chat = chatValue;
  api.submitInput.mockReset();
  api.interruptAndSend.mockReset();
  api.getInput.mockReset();
  api.editInput.mockReset();
  api.uploadAttachment.mockReset();
  api.getAttachment.mockReset();
  fileStore.put.mockReset().mockResolvedValue(true);
  fileStore.get.mockReset();
  fileStore.delete.mockReset().mockResolvedValue(undefined);
  api.getProjectContext.mockReset().mockResolvedValue({ authorized: true });
  api.getDirectorySuggestions.mockReset().mockResolvedValue({
    chatId: chatValue.chatId,
    scope: 'authorized-roots',
    suggestions: [],
    truncated: false
  });
});

afterEach(() => {
  cleanup();
  clearPendingSubmissions();
  clearPriorityControls();
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

function workspaceElement(chatOverride: ChatSummary = chatValue) {
  return (
    <ChatWorkspace
      chat={chatOverride}
      role={role}
      configs={[]}
      onChatChanged={() => undefined}
      onArchive={async () => undefined}
    />
  );
}

function renderWorkspace(chatOverride: ChatSummary = chatValue) {
  return render(workspaceElement(chatOverride));
}

const A_INPUT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const P_INPUT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const EXECUTION = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const EXPECTED = A_INPUT;
const at = '2026-11-23T00:00:00.000Z';

const runningChat: ChatSummary = {
  ...chatValue,
  revision: 2,
  currentInputId: A_INPUT,
  currentExecutionId: EXECUTION,
  currentExecutionState: 'running'
};

function inputView(overrides: Partial<ChatInput> = {}): ChatInput {
  return {
    inputId: P_INPUT,
    chatId: chatValue.chatId,
    kind: 'message',
    text: '排队消息',
    status: 'pending',
    queueOrder: 2,
    revision: 1,
    createdAt: at,
    updatedAt: at,
    ...overrides
  };
}

function acceptedControl(
  chatId: string,
  inputId: string,
  operationId: string,
  priority: ChatInterruptAndSendReceipt['priority'] = 'selected'
): ChatInterruptAndSendReceipt {
  return {
    operationId,
    chatId,
    inputId,
    stop: { operationId, chatId, status: 'accepted' },
    input: inputView({
      inputId,
      chatId,
      priority: priority === 'selected' ? true : undefined
    }),
    priority
  };
}

describe('W10 D1 draft recovery boundaries', () => {
  it('does not POST when the original input id cannot be persisted', async () => {
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key.startsWith('sidera.chat-pending.v1:')) {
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

  it('does not POST until the exact visible draft generation is persisted', async () => {
    api.submitInput.mockImplementation(async (_chatId: string, input: { inputId: string }) => ({
      inputId: input.inputId,
      chatId: chatValue.chatId,
      status: 'accepted'
    }));
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key.startsWith('sidera.chat-draft.v1:')) {
        throw new DOMException('denied', 'SecurityError');
      }
      return original.call(this, key, value);
    });
    const user = userEvent.setup();
    renderWorkspace();
    await user.type(screen.getByLabelText('给 恢复角色 发消息'), '不能丢的草稿');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    expect(api.submitInput).not.toHaveBeenCalled();
    expect(screen.getByText(/本页未能保存当前草稿/)).toBeVisible();
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('不能丢的草稿');
    expect(screen.getByText(/草稿尚未保存到本页/)).toBeVisible();
    expect(getPendingSubmission(chatValue.chatId)).toBeNull();

    vi.restoreAllMocks();
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(api.submitInput).toHaveBeenCalledTimes(1));
  });

  it('keeps a persisted draft visible after an explicit rejection', async () => {
    api.submitInput.mockImplementation(async (_chatId: string, input: { inputId: string }) => ({
      inputId: input.inputId,
      chatId: chatValue.chatId,
      status: 'rejected',
      reasonCode: 'project_ref_unavailable'
    }));
    const user = userEvent.setup();
    renderWorkspace();
    await user.type(screen.getByLabelText('给 恢复角色 发消息'), '被拒绝但保留');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(screen.getByText(/消息未受理/)).toBeVisible());
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('被拒绝但保留');
    expect(getPendingSubmission(chatValue.chatId)).toBeNull();
    expect(loadChatDraft(chatValue.chatId).text).toBe('被拒绝但保留');
    expect(
      window.sessionStorage.getItem(`sidera.chat-draft.v1:${chatValue.chatId}`)
    ).toContain('被拒绝但保留');
  });

  it('keeps text and staged attachments after a pre-admission image rejection', async () => {
    const { ApiError } = await import('../src/shared/api/client.js');
    const attachment = {
      clientUploadId: 'rejected-image-id',
      filename: 'image.png',
      contentType: 'image/png',
      sizeBytes: 3,
      attachmentId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      sha256: 'c'.repeat(64),
      status: 'ready' as const
    };
    updateChatDraft(chatValue.chatId, 'keep this text', [], 0, [attachment]);
    api.submitInput.mockRejectedValue(
      new ApiError(400, 'attachment_image_unsupported', 'The selected model does not support images.')
    );
    const user = userEvent.setup();
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(screen.getByText(/未发送：/)).toBeVisible());
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('keep this text');
    expect(loadChatDraft(chatValue.chatId).attachments).toEqual([attachment]);
    expect(screen.getByText('image.png')).toBeVisible();
    expect(getPendingSubmission(chatValue.chatId)).toBeNull();
  });

  it('keeps the pending identity when the reconciliation DTO has no valid status', async () => {
    setPendingSubmission(chatValue.chatId, {
      inputId: 'statusless-input',
      snapshot: 'text',
      phase: 'unknown',
      draftRevision: loadChatDraft(chatValue.chatId).revision
    });
    api.getInput.mockResolvedValue({
      inputId: 'statusless-input',
      chatId: chatValue.chatId,
      kind: 'message',
      text: 'text',
      queueOrder: 1,
      revision: 1,
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-21T00:00:00.000Z'
    });
    const user = userEvent.setup();
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() => expect(screen.getByText(/状态不完整/)).toBeVisible());
    expect(getPendingSubmission(chatValue.chatId)?.inputId).toBe('statusless-input');
  });

  it('keeps the pending identity when the stored input status is unknown', async () => {
    setPendingSubmission(chatValue.chatId, {
      inputId: 'unknown-status-input',
      snapshot: 'text',
      phase: 'unknown',
      draftRevision: loadChatDraft(chatValue.chatId).revision
    });
    api.getInput.mockResolvedValue({
      inputId: 'unknown-status-input',
      chatId: chatValue.chatId,
      kind: 'message',
      text: 'text',
      status: 'unknown',
      queueOrder: 1,
      revision: 1,
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-21T00:00:00.000Z'
    });
    const user = userEvent.setup();
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() => expect(screen.getByText(/结果仍未确认/)).toBeVisible());
    expect(getPendingSubmission(chatValue.chatId)?.inputId).toBe('unknown-status-input');
  });

  it('keeps the pending identity for a generic 404 and settles only structured input_not_found', async () => {
    const { ApiError } = await import('../src/shared/api/client.js');
    setPendingSubmission(chatValue.chatId, {
      inputId: 'generic-404',
      snapshot: 'text',
      phase: 'unknown',
      draftRevision: loadChatDraft(chatValue.chatId).revision
    });
    api.getInput.mockRejectedValue(new ApiError(404, 'http_404', 'not found'));
    let user = userEvent.setup();
    const first = renderWorkspace();
    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() => expect(screen.getByText(/核对原提交失败/)).toBeVisible());
    expect(getPendingSubmission(chatValue.chatId)?.inputId).toBe('generic-404');
    cleanup();
    first.unmount();

    api.getInput.mockRejectedValue(
      new ApiError(404, 'input_not_found', 'The input was not found.')
    );
    user = userEvent.setup();
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() => expect(screen.getByText(/原提交未找到/)).toBeVisible());
    expect(getPendingSubmission(chatValue.chatId)).toBeNull();
  });

  it('clears the submitted draft only for an accepted DTO and keeps it for rejected', async () => {
    const input = {
      inputId: 'accepted-input',
      chatId: chatValue.chatId,
      kind: 'message',
      text: 'submitted text',
      status: 'succeeded',
      queueOrder: 1,
      revision: 2,
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-21T00:00:00.000Z'
    };
    const stored = updateChatDraft(chatValue.chatId, 'submitted text');
    setPendingSubmission(chatValue.chatId, {
      inputId: 'accepted-input',
      snapshot: 'submitted text',
      phase: 'unknown',
      draftRevision: stored.revision,
      draftEditId: stored.editId
    });
    api.getInput.mockResolvedValue(input);
    let user = userEvent.setup();
    renderWorkspace();
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('submitted text');
    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() => expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue(''));
    expect(getPendingSubmission(chatValue.chatId)).toBeNull();
    cleanup();

    const rejectedDraft = updateChatDraft(chatValue.chatId, 'rejected text');
    setPendingSubmission(chatValue.chatId, {
      inputId: 'rejected-input',
      snapshot: 'rejected text',
      phase: 'unknown',
      draftRevision: rejectedDraft.revision
    });
    api.getInput.mockResolvedValue({
      ...input,
      inputId: 'rejected-input',
      status: 'rejected'
    });
    user = userEvent.setup();
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() => expect(screen.getByText(/原提交已核对/)).toBeVisible());
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('rejected text');
    expect(getPendingSubmission(chatValue.chatId)).toBeNull();
  });

  it('keeps identity after a settlement remove failure and can retry by original id', async () => {
    api.submitInput.mockImplementation(async (_chatId: string, input: { inputId: string }) => ({
      inputId: input.inputId,
      chatId: chatValue.chatId,
      status: 'accepted'
    }));
    const user = userEvent.setup();
    renderWorkspace();
    await user.type(screen.getByLabelText('给 恢复角色 发消息'), 'accepted but not settled');
    const original = Storage.prototype.removeItem;
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (
      this: Storage,
      key: string
    ) {
      if (key.startsWith('sidera.chat-pending.v1:')) {
        throw new DOMException('denied', 'SecurityError');
      }
      return original.call(this, key);
    });
    expect(getPendingSubmission(chatValue.chatId)).toBeNull();
    expect(screen.queryByText(/原提交仍在处理中/)).toBeNull();
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    expect(api.submitInput).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByText(/未能移除原提交身份/)).toBeVisible());
    const pending = getPendingSubmission(chatValue.chatId);
    expect(pending).not.toBeNull();
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('');

    vi.restoreAllMocks();
    markPendingSubmissionUnknown(chatValue.chatId, pending!.inputId);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '核对原提交' })).toBeVisible()
    );
    api.getInput.mockResolvedValue({
      inputId: pending!.inputId,
      chatId: chatValue.chatId,
      kind: 'message',
      text: 'accepted but not settled',
      status: 'succeeded',
      queueOrder: 1,
      revision: 2,
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-21T00:00:00.000Z'
    });
    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() => expect(getPendingSubmission(chatValue.chatId)).toBeNull());
  });

  it('sends the ordered project selection with the current draft generation', async () => {
    api.submitInput.mockImplementation(async (_chatId: string, input: {
      inputId: string;
      text: string;
      projectRefs?: readonly unknown[];
    }) => ({
      inputId: input.inputId,
      chatId: chatValue.chatId,
      status: 'accepted'
    }));
    const user = userEvent.setup();
    data.chat = { ...chatValue, directory: '/repo' };
    renderWorkspace(data.chat);
    await user.click(screen.getByRole('button', { name: '添加附件或引用' }));
    await user.click(screen.getByRole('menuitem', { name: /引用工作区文件/ }));
    await user.type(screen.getByLabelText('项目相对路径'), 'src/app.ts');
    await user.type(screen.getByLabelText('起始行（可选）'), '2');
    await user.type(screen.getByLabelText('结束行（可选）'), '4');
    await user.click(screen.getByRole('button', { name: '添加引用' }));
    await user.type(screen.getByLabelText('给 恢复角色 发消息'), '解释选段');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(api.submitInput).toHaveBeenCalledTimes(1));
    expect(api.submitInput).toHaveBeenCalledWith(
      chatValue.chatId,
      expect.objectContaining({
        text: '解释选段',
        projectRefs: [{ relativePath: 'src/app.ts', lineStart: 2, lineEnd: 4 }]
      })
    );
    await waitFor(() => expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue(''));
    expect(loadChatDraft(chatValue.chatId).projectRefs).toEqual([]);
  });

  it('keeps the original pending identity when reconciliation races an in-flight read', async () => {
    const { ApiError } = await import('../src/shared/api/client.js');
    const { setPendingSubmission: setPending } = await import(
      '../src/features/chat/pendingSubmissions.js'
    );
    setPending(chatValue.chatId, {
      inputId: 'in-flight-input',
      snapshot: '读取中',
      phase: 'unknown',
      draftRevision: loadChatDraft(chatValue.chatId).revision
    });
    api.getInput.mockRejectedValue(
      new ApiError(409, 'input_in_flight', 'The input is still being prepared.')
    );
    const user = userEvent.setup();
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() =>
      expect(screen.getByText(/原提交仍在读取项目选段；请稍后再次核对/)).toBeVisible()
    );
    expect(getPendingSubmission(chatValue.chatId)).toMatchObject({
      inputId: 'in-flight-input',
      phase: 'unknown'
    });
  });

  it('treats a definitive validation rejection as not sent and keeps the draft editable', async () => {
    const { ApiError } = await import('../src/shared/api/client.js');
    api.submitInput.mockRejectedValue(
      new ApiError(400, 'prompt_too_large', 'The message plus selected project text is too large.')
    );
    const user = userEvent.setup();
    renderWorkspace();
    await user.type(screen.getByLabelText('给 恢复角色 发消息'), '需要缩短的正文');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(screen.getByText(/未发送：正文加所选项目文本超过模型输入上限/)).toBeVisible());
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('需要缩短的正文');
    expect(getPendingSubmission(chatValue.chatId)).toBeNull();
    expect(screen.queryByText(/上次发送结果未确认/)).toBeNull();
  });

  it('keeps a later edit that failed to persist when the original ACK arrives', async () => {
    let resolveSubmit: (() => void) | undefined;
    api.submitInput.mockImplementation(
      async (_chatId: string, input: { inputId: string }) =>
        await new Promise((resolve) => {
          resolveSubmit = () =>
            resolve({ inputId: input.inputId, chatId: chatValue.chatId, status: 'accepted' });
        })
    );
    const user = userEvent.setup();
    renderWorkspace();
    await user.type(screen.getByLabelText('给 恢复角色 发消息'), 'original text');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(resolveSubmit).toBeDefined());

    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key.startsWith('sidera.chat-draft.v1:')) {
        throw new DOMException('denied', 'SecurityError');
      }
      return original.call(this, key, value);
    });
    await user.type(screen.getByLabelText('给 恢复角色 发消息'), ' later edit');
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('original text later edit');
    resolveSubmit!();
    await waitFor(() => expect(screen.getByText(/未能保存当前草稿/)).toBeVisible());
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('original text later edit');
    expect(getPendingSubmission(chatValue.chatId)).toMatchObject({ phase: 'unknown' });

    vi.restoreAllMocks();
    api.getInput.mockResolvedValue({
      inputId: getPendingSubmission(chatValue.chatId)!.inputId,
      chatId: chatValue.chatId,
      kind: 'message',
      text: 'original text',
      status: 'succeeded',
      queueOrder: 1,
      revision: 2,
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-21T00:00:00.000Z'
    });
    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() => expect(getPendingSubmission(chatValue.chatId)).toBeNull());
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('original text later edit');
    expect(
      JSON.parse(
        window.sessionStorage.getItem(`sidera.chat-draft.v1:${chatValue.chatId}`) ?? '{}'
      ).text
    ).toBe('original text later edit');
  });

  it('keeps a newer draft when a directory command is accepted across remount', async () => {
    let resolveSubmit: (() => void) | undefined;
    api.submitInput.mockImplementation(
      async (_chatId: string, input: { inputId: string }) =>
        await new Promise((resolve) => {
          resolveSubmit = () =>
            resolve({ inputId: input.inputId, chatId: chatValue.chatId, status: 'accepted' });
        })
    );
    const user = userEvent.setup();
    renderWorkspace();
    const box = screen.getByLabelText('给 恢复角色 发消息');
    await user.type(box, '/cd ../next');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(resolveSubmit).toBeDefined());
    await user.type(box, ' newer draft');
    expect(box).toHaveValue('/cd ../next newer draft');
    resolveSubmit!();
    await waitFor(() => expect(getPendingSubmission(chatValue.chatId)).toBeNull());
    cleanup();

    renderWorkspace();
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue(
      '/cd ../next newer draft'
    );
    expect(getPendingSubmission(chatValue.chatId)).toBeNull();
  });

  it('requests authorized roots on /cd, filters locally, and selects a draft without POSTing', async () => {
    api.getDirectorySuggestions.mockResolvedValue({
      chatId: chatValue.chatId,
      scope: 'authorized-roots',
      suggestions: [
        { path: '/synthetic/team-root', label: 'team-root' },
        { path: '/synthetic/team root with space', label: 'team root with space' }
      ],
      truncated: false
    });
    const user = userEvent.setup();
    renderWorkspace();
    const box = screen.getByLabelText('给 恢复角色 发消息');
    await user.type(box, '/cd');
    await waitFor(() => expect(api.getDirectorySuggestions).toHaveBeenCalledTimes(1));
    await user.type(box, ' /synthetic/team');
    expect(api.getDirectorySuggestions).toHaveBeenCalledTimes(1);
    const option = await screen.findByRole('option', { name: /team root with space/ });
    await user.click(option);
    expect(box).toHaveValue('/cd "/synthetic/team root with space"');
    expect(api.submitInput).not.toHaveBeenCalled();
    expect(box).toHaveFocus();
  });

  it('does not reopen a suggestion menu from a response after the chat directory changes', async () => {
    let resolveSuggestions!: (value: {
      chatId: string;
      scope: 'authorized-roots';
      suggestions: readonly { path: string; label: string }[];
      truncated: boolean;
    }) => void;
    api.getDirectorySuggestions.mockReturnValue(
      new Promise((resolve) => {
        resolveSuggestions = resolve;
      })
    );
    const user = userEvent.setup();
    const view = renderWorkspace();
    const box = screen.getByLabelText('给 恢复角色 发消息');
    await user.type(box, '/cd');
    await waitFor(() => expect(api.getDirectorySuggestions).toHaveBeenCalledTimes(1));
    const nextChat = { ...chatValue, directory: '/authorized/new-cwd' };
    data.chat = nextChat;
    view.rerender(workspaceElement(nextChat));
    resolveSuggestions({
      chatId: chatValue.chatId,
      scope: 'authorized-roots',
      suggestions: [{ path: '/synthetic/late-root', label: 'late-root' }],
      truncated: false
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole('option', { name: /late-root/ })).toBeNull();
    expect(box).toHaveValue('/cd');
  });

  it('does not POST a directory command with only an attachment', async () => {
    updateChatDraft(chatValue.chatId, '/cd ../next', [], 0, [
      {
        clientUploadId: 'attachment-only',
        filename: 'note.txt',
        contentType: 'text/plain',
        sizeBytes: 4,
        status: 'ready' as const
      }
    ]);
    renderWorkspace();
    expect(screen.getByText(/目录命令不能附带项目引用或附件/)).toBeVisible();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
    fireEvent.keyDown(screen.getByLabelText('给 恢复角色 发消息'), {
      key: 'Enter',
      code: 'Enter'
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(api.submitInput).not.toHaveBeenCalled();
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('/cd ../next');
  });

  it('restores the submitted snapshot when the exact draft key is truly absent', async () => {
    const { ApiError } = await import('../src/shared/api/client.js');
    const chat = { ...chatValue, chatId: 'snapshot-only-missing' } as ChatSummary;
    setPendingSubmission(chat.chatId, {
      inputId: 'snapshot-only',
      snapshot: 'only submitted text',
      phase: 'unknown',
      draftRevision: 5,
      projectRefs: [{ relativePath: 'src/app.ts', lineStart: 1, lineEnd: 2 }],
      draftAttachments: [
        {
          clientUploadId: 'restored-upload',
          filename: 'restored.txt',
          contentType: 'text/plain; charset=utf-8',
          sizeBytes: 4,
          attachmentId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
          status: 'ready'
        }
      ]
    });
    api.getInput.mockRejectedValue(
      new ApiError(404, 'input_not_found', 'The input was not found.')
    );
    const user = userEvent.setup();
    renderWorkspace(chat);
    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() => expect(screen.getByText(/原提交未找到/)).toBeVisible());
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('only submitted text');
    expect(screen.getByText('src/app.ts:1-2')).toBeVisible();
    expect(screen.getByText('restored.txt')).toBeVisible();
    expect(getPendingSubmission(chat.chatId)).toBeNull();
  });

  it('does not restore the submitted snapshot over a real later empty edit', async () => {
    const { ApiError } = await import('../src/shared/api/client.js');
    updateChatDraft(chatValue.chatId, 'old submitted text');
    const submitted = loadChatDraft(chatValue.chatId);
    setPendingSubmission(chatValue.chatId, {
      inputId: 'empty-later',
      snapshot: 'old submitted text',
      phase: 'unknown',
      draftRevision: submitted.revision
    });
    updateChatDraft(chatValue.chatId, '');
    api.getInput.mockRejectedValue(
      new ApiError(404, 'input_not_found', 'The input was not found.')
    );
    const user = userEvent.setup();
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() => expect(screen.getByText(/原提交未找到/)).toBeVisible());
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('');
    expect(getPendingSubmission(chatValue.chatId)).toBeNull();
  });

  it('ignores a late GET from a remount before it can clear a newer same-text submission', async () => {
    let resolveOld: ((value: unknown) => void) | undefined;
    api.getInput.mockImplementation(
      async () =>
        await new Promise((resolve) => {
          resolveOld = resolve;
        })
    );
    updateChatDraft(chatValue.chatId, 'same text version');
    const draft = loadChatDraft(chatValue.chatId);
    setPendingSubmission(chatValue.chatId, {
      inputId: 'old-get',
      snapshot: 'same text version',
      phase: 'unknown',
      draftRevision: draft.revision
    });
    const user = userEvent.setup();
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() => expect(resolveOld).toBeDefined());
    cleanup();
    expect(settlePendingSubmission(chatValue.chatId, 'old-get')).toBe(true);
    setPendingSubmission(chatValue.chatId, {
      inputId: 'new-submit',
      snapshot: 'same text version',
      phase: 'unknown',
      draftRevision: draft.revision
    });
    resolveOld!({
      inputId: 'old-get',
      chatId: chatValue.chatId,
      kind: 'message',
      text: 'same text version',
      status: 'succeeded',
      queueOrder: 1,
      revision: 2,
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-21T00:00:00.000Z'
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(loadChatDraft(chatValue.chatId).text).toBe('same text version');
    expect(getPendingSubmission(chatValue.chatId)?.inputId).toBe('new-submit');
  });

  it('allows saving an empty body when the pending input already has project refs', async () => {
    data.inputs = [
      {
        inputId: 'pending-refs',
        chatId: chatValue.chatId,
        kind: 'message',
        text: 'with refs',
        status: 'pending',
        queueOrder: 1,
        revision: 1,
        projectRefs: [
          {
            relativePath: 'src/app.ts',
            lineStart: 1,
            lineEnd: 2,
            bytes: 12,
            sha256: 'b'.repeat(64)
          }
        ],
        createdAt: '2026-11-21T00:00:00.000Z',
        updatedAt: '2026-11-21T00:00:00.000Z'
      }
    ];
    api.editInput.mockResolvedValue({ ...data.inputs[0], text: '', revision: 2 });
    const user = userEvent.setup();
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '编辑' }));
    await user.clear(screen.getByLabelText('编辑排队中的消息'));
    const save = screen.getByRole('button', { name: '保存' });
    expect(save).toBeEnabled();
    await user.click(save);
    await waitFor(() =>
      expect(api.editInput).toHaveBeenCalledWith(chatValue.chatId, 'pending-refs', {
        expectedRevision: 1,
        text: ''
      })
    );
  });

  it('does not overwrite a stored newer draft when only the draft read is denied', async () => {
    const { ApiError } = await import('../src/shared/api/client.js');
    const chat = { ...chatValue, chatId: 'read-denied-final' } as ChatSummary;
    const draftStorageKey = `sidera.chat-draft.v1:${chat.chatId}`;
    const refs = [{ relativePath: 'new.ts', lineStart: 1, lineEnd: 2 }];
    window.sessionStorage.setItem(
      draftStorageKey,
      JSON.stringify({ text: 'newer stored text', revision: 9, projectRefs: refs })
    );
    setPendingSubmission(chat.chatId, {
      inputId: 'read-denied-id',
      snapshot: 'old snapshot',
      phase: 'unknown',
      draftRevision: 9
    });
    api.getInput.mockRejectedValue(
      new ApiError(404, 'input_not_found', 'The input was not found.')
    );
    const original = Storage.prototype.getItem;
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (
      this: Storage,
      key: string
    ) {
      if (key === draftStorageKey) {
        throw new DOMException('denied', 'SecurityError');
      }
      return original.call(this, key);
    });
    const user = userEvent.setup();
    renderWorkspace(chat);
    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() => expect(screen.getByText(/无法确认.*草稿/)).toBeVisible());
    expect(getPendingSubmission(chat.chatId)?.inputId).toBe('read-denied-id');
    vi.restoreAllMocks();
    expect(JSON.parse(window.sessionStorage.getItem(draftStorageKey) ?? '{}').text).toBe(
      'newer stored text'
    );
    expect(JSON.parse(window.sessionStorage.getItem(draftStorageKey) ?? '{}').projectRefs).toEqual(
      refs
    );
  });

  it('prefers a smaller-revision live edit over restoring a missing-key snapshot', async () => {
    const { ApiError } = await import('../src/shared/api/client.js');
    const chat = { ...chatValue, chatId: 'missing-key-edit' } as ChatSummary;
    setPendingSubmission(chat.chatId, {
      inputId: 'missing-key-id',
      snapshot: 'old snapshot',
      phase: 'unknown',
      draftRevision: 5
    });
    api.getInput.mockRejectedValue(
      new ApiError(404, 'input_not_found', 'The input was not found.')
    );
    const user = userEvent.setup();
    renderWorkspace(chat);
    fireEvent.change(screen.getByLabelText('给 恢复角色 发消息'), {
      target: { value: 'smaller live edit' }
    });
    expect(loadChatDraft(chat.chatId).revision).toBeGreaterThan(5);
    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() => expect(getPendingSubmission(chat.chatId)).toBeNull());
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('smaller live edit');
    expect(loadChatDraft(chat.chatId).text).toBe('smaller live edit');
  });

  it('restores a snapshot only when the exact draft key is truly absent', async () => {
    const { ApiError } = await import('../src/shared/api/client.js');
    const chat = { ...chatValue, chatId: 'true-missing-draft' } as ChatSummary;
    setPendingSubmission(chat.chatId, {
      inputId: 'true-missing-id',
      snapshot: 'only snapshot',
      phase: 'unknown',
      draftRevision: 5,
      projectRefs: [{ relativePath: 'only.ts', lineStart: 2, lineEnd: 3 }]
    });
    api.getInput.mockRejectedValue(
      new ApiError(404, 'input_not_found', 'The input was not found.')
    );
    const user = userEvent.setup();
    renderWorkspace(chat);
    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() => expect(getPendingSubmission(chat.chatId)).toBeNull());
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('only snapshot');
    expect(screen.getByText('only.ts:2-3')).toBeVisible();
  });

  it('keeps the unsaved warning after A to B and back to A', async () => {
    const chatB = { ...chatValue, chatId: 'chat-b-final', title: '草稿恢复 B' } as ChatSummary;
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key.startsWith('sidera.chat-draft.v1:')) {
        throw new DOMException('denied', 'SecurityError');
      }
      return original.call(this, key, value);
    });
    const user = userEvent.setup();
    const first = renderWorkspace(chatValue);
    await user.type(screen.getByLabelText('给 恢复角色 发消息'), 'A unsaved');
    expect(screen.getByText(/草稿尚未保存到本页/)).toBeVisible();
    first.unmount();
    const second = renderWorkspace(chatB);
    expect(screen.queryByText(/草稿尚未保存到本页/)).toBeNull();
    second.unmount();
    renderWorkspace(chatValue);
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('A unsaved');
    expect(screen.getByText(/草稿尚未保存到本页/)).toBeVisible();
  });

  it('keeps an accepted missing-draft chat empty instead of restoring the sent snapshot', async () => {
    const chat = { ...chatValue, chatId: 'accepted-missing-final' } as ChatSummary;
    setPendingSubmission(chat.chatId, {
      inputId: 'accepted-missing-id',
      snapshot: 'old snapshot',
      phase: 'unknown',
      draftRevision: 7,
      projectRefs: [{ relativePath: 'old.txt' }]
    });
    api.getInput.mockResolvedValue({
      inputId: 'accepted-missing-id',
      chatId: chat.chatId,
      kind: 'message',
      text: 'old snapshot',
      status: 'succeeded',
      queueOrder: 1,
      revision: 2,
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-21T00:00:00.000Z'
    });
    const user = userEvent.setup();
    renderWorkspace(chat);
    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() => expect(getPendingSubmission(chat.chatId)).toBeNull());
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('');
    expect(window.sessionStorage.getItem(`sidera.chat-draft.v1:${chat.chatId}`)).toBeNull();
    expect(screen.getByText(/原提交已核对/)).toBeVisible();
  });

  it('keeps a re-typed same-text live edit when its reset revision collides', async () => {
    const chat = { ...chatValue, chatId: 'accepted-missing-live-same' } as ChatSummary;
    setPendingSubmission(chat.chatId, {
      inputId: 'same-text-id',
      snapshot: 'old snapshot',
      phase: 'unknown',
      draftRevision: 1
    });
    api.getInput.mockResolvedValue({
      inputId: 'same-text-id',
      chatId: chat.chatId,
      kind: 'message',
      text: 'old snapshot',
      status: 'succeeded',
      queueOrder: 1,
      revision: 2,
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-21T00:00:00.000Z'
    });
    const user = userEvent.setup();
    renderWorkspace(chat);
    fireEvent.change(screen.getByLabelText('给 恢复角色 发消息'), {
      target: { value: 'old snapshot' }
    });
    expect(loadChatDraft(chat.chatId)).toMatchObject({
      text: 'old snapshot',
      revision: 2
    });
    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() => expect(getPendingSubmission(chat.chatId)).toBeNull());
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('old snapshot');
    expect(loadChatDraft(chat.chatId).text).toBe('old snapshot');
    expect(
      JSON.parse(
        window.sessionStorage.getItem(`sidera.chat-draft.v1:${chat.chatId}`) ?? '{}'
      )
    ).toMatchObject({ text: 'old snapshot', revision: 2 });
  });

  it('keeps a same-text live edit when storage recovery reveals an old pending id', async () => {
    const chat = { ...chatValue, chatId: 'recovery-invisible-pending' } as ChatSummary;
    window.sessionStorage.setItem(
      `sidera.chat-pending.v1:${chat.chatId}`,
      JSON.stringify({
        inputId: 'hidden-pending',
        snapshot: 'same text',
        phase: 'unknown',
        draftRevision: 1
      })
    );
    const getter = vi
      .spyOn(window, 'sessionStorage', 'get')
      .mockImplementation(() => {
        throw new DOMException('denied', 'SecurityError');
      });
    renderWorkspace(chat);
    fireEvent.change(screen.getByLabelText('给 恢复角色 发消息'), {
      target: { value: 'same text' }
    });
    expect(screen.getByText(/草稿尚未保存到本页/)).toBeVisible();
    getter.mockRestore();
    cleanup();
    api.getInput.mockResolvedValue({
      inputId: 'hidden-pending',
      chatId: chat.chatId,
      kind: 'message',
      text: 'same text',
      status: 'succeeded',
      queueOrder: 1,
      revision: 2,
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-21T00:00:00.000Z'
    });
    const user = userEvent.setup();
    renderWorkspace(chat);
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('same text');
    expect(screen.getByText(/草稿尚未保存到本页/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() => expect(getPendingSubmission(chat.chatId)).toBeNull());
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('same text');
    expect(loadChatDraft(chat.chatId).text).toBe('same text');
    expect(loadChatDraft(chat.chatId).editId).toEqual(expect.any(String));
    expect(api.submitInput).not.toHaveBeenCalled();
  });

  it('clears a refreshed accepted draft when the persisted edit identities match', async () => {
    let resolveSubmit: (() => void) | undefined;
    api.submitInput.mockImplementation(
      async (_chatId: string, input: { inputId: string }) =>
        await new Promise((resolve) => {
          resolveSubmit = () =>
            resolve({ inputId: input.inputId, chatId: chatValue.chatId, status: 'accepted' });
        })
    );
    const user = userEvent.setup();
    renderWorkspace();
    await user.type(screen.getByLabelText('给 恢复角色 发消息'), 'refreshed accepted');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(resolveSubmit).toBeDefined());
    const pending = getPendingSubmission(chatValue.chatId)!;
    cleanup();

    markPendingSubmissionUnknown(chatValue.chatId, pending.inputId);
    api.getInput.mockResolvedValue({
      inputId: pending.inputId,
      chatId: chatValue.chatId,
      kind: 'message',
      text: 'refreshed accepted',
      status: 'succeeded',
      queueOrder: 1,
      revision: 2,
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-21T00:00:00.000Z'
    });
    const refreshedUser = userEvent.setup();
    renderWorkspace();
    await refreshedUser.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() => expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue(''));
    expect(getPendingSubmission(chatValue.chatId)).toBeNull();
  });

  it('keeps the legacy no-identity equality path for already stored records', async () => {
    const chat = { ...chatValue, chatId: 'legacy-no-identity' } as ChatSummary;
    window.sessionStorage.setItem(
      `sidera.chat-draft.v1:${chat.chatId}`,
      JSON.stringify({ text: 'legacy text', revision: 3, projectRefs: [] })
    );
    window.sessionStorage.setItem(
      `sidera.chat-pending.v1:${chat.chatId}`,
      JSON.stringify({
        inputId: 'legacy-id',
        snapshot: 'legacy text',
        phase: 'unknown',
        draftRevision: 3
      })
    );
    api.getInput.mockResolvedValue({
      inputId: 'legacy-id',
      chatId: chat.chatId,
      kind: 'message',
      text: 'legacy text',
      status: 'succeeded',
      queueOrder: 1,
      revision: 2,
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-21T00:00:00.000Z'
    });
    const user = userEvent.setup();
    renderWorkspace(chat);
    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() => expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue(''));
    expect(getPendingSubmission(chat.chatId)).toBeNull();
  });

  it('submits a valid /cd as directory_command and keeps prose with /cd as a message', async () => {
    api.submitInput.mockImplementation(
      async (
        _chatId: string,
        input: { inputId: string; kind: 'message' | 'directory_command' }
      ) => ({
        inputId: input.inputId,
        chatId: chatValue.chatId,
        status: 'accepted'
      })
    );
    const user = userEvent.setup();
    renderWorkspace();
    const box = screen.getByLabelText('给 恢复角色 发消息');
    await user.type(box, '/cd ../next');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(api.submitInput).toHaveBeenCalledTimes(1));
    expect(api.submitInput.mock.calls[0]?.[0]).toBe(chatValue.chatId);
    expect(api.submitInput.mock.calls[0]?.[1]).toMatchObject({
      kind: 'directory_command',
      text: '/cd ../next'
    });
    expect(api.submitInput.mock.calls[0]?.[1]).not.toHaveProperty('projectRefs');
    expect(api.submitInput.mock.calls[0]?.[1]).not.toHaveProperty('attachmentIds');
    await waitFor(() =>
      expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('')
    );

    await user.type(box, 'please keep /cd in this sentence');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(api.submitInput).toHaveBeenCalledTimes(2));
    expect(api.submitInput.mock.calls[1]?.[1]).toMatchObject({
      kind: 'message',
      text: 'please keep /cd in this sentence'
    });
  });

  it('keeps bare or malformed /cd intent in the draft without POSTing', async () => {
    const user = userEvent.setup();
    renderWorkspace();
    const box = screen.getByLabelText('给 恢复角色 发消息');
    await user.type(box, '/cd');
    expect(screen.getByText(/请填写一个目录路径/)).toBeVisible();
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(api.submitInput).not.toHaveBeenCalled();
    expect(box).toHaveValue('/cd');

    await user.clear(box);
    await user.type(box, '/cd two words');
    expect(screen.getByText(/含空格的路径需要整段加引号/)).toBeVisible();
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(api.submitInput).not.toHaveBeenCalled();
    expect(box).toHaveValue('/cd two words');
  });

  it('does not send /cd with an attachment or project reference by discarding it', async () => {
    updateChatDraft(
      chatValue.chatId,
      '/cd ../next',
      [{ relativePath: 'README.md' }],
      0,
      []
    );
    const user = userEvent.setup();
    renderWorkspace();
    expect(screen.getByText(/目录命令不能附带项目引用或附件/)).toBeVisible();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
    fireEvent.keyDown(screen.getByLabelText('给 恢复角色 发消息'), {
      key: 'Enter',
      code: 'Enter'
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(api.submitInput).not.toHaveBeenCalled();
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('/cd ../next');
  });

  it('renders directory command queued, applied, rejected and unresolved status truthfully', () => {
    const base = {
      inputId: 'directory-status',
      chatId: chatValue.chatId,
      kind: 'directory_command' as const,
      text: '/cd ../next',
      queueOrder: 1,
      revision: 2,
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-21T00:00:00.000Z'
    };
    for (const [status, label] of [
      ['pending', '目录切换排队中'],
      ['succeeded', '目录已切换'],
      ['rejected', '目录未切换'],
      ['unknown', '目录切换结果未确认']
    ] as const) {
      data.inputs = [{ ...base, status }];
      renderWorkspace();
      if (status === 'succeeded') {
        expect(screen.getByText(/工作区已切换至/)).toBeVisible();
      } else {
        expect(screen.getByText(label)).toBeVisible();
      }
      cleanup();
    }
    data.inputs = [];
  });

  it('keeps the old authoritative directory for rejected and unknown commands', () => {
    data.chat = { ...chatValue, directory: '/authorized/old-project' };
    data.inputs = [
      {
        inputId: 'rejected-directory',
        chatId: chatValue.chatId,
        kind: 'directory_command',
        text: '/cd ../next',
        status: 'rejected',
        reasonCode: 'directory_not_authorized',
        queueOrder: 1,
        revision: 2,
        createdAt: '2026-11-21T00:00:00.000Z',
        updatedAt: '2026-11-21T00:00:00.000Z'
      }
    ];
    const first = renderWorkspace();
    expect(screen.getByText('当前目录：/authorized/old-project')).toBeVisible();
    expect(screen.getByText('目录未切换')).toBeVisible();
    expect(screen.queryByText(/当前目录：\.\.\/next/)).toBeNull();
    cleanup();

    data.inputs = [
      {
        ...data.inputs[0]!,
        inputId: 'unknown-directory',
        status: 'unknown',
        reasonCode: 'session_move_unconfirmed'
      }
    ];
    renderWorkspace();
    expect(screen.getByText('当前目录：/authorized/old-project')).toBeVisible();
    expect(screen.getByText('目录切换结果未确认')).toBeVisible();
    data.inputs = [];
  });

  it('shows the authoritative chat directory rather than a submitted command path', () => {
    const mutable = chatValue as { directory?: string };
    const previous = mutable.directory;
    mutable.directory = '/authorized/current-project';
    try {
      renderWorkspace();
      expect(
        screen.getByText('当前目录：/authorized/current-project')
      ).toBeVisible();
      expect(screen.queryByText('/authorized/submitted-target')).toBeNull();
    } finally {
      mutable.directory = previous;
    }
  });

  it('keeps a directory command by original input id when its POST is uncertain', async () => {
    api.submitInput.mockRejectedValue(new Error('network lost'));
    const user = userEvent.setup();
    renderWorkspace();
    await user.type(
      screen.getByLabelText('给 恢复角色 发消息'),
      '/cd ../next'
    );
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(getPendingSubmission(chatValue.chatId)).not.toBeNull());
    expect(api.submitInput).toHaveBeenCalledTimes(1);
    const pending = getPendingSubmission(chatValue.chatId)!;
    expect(pending.snapshot).toBe('/cd ../next');
    expect(pending.phase).toBe('unknown');

    api.getInput.mockResolvedValue({
      inputId: pending.inputId,
      chatId: chatValue.chatId,
      kind: 'directory_command',
      text: '/cd ../next',
      status: 'unknown',
      queueOrder: 1,
      revision: 2,
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-21T00:00:00.000Z'
    });
    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() =>
      expect(screen.getByText(/原目录命令已找到但切换结果仍未确认/)).toBeVisible()
    );
    expect(api.getInput).toHaveBeenCalledWith(
      chatValue.chatId,
      pending.inputId
    );
    expect(api.submitInput).toHaveBeenCalledTimes(1);
    expect(getPendingSubmission(chatValue.chatId)?.inputId).toBe(pending.inputId);

    cleanup();
    renderWorkspace();
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue(
      '/cd ../next'
    );
    expect(
      screen.getByRole('button', { name: '核对原提交' })
    ).toBeVisible();
    expect(api.submitInput).toHaveBeenCalledTimes(1);
  });

  it('uses the authoritative input kind when rechecking a legacy ordinary message', async () => {
    const stored = updateChatDraft(chatValue.chatId, '/cd\t../next');
    setPendingSubmission(chatValue.chatId, {
      inputId: 'legacy-message',
      snapshot: '/cd\t../next',
      phase: 'unknown',
      draftRevision: stored.revision,
      draftEditId: stored.editId
    });
    api.getInput.mockResolvedValue({
      inputId: 'legacy-message',
      chatId: chatValue.chatId,
      kind: 'message',
      text: '/cd\t../next',
      status: 'succeeded',
      queueOrder: 1,
      revision: 3,
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-21T00:00:00.000Z'
    });
    const user = userEvent.setup();
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() => expect(screen.getByText('原提交已核对：已完成。')).toBeVisible());
    expect(screen.queryByText(/原目录命令/)).toBeNull();
  });

  it('refetches project authorization when the authoritative chat directory changes', async () => {
    data.inputs = [
      {
        inputId: 'queued-directory-project',
        chatId: chatValue.chatId,
        kind: 'directory_command',
        text: '/cd ../next',
        status: 'pending',
        queueOrder: 1,
        revision: 1,
        createdAt: '2026-11-21T00:00:00.000Z',
        updatedAt: '2026-11-21T00:00:00.000Z'
      }
    ];
    const view = renderWorkspace();
    await waitFor(() => expect(api.getProjectContext).toHaveBeenCalledTimes(1));
    expect(screen.getByText('目录切换排队中')).toBeVisible();
    const nextChat = {
      ...chatValue,
      directory: '/authorized/next-project',
      updatedAt: '2026-11-21T00:00:02.000Z'
    };
    data.chat = nextChat;
    view.rerender(workspaceElement(nextChat));
    await waitFor(() => expect(api.getProjectContext).toHaveBeenCalledTimes(2));
    expect(api.getProjectContext).toHaveBeenLastCalledWith(chatValue.chatId);
  });

  it('uploads a selected file, shows ready, and sends its ordered attachment id', async () => {
    api.uploadAttachment.mockImplementation(async (_chatId: string, input: {
      clientUploadId: string;
      filename: string;
      blob: Blob;
    }) => {
      const bytes = Buffer.from(await input.blob.arrayBuffer());
      return {
        attachmentId: 'abababab-abab-4bab-8bab-abababababab',
        chatId: chatValue.chatId,
        clientUploadId: input.clientUploadId,
        filename: input.filename,
        contentType: 'text/plain; charset=utf-8',
        sizeBytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        createdAt: '2026-11-21T00:00:00.000Z',
        updatedAt: '2026-11-21T00:00:00.000Z'
      };
    });
    api.submitInput.mockImplementation(async (_chatId: string, input: {
      inputId: string;
      attachmentIds?: readonly string[];
    }) => ({
      inputId: input.inputId,
      chatId: chatValue.chatId,
      status: 'accepted'
    }));
    const user = userEvent.setup();
    renderWorkspace();
    await user.upload(
      screen.getByLabelText('选择附件文件'),
      new File(['hello'], 'note.txt', { type: 'text/plain' })
    );
    await waitFor(() => expect(api.uploadAttachment).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('已暂存')).toBeVisible();
    expect(loadChatDraft(chatValue.chatId).attachments[0]).toMatchObject({
      status: 'ready',
      attachmentId: 'abababab-abab-4bab-8bab-abababababab'
    });
    expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() =>
      expect(api.submitInput).toHaveBeenCalledWith(
        chatValue.chatId,
        expect.objectContaining({
          attachmentIds: ['abababab-abab-4bab-8bab-abababababab']
        })
      )
    );
  });

  it('does not mark a receipt ready when its attachment id is missing', async () => {
    api.uploadAttachment.mockResolvedValue({
      attachmentId: undefined,
      chatId: chatValue.chatId,
      clientUploadId: 'missing-id',
      filename: 'bad.txt',
      contentType: 'text/plain; charset=utf-8',
      sizeBytes: 3,
      sha256: 'a'.repeat(64),
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-21T00:00:00.000Z'
    });
    const user = userEvent.setup();
    renderWorkspace();
    await user.upload(
      screen.getByLabelText('选择附件文件'),
      new File(['bad'], 'bad.txt', { type: 'text/plain' })
    );
    expect(await screen.findByText('待核对')).toBeVisible();
    expect(fileStore.delete).not.toHaveBeenCalled();
    expect(loadChatDraft(chatValue.chatId).attachments[0]?.status).not.toBe('ready');
  });

  it('does not accept a checked receipt with a different digest', async () => {
    api.uploadAttachment.mockRejectedValue(new Error('lost'));
    const user = userEvent.setup();
    renderWorkspace();
    await user.upload(
      screen.getByLabelText('选择附件文件'),
      new File(['digest'], 'digest.txt', { type: 'text/plain' })
    );
    const attachment = loadChatDraft(chatValue.chatId).attachments[0]!;
    const expected = createHash('sha256').update('digest').digest('hex');
    expect(attachment.sha256).toBe(expected);
    cleanup();
    renderWorkspace();
    api.getAttachment.mockResolvedValue({
      attachmentId: 'c1c1c1c1-c1c1-41c1-81c1-c1c1c1c1c1c1',
      chatId: chatValue.chatId,
      clientUploadId: attachment.clientUploadId,
      filename: attachment.filename,
      contentType: attachment.contentType,
      sizeBytes: attachment.sizeBytes,
      sha256: expected.replace(/.$/, expected.endsWith('0') ? '1' : '0'),
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-21T00:00:00.000Z'
    });
    await user.click(screen.getByRole('button', { name: '核对' }));
    await waitFor(() => expect(screen.getByText(/附件核对失败/)).toBeVisible());
    expect(loadChatDraft(chatValue.chatId).attachments[0]?.status).toBe('unknown');
  });

  it('does not downgrade a checked-ready upload when the late POST fails', async () => {
    let rejectUpload: ((reason?: unknown) => void) | undefined;
    api.uploadAttachment.mockImplementation(
      async () =>
        await new Promise((_resolve, reject) => {
          rejectUpload = reject;
        })
    );
    const user = userEvent.setup();
    const first = renderWorkspace();
    await user.upload(
      screen.getByLabelText('选择附件文件'),
      new File(['late fail'], 'late-fail.txt', { type: 'text/plain' })
    );
    await waitFor(() => expect(rejectUpload).toBeDefined());
    first.unmount();
    renderWorkspace();
    await waitFor(() => expect(screen.getByText('待核对')).toBeVisible());
    const attachment = loadChatDraft(chatValue.chatId).attachments[0]!;
    api.getAttachment.mockResolvedValue({
      attachmentId: 'f1f1f1f1-f1f1-41f1-81f1-f1f1f1f1f1f1',
      chatId: chatValue.chatId,
      clientUploadId: attachment.clientUploadId,
      filename: attachment.filename,
      contentType: attachment.contentType,
      sizeBytes: attachment.sizeBytes,
      sha256: attachment.sha256!,
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-21T00:00:00.000Z'
    });
    await user.click(screen.getByRole('button', { name: '核对' }));
    await waitFor(() => expect(screen.getByText('已暂存')).toBeVisible());
    rejectUpload!(new Error('late post failure'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByText('已暂存')).toBeVisible();
    expect(loadChatDraft(chatValue.chatId).attachments[0]?.status).toBe('ready');
  });

  it('does not POST when the attachment digest cannot be persisted', async () => {
    const user = userEvent.setup();
    renderWorkspace();
    const setItem = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new Error('quota');
      });
    try {
      await user.upload(
        screen.getByLabelText('选择附件文件'),
        new File(['persist-fail'], 'persist.txt', { type: 'text/plain' })
      );
      await waitFor(() =>
        expect(
          loadChatDraft(chatValue.chatId).attachments[0]?.sha256
        ).toBeDefined()
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(api.uploadAttachment).not.toHaveBeenCalled();
      expect(fileStore.delete).not.toHaveBeenCalled();
      expect(screen.getByText('需重选')).toBeVisible();
    } finally {
      setItem.mockRestore();
    }
  });

  it('cannot check an attachment that has no trusted digest', async () => {
    updateChatDraft(chatValue.chatId, '', [], 0, [
      {
        clientUploadId: 'no-digest-upload',
        filename: 'no-digest.txt',
        contentType: 'text/plain; charset=utf-8',
        sizeBytes: 9,
        status: 'unknown'
      }
    ]);
    const user = userEvent.setup();
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '核对' }));
    expect(screen.getByText(/缺少附件原始摘要/)).toBeVisible();
    expect(api.getAttachment).not.toHaveBeenCalled();
    expect(fileStore.delete).not.toHaveBeenCalled();
    expect(loadChatDraft(chatValue.chatId).attachments[0]?.status).toBe(
      'unknown'
    );
  });

  it('recomputes and persists a missing digest before retrying after reload', async () => {
    const reloadChat = {
      ...chatValue,
      chatId: 'chat-reload-digest'
    } as ChatSummary;
    const content = 'reloaded bytes';
    const expected = createHash('sha256').update(content).digest('hex');
    window.sessionStorage.setItem(
      `sidera.chat-draft.v1:${reloadChat.chatId}`,
      JSON.stringify({
        text: '',
        revision: 2,
        projectRefs: [],
        editId: 'reload-edit',
        attachments: [
          {
            clientUploadId: 'reload-upload',
            filename: 'reload.txt',
            contentType: 'text/plain; charset=utf-8',
            sizeBytes: Buffer.byteLength(content),
            status: 'unknown'
          }
        ]
      })
    );
    fileStore.get.mockResolvedValue(new Blob([content]));
    api.uploadAttachment.mockImplementation(
      async (
        chatId: string,
        input: { clientUploadId: string; filename: string; blob: Blob }
      ) => {
        expect(
          loadChatDraft(reloadChat.chatId).attachments[0]?.sha256
        ).toBe(expected);
        return {
          attachmentId: 'b1b1b1b1-b1b1-41b1-81b1-b1b1b1b1b1b1',
          chatId,
          clientUploadId: input.clientUploadId,
          filename: input.filename,
          contentType: 'text/plain; charset=utf-8',
          sizeBytes: input.blob.size,
          sha256: expected,
          createdAt: '2026-11-21T00:00:00.000Z',
          updatedAt: '2026-11-21T00:00:00.000Z'
        };
      }
    );
    const user = userEvent.setup();
    renderWorkspace(reloadChat);
    await user.click(screen.getByRole('button', { name: '继续上传' }));
    await waitFor(() =>
      expect(api.uploadAttachment).toHaveBeenCalledTimes(1)
    );
    expect(
      loadChatDraft(reloadChat.chatId).attachments[0]?.sha256
    ).toBe(expected);
    await waitFor(() => expect(screen.getByText('已暂存')).toBeVisible());
  });

  it('keeps the first retry authoritative when a delayed second digest resolves after ready', async () => {
    const retryChat = {
      ...chatValue,
      chatId: 'chat-retry-digest-race'
    } as ChatSummary;
    const content = 'retry digest race';
    const expected = createHash('sha256').update(content).digest('hex');
    window.sessionStorage.setItem(
      `sidera.chat-draft.v1:${retryChat.chatId}`,
      JSON.stringify({
        text: '',
        revision: 2,
        projectRefs: [],
        editId: 'retry-race-edit',
        attachments: [
          {
            clientUploadId: 'retry-race-upload',
            filename: 'retry-race.txt',
            contentType: 'text/plain; charset=utf-8',
            sizeBytes: Buffer.byteLength(content),
            status: 'unknown'
          }
        ]
      })
    );
    fileStore.get.mockResolvedValue(new Blob([content]));
    const realDigest = crypto.subtle.digest.bind(crypto.subtle);
    const waiters: Array<{ resolve: () => void }> = [];
    vi.spyOn(crypto.subtle, 'digest').mockImplementation(
      async (algorithm, data) => {
        const result = await realDigest(algorithm, data);
        return await new Promise<ArrayBuffer>((resolve) => {
          waiters.push({ resolve: () => resolve(result) });
        });
      }
    );
    api.uploadAttachment.mockImplementation(
      async (
        chatId: string,
        input: { clientUploadId: string; filename: string; blob: Blob }
      ) => ({
        attachmentId: 'b5b5b5b5-b5b5-45b5-85b5-b5b5b5b5b5b5',
        chatId,
        clientUploadId: input.clientUploadId,
        filename: input.filename,
        contentType: 'text/plain; charset=utf-8',
        sizeBytes: input.blob.size,
        sha256: expected,
        createdAt: '2026-11-21T00:00:00.000Z',
        updatedAt: '2026-11-21T00:00:00.000Z'
      })
    );
    const user = userEvent.setup();
    renderWorkspace(retryChat);
    await user.click(screen.getByRole('button', { name: '继续上传' }));
    await waitFor(() => expect(waiters.length).toBe(1));
    await user.click(screen.getByRole('button', { name: '继续上传' }));
    await waitFor(() => expect(waiters.length).toBe(2));
    waiters[0]!.resolve();
    await waitFor(() =>
      expect(
        loadChatDraft(retryChat.chatId).attachments[0]?.status
      ).toBe('ready')
    );
    expect(api.uploadAttachment).toHaveBeenCalledTimes(1);
    const confirmed = loadChatDraft(retryChat.chatId);
    const editId = confirmed.editId;
    const revision = confirmed.revision;
    waiters[1]!.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(api.uploadAttachment).toHaveBeenCalledTimes(1);
    const after = loadChatDraft(retryChat.chatId);
    expect(after.attachments[0]?.status).toBe('ready');
    expect(after.editId).toBe(editId);
    expect(after.revision).toBe(revision);
  });

  it('does not start a second upload while the first retry is still uploading', async () => {
    const retryChat = {
      ...chatValue,
      chatId: 'chat-retry-uploading-race'
    } as ChatSummary;
    const content = 'retry uploading race';
    const expected = createHash('sha256').update(content).digest('hex');
    window.sessionStorage.setItem(
      `sidera.chat-draft.v1:${retryChat.chatId}`,
      JSON.stringify({
        text: '',
        revision: 2,
        projectRefs: [],
        editId: 'retry-uploading-edit',
        attachments: [
          {
            clientUploadId: 'retry-uploading-upload',
            filename: 'retry-uploading.txt',
            contentType: 'text/plain; charset=utf-8',
            sizeBytes: Buffer.byteLength(content),
            status: 'unknown'
          }
        ]
      })
    );
    fileStore.get.mockResolvedValue(new Blob([content]));
    const realDigest = crypto.subtle.digest.bind(crypto.subtle);
    const waiters: Array<{ resolve: () => void }> = [];
    vi.spyOn(crypto.subtle, 'digest').mockImplementation(
      async (algorithm, data) => {
        const result = await realDigest(algorithm, data);
        return await new Promise<ArrayBuffer>((resolve) => {
          waiters.push({ resolve: () => resolve(result) });
        });
      }
    );
    let resolveUpload: (() => void) | undefined;
    api.uploadAttachment.mockImplementation(
      async (
        chatId: string,
        input: { clientUploadId: string; filename: string; blob: Blob }
      ) =>
        await new Promise((resolve) => {
          resolveUpload = () =>
            resolve({
              attachmentId: 'b6b6b6b6-b6b6-46b6-86b6-b6b6b6b6b6b6',
              chatId,
              clientUploadId: input.clientUploadId,
              filename: input.filename,
              contentType: 'text/plain; charset=utf-8',
              sizeBytes: input.blob.size,
              sha256: expected,
              createdAt: '2026-11-21T00:00:00.000Z',
              updatedAt: '2026-11-21T00:00:00.000Z'
            });
        })
    );
    const user = userEvent.setup();
    renderWorkspace(retryChat);
    await user.click(screen.getByRole('button', { name: '继续上传' }));
    await waitFor(() => expect(waiters.length).toBe(1));
    await user.click(screen.getByRole('button', { name: '继续上传' }));
    await waitFor(() => expect(waiters.length).toBe(2));
    waiters[0]!.resolve();
    await waitFor(() =>
      expect(api.uploadAttachment).toHaveBeenCalledTimes(1)
    );
    expect(
      loadChatDraft(retryChat.chatId).attachments[0]?.status
    ).toBe('uploading');
    waiters[1]!.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(api.uploadAttachment).toHaveBeenCalledTimes(1);
    expect(
      loadChatDraft(retryChat.chatId).attachments[0]?.status
    ).toBe('uploading');
    resolveUpload!();
    await waitFor(() =>
      expect(
        loadChatDraft(retryChat.chatId).attachments[0]?.status
      ).toBe('ready')
    );
    expect(api.uploadAttachment).toHaveBeenCalledTimes(1);
  });

  it('does not downgrade an uploading retry when the second digest fails', async () => {
    const retryChat = {
      ...chatValue,
      chatId: 'chat-retry-digest-failure'
    } as ChatSummary;
    const content = 'retry digest failure';
    const expected = createHash('sha256').update(content).digest('hex');
    window.sessionStorage.setItem(
      `sidera.chat-draft.v1:${retryChat.chatId}`,
      JSON.stringify({
        text: '',
        revision: 2,
        projectRefs: [],
        editId: 'retry-failure-edit',
        attachments: [
          {
            clientUploadId: 'retry-failure-upload',
            filename: 'retry-failure.txt',
            contentType: 'text/plain; charset=utf-8',
            sizeBytes: Buffer.byteLength(content),
            status: 'unknown'
          }
        ]
      })
    );
    fileStore.get.mockResolvedValue(new Blob([content]));
    const realDigest = crypto.subtle.digest.bind(crypto.subtle);
    const waiters: Array<{ resolve: () => void; reject: () => void }> = [];
    vi.spyOn(crypto.subtle, 'digest').mockImplementation(
      async (algorithm, data) => {
        const result = await realDigest(algorithm, data);
        return await new Promise<ArrayBuffer>((resolve, reject) => {
          waiters.push({
            resolve: () => resolve(result),
            reject: () => reject(new Error('digest failed'))
          });
        });
      }
    );
    let resolveUpload: (() => void) | undefined;
    api.uploadAttachment.mockImplementation(
      async (
        chatId: string,
        input: { clientUploadId: string; filename: string; blob: Blob }
      ) =>
        await new Promise((resolve) => {
          resolveUpload = () =>
            resolve({
              attachmentId: 'b7b7b7b7-b7b7-47b7-87b7-b7b7b7b7b7b7',
              chatId,
              clientUploadId: input.clientUploadId,
              filename: input.filename,
              contentType: 'text/plain; charset=utf-8',
              sizeBytes: input.blob.size,
              sha256: expected,
              createdAt: '2026-11-21T00:00:00.000Z',
              updatedAt: '2026-11-21T00:00:00.000Z'
            });
        })
    );
    const user = userEvent.setup();
    renderWorkspace(retryChat);
    await user.click(screen.getByRole('button', { name: '继续上传' }));
    await waitFor(() => expect(waiters.length).toBe(1));
    await user.click(screen.getByRole('button', { name: '继续上传' }));
    await waitFor(() => expect(waiters.length).toBe(2));
    waiters[0]!.resolve();
    await waitFor(() =>
      expect(api.uploadAttachment).toHaveBeenCalledTimes(1)
    );
    const uploading = loadChatDraft(retryChat.chatId);
    expect(uploading.attachments[0]?.status).toBe('uploading');
    const editId = uploading.editId;
    const revision = uploading.revision;
    waiters[1]!.reject();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const after = loadChatDraft(retryChat.chatId);
    expect(after.attachments[0]?.status).toBe('uploading');
    expect(after.editId).toBe(editId);
    expect(after.revision).toBe(revision);
    expect(api.uploadAttachment).toHaveBeenCalledTimes(1);
    resolveUpload!();
    await waitFor(() =>
      expect(
        loadChatDraft(retryChat.chatId).attachments[0]?.status
      ).toBe('ready')
    );
  });

  it('settles a duplicate GET only once while a send is held', async () => {
    let resolveGet: ((value: unknown) => void) | undefined;
    let resolveSubmit: ((value: unknown) => void) | undefined;
    let uploadCalls = 0;
    api.uploadAttachment.mockImplementation(
      async (
        chatId: string,
        input: { clientUploadId: string; filename: string; blob: Blob }
      ) => {
        uploadCalls += 1;
        if (uploadCalls === 1) throw new Error('lost ack');
        const attachment = loadChatDraft(chatValue.chatId).attachments[0]!;
        return {
          attachmentId: 'b2b2b2b2-b2b2-42b2-82b2-b2b2b2b2b2b2',
          chatId,
          clientUploadId: input.clientUploadId,
          filename: input.filename,
          contentType: 'text/plain; charset=utf-8',
          sizeBytes: input.blob.size,
          sha256: attachment.sha256!,
          createdAt: '2026-11-21T00:00:00.000Z',
          updatedAt: '2026-11-21T00:00:00.000Z'
        };
      }
    );
    api.getAttachment.mockImplementation(
      async () =>
        await new Promise((resolve) => {
          resolveGet = resolve;
        })
    );
    api.submitInput.mockImplementation(
      async () =>
        await new Promise((resolve) => {
          resolveSubmit = resolve;
        })
    );
    fileStore.get.mockResolvedValue(new Blob(['duplicate-check']));
    const user = userEvent.setup();
    renderWorkspace();
    await user.upload(
      screen.getByLabelText('选择附件文件'),
      new File(['duplicate-check'], 'duplicate.txt', { type: 'text/plain' })
    );
    await waitFor(() => expect(screen.getByText('待核对')).toBeVisible());
    const attachment = loadChatDraft(chatValue.chatId).attachments[0]!;
    await user.click(screen.getByRole('button', { name: '核对' }));
    await waitFor(() => expect(resolveGet).toBeDefined());
    await user.click(screen.getByRole('button', { name: '继续上传' }));
    await waitFor(() => expect(screen.getByText('已暂存')).toBeVisible());
    await user.type(screen.getByLabelText('给 恢复角色 发消息'), 'send me');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(resolveSubmit).toBeDefined());
    const pending = getPendingSubmission(chatValue.chatId)!;
    const settled = loadChatDraft(chatValue.chatId);
    const editId = settled.editId;
    const revision = settled.revision;
    expect(pending.draftEditId).toBe(editId);
    resolveGet!({
      attachmentId: 'b2b2b2b2-b2b2-42b2-82b2-b2b2b2b2b2b2',
      chatId: chatValue.chatId,
      clientUploadId: attachment.clientUploadId,
      filename: attachment.filename,
      contentType: attachment.contentType,
      sizeBytes: attachment.sizeBytes,
      sha256: attachment.sha256!,
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-21T00:00:00.000Z'
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const afterDuplicate = loadChatDraft(chatValue.chatId);
    expect(afterDuplicate.editId).toBe(editId);
    expect(afterDuplicate.revision).toBe(revision);
    expect(afterDuplicate.attachments[0]?.status).toBe('ready');
    resolveSubmit!({
      inputId: pending.inputId,
      chatId: chatValue.chatId,
      status: 'accepted'
    });
    await waitFor(() =>
      expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('')
    );
  });

  it('does not re-add a removed attachment when its late upload fails', async () => {
    let rejectUpload: ((reason?: unknown) => void) | undefined;
    api.uploadAttachment.mockImplementation(
      async () =>
        await new Promise((_resolve, reject) => {
          rejectUpload = reject;
        })
    );
    const user = userEvent.setup();
    renderWorkspace();
    await user.upload(
      screen.getByLabelText('选择附件文件'),
      new File(['late failure'], 'late-failure.txt', { type: 'text/plain' })
    );
    await waitFor(() => expect(rejectUpload).toBeDefined());
    await user.click(
      screen.getByRole('button', { name: '移除附件 late-failure.txt' })
    );
    rejectUpload!(new Error('late failure'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(loadChatDraft(chatValue.chatId).attachments).toEqual([]);
    expect(screen.queryByText(/附件暂存结果未确认/)).toBeNull();
  });

  it('keeps a later attachment when an earlier digest fails', async () => {
    const realDigest = crypto.subtle.digest.bind(crypto.subtle);
    let digestCalls = 0;
    let failFirstDigest: (() => void) | undefined;
    vi.spyOn(crypto.subtle, 'digest').mockImplementation(
      async (algorithm, data) => {
        digestCalls += 1;
        if (digestCalls === 1) {
          await new Promise<void>((_resolve, reject) => {
            failFirstDigest = () => reject(new Error('digest failed'));
          });
        }
        return await realDigest(algorithm, data);
      }
    );
    api.uploadAttachment.mockImplementation(
      async (
        chatId: string,
        input: { clientUploadId: string; filename: string; blob: Blob }
      ) => {
        const bytes = Buffer.from(await input.blob.arrayBuffer());
        return {
          attachmentId: 'b4b4b4b4-b4b4-44b4-84b4-b4b4b4b4b4b4',
          chatId,
          clientUploadId: input.clientUploadId,
          filename: input.filename,
          contentType: 'text/plain; charset=utf-8',
          sizeBytes: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          createdAt: '2026-11-21T00:00:00.000Z',
          updatedAt: '2026-11-21T00:00:00.000Z'
        };
      }
    );
    const user = userEvent.setup();
    renderWorkspace();
    await user.upload(
      screen.getByLabelText('选择附件文件'),
      new File(['first digest'], 'first-digest.txt', { type: 'text/plain' })
    );
    await waitFor(() => expect(failFirstDigest).toBeDefined());
    await user.upload(
      screen.getByLabelText('选择附件文件'),
      new File(['second digest'], 'second-digest.txt', {
        type: 'text/plain'
      })
    );
    await waitFor(() => expect(screen.getByText('已暂存')).toBeVisible());
    failFirstDigest!();
    await waitFor(() => expect(screen.getByText('需重选')).toBeVisible());
    const stored = loadChatDraft(chatValue.chatId).attachments;
    expect(stored).toHaveLength(2);
    expect(stored[0]?.filename).toBe('first-digest.txt');
    expect(stored[0]?.status).toBe('local-error');
    expect(stored[1]?.filename).toBe('second-digest.txt');
    expect(stored[1]?.status).toBe('ready');
    expect(api.uploadAttachment).toHaveBeenCalledTimes(1);
  });

  it('shows attachment metadata on history and allows empty text when attachments exist', async () => {
    data.inputs = [
      {
        inputId: 'history-attachment',
        chatId: chatValue.chatId,
        kind: 'message',
        text: '',
        status: 'succeeded',
        queueOrder: 1,
        revision: 2,
        attachments: [
          {
            attachmentId: 'd1d1d1d1-d1d1-41d1-81d1-d1d1d1d1d1d1',
            chatId: chatValue.chatId,
            clientUploadId: 'history-upload',
            filename: 'report.txt',
            contentType: 'text/plain; charset=utf-8',
            sizeBytes: 12,
            sha256: 'e'.repeat(64),
            createdAt: '2026-11-21T00:00:00.000Z',
            updatedAt: '2026-11-21T00:00:00.000Z'
          }
        ],
        createdAt: '2026-11-21T00:00:00.000Z',
        updatedAt: '2026-11-21T00:00:00.000Z'
      }
    ];
    renderWorkspace();
    expect(screen.getByText('report.txt')).toBeVisible();
    expect(screen.getByText(/text\/plain.*12 B/)).toBeVisible();

    data.inputs = [
      {
        ...data.inputs[0],
        inputId: 'pending-attachment',
        status: 'pending'
      }
    ];
    cleanup();
    const user = userEvent.setup();
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '编辑' }));
    await user.clear(screen.getByLabelText('编辑排队中的消息'));
    expect(screen.getByRole('button', { name: '保存' })).toBeEnabled();
  });

  it('refreshes a remounted A when its upload completes while B is open', async () => {
    let resolveUpload: ((value: unknown) => void) | undefined;
    api.uploadAttachment.mockImplementation(
      async () =>
        await new Promise((resolve) => {
          resolveUpload = resolve;
        })
    );
    const user = userEvent.setup();
    const first = renderWorkspace();
    await user.upload(
      screen.getByLabelText('选择附件文件'),
      new File(['late a'], 'late-a.txt', { type: 'text/plain' })
    );
    await waitFor(() => expect(resolveUpload).toBeDefined());
    first.unmount();
    const chatB = { ...chatValue, chatId: 'chat-late-b', title: 'Late B' } as ChatSummary;
    const second = renderWorkspace(chatB);
    second.unmount();
    renderWorkspace(chatValue);
    await waitFor(() => expect(screen.getByText('待核对')).toBeVisible());
    const attachment = loadChatDraft(chatValue.chatId).attachments[0]!;
    resolveUpload!({
      attachmentId: 'e1e1e1e1-e1e1-41e1-81e1-e1e1e1e1e1e1',
      chatId: chatValue.chatId,
      clientUploadId: attachment.clientUploadId,
      filename: attachment.filename,
      contentType: attachment.contentType,
      sizeBytes: attachment.sizeBytes,
      sha256: createHash('sha256').update('late a').digest('hex'),
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-21T00:00:00.000Z'
    });
    await waitFor(() => expect(screen.getByText('已暂存')).toBeVisible());
  });

  it('keeps an unknown upload by original id and checks it without auto retry', async () => {
    api.uploadAttachment.mockRejectedValue(new Error('network lost'));
    const user = userEvent.setup();
    renderWorkspace();
    await user.upload(
      screen.getByLabelText('选择附件文件'),
      new File(['lost'], 'lost.txt', { type: 'text/plain' })
    );
    expect(await screen.findByText('待核对')).toBeVisible();
    expect(api.uploadAttachment).toHaveBeenCalledTimes(1);
    const attachment = loadChatDraft(chatValue.chatId).attachments[0]!;
    api.getAttachment.mockResolvedValue({
      attachmentId: 'acacacac-acac-4cac-8cac-acacacacacac',
      chatId: chatValue.chatId,
      clientUploadId: attachment.clientUploadId,
      filename: attachment.filename,
      contentType: attachment.contentType,
      sizeBytes: attachment.sizeBytes,
      sha256: attachment.sha256!,
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-21T00:00:00.000Z'
    });
    await user.click(screen.getByRole('button', { name: '核对' }));
    expect(await screen.findByText('已暂存')).toBeVisible();
    expect(api.uploadAttachment).toHaveBeenCalledTimes(1);
  });

  it('does not re-add a removed attachment when its late upload succeeds', async () => {
    let resolveUpload: ((value: unknown) => void) | undefined;
    api.uploadAttachment.mockImplementation(
      async () =>
        await new Promise((resolve) => {
          resolveUpload = resolve;
        })
    );
    const user = userEvent.setup();
    renderWorkspace();
    await user.upload(
      screen.getByLabelText('选择附件文件'),
      new File(['late'], 'late.txt', { type: 'text/plain' })
    );
    await waitFor(() => expect(resolveUpload).toBeDefined());
    await user.click(screen.getByRole('button', { name: '移除附件 late.txt' }));
    expect(loadChatDraft(chatValue.chatId).attachments).toEqual([]);
    resolveUpload!({
      attachmentId: 'adadadad-adad-4dad-8dad-adadadadadad',
      chatId: chatValue.chatId,
      clientUploadId: 'late',
      filename: 'late.txt',
      contentType: 'text/plain; charset=utf-8',
      sizeBytes: 4,
      sha256: createHash('sha256').update('late').digest('hex'),
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-21T00:00:00.000Z'
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(loadChatDraft(chatValue.chatId).attachments).toEqual([]);
    expect(api.submitInput).not.toHaveBeenCalled();
  });

  it('keeps a visible re-select state when browser storage cannot keep the bytes', async () => {
    fileStore.put.mockResolvedValue(false);
    const user = userEvent.setup();
    renderWorkspace();
    await user.upload(
      screen.getByLabelText('选择附件文件'),
      new File(['nostore'], 'nostore.txt', { type: 'text/plain' })
    );
    expect(await screen.findByText('需重选')).toBeVisible();
    expect(loadChatDraft(chatValue.chatId).attachments[0]?.status).toBe('local-error');
    expect(api.uploadAttachment).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
  });

  it('shows stored project references on the user turn', () => {
    data.inputs = [
      {
        inputId: 'history-input',
        chatId: chatValue.chatId,
        kind: 'message',
        text: '看这里',
        status: 'succeeded',
        queueOrder: 1,
        revision: 2,
        projectRefs: [
          {
            relativePath: 'src/app.ts',
            lineStart: 2,
            lineEnd: 4,
            bytes: 32,
            sha256: 'a'.repeat(64)
          }
        ],
        createdAt: '2026-11-21T00:00:00.000Z',
        updatedAt: '2026-11-21T00:00:00.000Z'
      }
    ];
    renderWorkspace();
    expect(screen.getByText('src/app.ts:2-4')).toBeVisible();
    expect(screen.getByText(/提交时选段/)).toBeVisible();
  });

  it('submits once and then sends one explicit control for the same admitted input', async () => {
    data.chat = runningChat;
    api.submitInput.mockImplementation(async (_chatId: string, input: { inputId: string }) => ({
      inputId: input.inputId,
      chatId: chatValue.chatId,
      status: 'accepted'
    }));
    api.interruptAndSend.mockImplementation(
      async (chatId: string, inputId: string, input: { operationId: string }) =>
        acceptedControl(chatId, inputId, input.operationId)
    );
    const user = userEvent.setup();
    renderWorkspace(runningChat);
    await user.type(screen.getByLabelText('给 恢复角色 发消息'), '优先消息');
    await user.click(screen.getByRole('button', { name: '中断并发送当前消息' }));
    await waitFor(() => expect(api.interruptAndSend).toHaveBeenCalledTimes(1));
    expect(api.submitInput).toHaveBeenCalledTimes(1);
    const submittedId = (api.submitInput.mock.calls[0]![1] as { inputId: string }).inputId;
    const control = api.interruptAndSend.mock.calls[0]!;
    expect(control[1]).toBe(submittedId);
    expect(control[2]).toMatchObject({ expectedCurrentInputId: EXPECTED });
    expect(screen.getByText(/中断请求已受理；优先消息已选中/)).toBeVisible();
    expect(getPriorityControl(chatValue.chatId)).toBeNull();
    expect(document.activeElement).toHaveAttribute('aria-label', '停止当前轮');
  });

  it('promotes an existing pending row without submitting its contents again', async () => {
    data.chat = runningChat;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1,
        priority: undefined
      }),
      inputView({ text: '已有排队消息' })
    ];
    api.interruptAndSend.mockImplementation(
      async (chatId: string, inputId: string, input: { operationId: string }) =>
        acceptedControl(chatId, inputId, input.operationId)
    );
    const user = userEvent.setup();
    renderWorkspace(runningChat);
    await user.click(
      screen.getByRole('button', { name: '中断并发送：已有排队消息' })
    );
    await waitFor(() => expect(api.interruptAndSend).toHaveBeenCalledTimes(1));
    expect(api.submitInput).not.toHaveBeenCalled();
    expect(api.interruptAndSend.mock.calls[0]![1]).toBe(P_INPUT);
    expect(api.interruptAndSend.mock.calls[0]![2]).toMatchObject({
      expectedCurrentInputId: EXPECTED
    });
  });

  it('leaves ordinary FIFO sends free of any control request', async () => {
    data.chat = runningChat;
    api.submitInput.mockImplementation(async (_chatId: string, input: { inputId: string }) => ({
      inputId: input.inputId,
      chatId: chatValue.chatId,
      status: 'accepted'
    }));
    const user = userEvent.setup();
    renderWorkspace(runningChat);
    await user.type(screen.getByLabelText('给 恢复角色 发消息'), '普通排队');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(api.submitInput).toHaveBeenCalledTimes(1));
    expect(api.interruptAndSend).not.toHaveBeenCalled();
  });

  it('keeps an unknown submit identity and continues only after explicit check and action', async () => {
    data.chat = runningChat;
    api.submitInput.mockRejectedValueOnce(new Error('network down'));
    api.getInput.mockImplementation(async (_chatId: string, inputId: string) =>
      inputView({ inputId, text: '提交不明', status: 'pending' })
    );
    const user = userEvent.setup();
    renderWorkspace(runningChat);
    await user.type(screen.getByLabelText('给 恢复角色 发消息'), '提交不明');
    await user.click(screen.getByRole('button', { name: '中断并发送当前消息' }));
    await waitFor(() =>
      expect(screen.getByText(/原消息提交结果未确认/)).toBeVisible()
    );
    expect(api.interruptAndSend).not.toHaveBeenCalled();
    const original = getPriorityControl(chatValue.chatId);
    expect(original?.phase).toBe('submit_unknown');

    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '继续中断并发送' })).toBeVisible()
    );
    expect(api.interruptAndSend).not.toHaveBeenCalled();
    expect(getPriorityControl(chatValue.chatId)?.operationId).toBe(
      original?.operationId
    );

    api.interruptAndSend.mockImplementation(
      async (chatId: string, inputId: string, input: { operationId: string }) =>
        acceptedControl(chatId, inputId, input.operationId)
    );
    await user.click(screen.getByRole('button', { name: '继续中断并发送' }));
    await waitFor(() => expect(api.interruptAndSend).toHaveBeenCalledTimes(1));
    expect(api.interruptAndSend.mock.calls[0]![2]).toMatchObject({
      operationId: original?.operationId,
      expectedCurrentInputId: EXPECTED
    });
  });

  it('replays the same control only after an explicit lost-response continuation', async () => {
    data.chat = runningChat;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '重试原操作' })
    ];
    api.interruptAndSend.mockRejectedValueOnce(new Error('network lost'));
    const user = userEvent.setup();
    renderWorkspace(runningChat);
    await user.click(
      screen.getByRole('button', { name: '中断并发送：重试原操作' })
    );
    await waitFor(() =>
      expect(screen.getByText(/结果未确认；原操作已保留/)).toBeVisible()
    );
    const first = api.interruptAndSend.mock.calls[0]!;
    expect(getPriorityControl(chatValue.chatId)?.phase).toBe('control_unknown');
    expect(api.interruptAndSend).toHaveBeenCalledTimes(1);

    api.interruptAndSend.mockImplementation(
      async (chatId: string, inputId: string, input: { operationId: string }) =>
        acceptedControl(chatId, inputId, input.operationId)
    );
    await user.click(
      screen.getByRole('button', { name: '继续原中断请求' })
    );
    await waitFor(() => expect(api.interruptAndSend).toHaveBeenCalledTimes(2));
    expect(api.interruptAndSend.mock.calls[1]![2]).toMatchObject({
      operationId: (first[2] as { operationId: string }).operationId,
      expectedCurrentInputId: EXPECTED
    });
    expect(getPriorityControl(chatValue.chatId)).toBeNull();
  });

  it('does not retarget a changed current turn and clears the failed intent', async () => {
    data.chat = runningChat;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '目标已变' })
    ];
    const { ApiError } = await import('../src/shared/api/client.js');
    api.interruptAndSend.mockRejectedValue(
      new ApiError(409, 'interrupt_target_changed', 'changed')
    );
    const user = userEvent.setup();
    renderWorkspace(runningChat);
    await user.click(
      screen.getByRole('button', { name: '中断并发送：目标已变' })
    );
    await waitFor(() =>
      expect(screen.getByText(/当前轮已变化，原请求没有发送/)).toBeVisible()
    );
    expect(getPriorityControl(chatValue.chatId)).toBeNull();
    expect(api.interruptAndSend).toHaveBeenCalledTimes(1);
    expect(api.submitInput).not.toHaveBeenCalled();
  });

  it('allocates one operation on a double gesture across remounts', async () => {
    data.chat = runningChat;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '双击消息' })
    ];
    let resolveControl: (receipt: ChatInterruptAndSendReceipt) => void = () => undefined;
    api.interruptAndSend.mockImplementation(
      (_chatId: string, inputId: string, input: { operationId: string }) =>
        new Promise((resolve) => {
          resolveControl = (receipt) => resolve(receipt);
          void inputId;
        })
    );
    const user = userEvent.setup();
    const rendered = renderWorkspace(runningChat);
    const button = screen.getByRole('button', { name: '中断并发送：双击消息' });
    await user.click(button);
    await user.click(button);
    expect(api.interruptAndSend).toHaveBeenCalledTimes(1);
    const operationId = (api.interruptAndSend.mock.calls[0]![2] as {
      operationId: string;
    }).operationId;
    expect(getPriorityControl(chatValue.chatId)?.operationId).toBe(operationId);

    cleanup();
    renderWorkspace(runningChat);
    expect(screen.getByText(/停止请求正在处理/)).toBeVisible();
    expect(api.interruptAndSend).toHaveBeenCalledTimes(1);
    resolveControl(
      acceptedControl(chatValue.chatId, P_INPUT, operationId)
    );
    await waitFor(() => expect(api.interruptAndSend).toHaveBeenCalledTimes(1));
    rendered.unmount();
  });

  it('refuses to send when the original intent cannot be persisted', async () => {
    data.chat = runningChat;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '不能落盘' })
    ];
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key.startsWith('sidera.chat-priority.v1:')) {
        throw new DOMException('quota', 'QuotaExceededError');
      }
      return original.call(this, key, value);
    });
    const user = userEvent.setup();
    renderWorkspace(runningChat);
    await user.click(
      screen.getByRole('button', { name: '中断并发送：不能落盘' })
    );
    expect(api.interruptAndSend).not.toHaveBeenCalled();
    expect(api.submitInput).not.toHaveBeenCalled();
    expect(screen.getByText(/未能保存中断并发送的原操作/)).toBeVisible();
  });

  it('isolates intents by chat and keeps later edits out of the control', async () => {
    data.chat = runningChat;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '保留新编辑' })
    ];
    const other = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    setPriorityControl({
      chatId: other,
      inputId: P_INPUT,
      expectedCurrentInputId: EXPECTED,
      operationId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      phase: 'admitted'
    });
    const user = userEvent.setup();
    renderWorkspace(runningChat);
    await user.type(screen.getByLabelText('给 恢复角色 发消息'), '后来输入');
    expect(screen.getByLabelText('给 恢复角色 发消息')).toHaveValue('后来输入');
    expect(getPriorityControl(chatValue.chatId)).toBeNull();
    expect(getPriorityControl(other)).not.toBeNull();
    expect(api.interruptAndSend).not.toHaveBeenCalled();
  });

  it('preserves the original intent when a control receipt names another operation', async () => {
    data.chat = runningChat;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '回执错配' })
    ];
    api.interruptAndSend.mockImplementation(
      async (chatId: string, inputId: string, input: { operationId: string }) => ({
        ...acceptedControl(chatId, inputId, '99999999-9999-4999-8999-999999999999'),
        operationId: '99999999-9999-4999-8999-999999999999',
        stop: {
          operationId: '99999999-9999-4999-8999-999999999999',
          chatId,
          status: 'accepted' as const
        },
        ...(input.operationId === '' ? {} : {})
      })
    );
    const user = userEvent.setup();
    renderWorkspace(runningChat);
    await user.click(screen.getByRole('button', { name: '中断并发送：回执错配' }));
    await waitFor(() =>
      expect(screen.getByText(/回执与原请求不一致/)).toBeVisible()
    );
    expect(getPriorityControl(chatValue.chatId)?.phase).toBe('control_unknown');
    expect(
      screen.getByRole('button', { name: '继续原中断请求' })
    ).toBeVisible();
    expect(api.interruptAndSend).toHaveBeenCalledTimes(1);
  });

  it('hides interrupt-and-send on an independently paused queue but keeps Stop', () => {
    data.chat = { ...runningChat, queuePaused: true };
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '暂停中消息' })
    ];
    renderWorkspace(data.chat);
    expect(
      screen.queryByRole('button', { name: '中断并发送当前消息' })
    ).toBeNull();
    expect(
      screen.queryByRole('button', { name: '中断并发送：暂停中消息' })
    ).toBeNull();
    expect(screen.getByRole('button', { name: '停止当前轮' })).toBeVisible();
  });

  it('shows an authoritative priority cancellation without reordering the row', () => {
    data.chat = runningChat;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '批量取消优先' }),
      {
        ...inputView(),
        inputId: '99999999-9999-4999-8999-999999999999',
        text: '单条取消优先',
        queueOrder: 3
      }
    ];
    data.records = [
      {
        chatId: chatValue.chatId,
        sequence: 1,
        kind: 'queue.priority_cancelled',
        data: { inputIds: [P_INPUT], reasonCode: 'manual_resume' },
        createdAt: at
      },
      {
        chatId: chatValue.chatId,
        sequence: 2,
        kind: 'queue.priority_cancelled',
        data: {
          inputId: '99999999-9999-4999-8999-999999999999',
          reasonCode: 'input_withdrawn'
        },
        createdAt: at
      }
    ];
    renderWorkspace(runningChat);
    expect(screen.getByText(/批量取消优先/)).toBeVisible();
    expect(screen.getAllByText(/优先发送已取消 · 用户继续队列/).length).toBe(1);
    expect(screen.getAllByText(/优先发送已取消 · 输入已撤回/).length).toBe(1);
  });

  it('shows the authoritative directory fence and offers no action on a directory row', () => {
    data.chat = runningChat;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      {
        ...inputView(),
        inputId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        kind: 'directory_command',
        text: '/cd ../next',
        status: 'pending',
        queueOrder: 2
      },
      {
        ...inputView(),
        inputId: P_INPUT,
        text: '跨目录优先',
        priority: true,
        queueOrder: 3
      }
    ];
    renderWorkspace(runningChat);
    expect(screen.getByText(/等待前置目录命令/)).toBeVisible();
    expect(
      screen.queryByRole('button', { name: '中断并发送：/cd ../next' })
    ).toBeNull();
  });
  it('keeps the original check recoverable when the submit-unknown phase write fails', async () => {
    data.chat = runningChat;
    api.submitInput.mockRejectedValueOnce(new Error('network down'));
    api.getInput.mockImplementation(async (_chatId: string, inputId: string) =>
      inputView({ inputId, text: '阶段写入失败', status: 'pending' })
    );
    let priorityWrites = 0;
    const original = Storage.prototype.setItem;
    const storageSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key.startsWith('sidera.chat-priority.v1:')) {
        priorityWrites += 1;
        if (priorityWrites > 1) {
          throw new DOMException('quota', 'QuotaExceededError');
        }
      }
      return original.call(this, key, value);
    });
    const user = userEvent.setup();
    renderWorkspace(runningChat);
    await user.type(screen.getByLabelText('给 恢复角色 发消息'), '阶段写入失败');
    await user.click(screen.getByRole('button', { name: '中断并发送当前消息' }));
    await waitFor(() =>
      expect(
        screen.getByText('发送结果未确认：已保留原 input 身份和文本，请先核对原提交。')
      ).toBeVisible()
    );
    expect(screen.getByText(/正在提交原消息/)).toBeVisible();
    expect(getPriorityControl(chatValue.chatId)?.phase).toBe('submitting');
    expect(getPendingSubmission(chatValue.chatId)).not.toBeNull();
    expect(api.interruptAndSend).not.toHaveBeenCalled();

    storageSpy.mockRestore();
    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '继续中断并发送' })).toBeVisible()
    );
    expect(getPriorityControl(chatValue.chatId)?.phase).toBe('admitted');
    expect(getPendingSubmission(chatValue.chatId)).toBeNull();
    expect(api.interruptAndSend).not.toHaveBeenCalled();
  });

  it('does not send a control until control_pending is durable', async () => {
    data.chat = runningChat;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '控制阶段写入' })
    ];
    let priorityWrites = 0;
    const original = Storage.prototype.setItem;
    const storageSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key.startsWith('sidera.chat-priority.v1:')) {
        priorityWrites += 1;
        if (priorityWrites > 1) {
          throw new DOMException('quota', 'QuotaExceededError');
        }
      }
      return original.call(this, key, value);
    });
    api.interruptAndSend.mockImplementation(
      async (chatId: string, inputId: string, input: { operationId: string }) =>
        acceptedControl(chatId, inputId, input.operationId)
    );
    const user = userEvent.setup();
    renderWorkspace(runningChat);
    await user.click(
      screen.getByRole('button', { name: '中断并发送：控制阶段写入' })
    );
    await waitFor(() =>
      expect(screen.getByText(/未能保存停止请求的发送状态/)).toBeVisible()
    );
    expect(api.interruptAndSend).not.toHaveBeenCalled();
    expect(getPriorityControl(chatValue.chatId)?.phase).toBe('admitted');

    storageSpy.mockRestore();
    await user.click(screen.getByRole('button', { name: '继续中断并发送' }));
    await waitFor(() => expect(api.interruptAndSend).toHaveBeenCalledTimes(1));
  });

  it('preserves the original control on a malformed 409 instead of treating it as a refusal', async () => {
    data.chat = runningChat;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '畸形拒绝' })
    ];
    const { ApiError } = await import('../src/shared/api/client.js');
    api.interruptAndSend.mockRejectedValue(
      new ApiError(409, 'http_409', 'not json')
    );
    const user = userEvent.setup();
    renderWorkspace(runningChat);
    await user.click(screen.getByRole('button', { name: '中断并发送：畸形拒绝' }));
    await waitFor(() =>
      expect(screen.getByText(/结果未确认；原操作已保留/)).toBeVisible()
    );
    const intent = getPriorityControl(chatValue.chatId);
    expect(intent?.phase).toBe('control_unknown');
    expect(
      screen.getByRole('button', { name: '继续原中断请求' })
    ).toBeVisible();
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: '继续原中断请求' })
      ).toHaveFocus()
    );
    expect(api.interruptAndSend).toHaveBeenCalledTimes(1);
    api.interruptAndSend.mockImplementation(
      async (chatId: string, inputId: string, input: { operationId: string }) =>
        acceptedControl(chatId, inputId, input.operationId)
    );
    await user.click(screen.getByRole('button', { name: '继续原中断请求' }));
    await waitFor(() => expect(api.interruptAndSend).toHaveBeenCalledTimes(2));
    expect(api.interruptAndSend.mock.calls[1]![2]).toMatchObject({
      operationId: intent?.operationId,
      expectedCurrentInputId: EXPECTED
    });
  });

  it('blocks a fresh gesture while a priority marker is selected', () => {
    data.chat = runningChat;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '已选优先', priority: true })
    ];
    renderWorkspace(runningChat);
    expect(
      screen.queryByRole('button', { name: '中断并发送当前消息' })
    ).toBeNull();
    expect(
      screen.queryByRole('button', { name: '中断并发送：已选优先' })
    ).toBeNull();
    expect(api.submitInput).not.toHaveBeenCalled();
    expect(api.interruptAndSend).not.toHaveBeenCalled();
  });

  it('blocks fresh gestures while a priority marker is selected but allows exact continuation', async () => {
    data.chat = runningChat;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '已选优先', priority: true })
    ];
    setPriorityControl({
      chatId: chatValue.chatId,
      inputId: P_INPUT,
      expectedCurrentInputId: EXPECTED,
      operationId: '99999999-9999-4999-8999-999999999999',
      phase: 'admitted'
    });
    renderWorkspace(runningChat);
    expect(
      screen.queryByRole('button', { name: '中断并发送当前消息' })
    ).toBeNull();
    expect(
      screen.queryByRole('button', { name: '中断并发送：已选优先' })
    ).toBeNull();
    expect(
      screen.getByRole('button', { name: '继续中断并发送' })
    ).toBeVisible();
  });

  it('retires an accepted receipt notice when readback advances to the successor', async () => {
    data.chat = runningChat;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '回执后推进' })
    ];
    api.interruptAndSend.mockImplementation(
      async (chatId: string, inputId: string, input: { operationId: string }) =>
        acceptedControl(chatId, inputId, input.operationId)
    );
    const user = userEvent.setup();
    const view = renderWorkspace(runningChat);
    await user.click(screen.getByRole('button', { name: '中断并发送：回执后推进' }));
    await waitFor(() => expect(api.interruptAndSend).toHaveBeenCalledTimes(1));
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '回执后推进', priority: true })
    ];
    view.rerender(workspaceElement(runningChat));
    await waitFor(() =>
      expect(screen.getByText(/中断请求已受理；优先消息已选中/)).toBeVisible()
    );
    data.chat = {
      ...runningChat,
      currentInputId: P_INPUT,
      currentExecutionId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      currentExecutionState: 'running'
    };
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'interrupted',
        queueOrder: 1
      }),
      inputView({ text: '回执后推进', status: 'running' })
    ];
    view.rerender(workspaceElement(data.chat));
    expect(screen.queryByText(/中断请求已受理；优先消息已选中/)).toBeNull();
    expect(screen.getByText('回执后推进')).toBeVisible();
  });

  it('names textless rows by content and moves focus off the unmounted trigger', async () => {
    data.chat = runningChat;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({
        text: '',
        queueOrder: 2,
        attachments: [
          {
            attachmentId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            chatId: chatValue.chatId,
            clientUploadId: 'upload-note',
            filename: 'note.txt',
            contentType: 'text/plain',
            sizeBytes: 4,
            sha256: 'a'.repeat(64),
            createdAt: at,
            updatedAt: at
          }
        ]
      }),
      inputView({
        inputId: '99999999-9999-4999-8999-999999999999',
        text: '',
        queueOrder: 3,
        projectRefs: [
          {
            relativePath: 'src/app.ts',
            lineStart: 2,
            lineEnd: 3,
            bytes: 12,
            sha256: 'b'.repeat(64)
          }
        ]
      })
    ];
    api.interruptAndSend.mockImplementation(
      async (chatId: string, inputId: string, input: { operationId: string }) =>
        acceptedControl(chatId, inputId, input.operationId)
    );
    const user = userEvent.setup();
    renderWorkspace(runningChat);
    expect(
      screen.getByRole('button', { name: '中断并发送：附件：note.txt' })
    ).toBeVisible();
    expect(
      screen.getByRole('button', { name: '中断并发送：引用：src/app.ts:2-3' })
    ).toBeVisible();
    await user.click(
      screen.getByRole('button', { name: '中断并发送：附件：note.txt' })
    );
    await waitFor(() =>
      expect(document.activeElement).toHaveAttribute('aria-label', '停止当前轮')
    );
  });

  it('does not retarget a delayed admission ack after the displayed turn changes', async () => {
    data.chat = runningChat;
    let resolveSubmit: ((value: unknown) => void) | undefined;
    api.submitInput.mockImplementation(
      async (_chatId: string, input: { inputId: string }) =>
        await new Promise((resolve) => {
          resolveSubmit = () =>
            resolve({
              inputId: input.inputId,
              chatId: chatValue.chatId,
              status: 'accepted'
            });
        })
    );
    const { ApiError } = await import('../src/shared/api/client.js');
    api.interruptAndSend.mockRejectedValue(
      new ApiError(409, 'interrupt_target_changed', 'changed')
    );
    const user = userEvent.setup();
    const view = renderWorkspace(runningChat);
    await user.type(screen.getByLabelText('给 恢复角色 发消息'), '迟到受理');
    await user.click(screen.getByRole('button', { name: '中断并发送当前消息' }));
    await waitFor(() => expect(resolveSubmit).toBeDefined());
    const submitted = (api.submitInput.mock.calls[0]![1] as { inputId: string }).inputId;
    const changed = {
      ...runningChat,
      currentInputId: '99999999-9999-4999-8999-999999999999',
      currentExecutionId: '88888888-8888-4888-8888-888888888888'
    };
    data.chat = changed;
    data.inputs = [
      inputView({
        inputId: changed.currentInputId,
        text: '后继轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ inputId: submitted, text: '迟到受理', queueOrder: 2 })
    ];
    view.rerender(workspaceElement(changed));
    resolveSubmit!(undefined);
    await waitFor(() =>
      expect(screen.getByText(/当前轮已变化，原请求没有发送/)).toBeVisible()
    );
    expect(api.interruptAndSend).toHaveBeenCalledTimes(1);
    expect(api.interruptAndSend.mock.calls[0]![1]).toBe(submitted);
    expect(api.interruptAndSend.mock.calls[0]![2]).toMatchObject({
      expectedCurrentInputId: EXPECTED
    });
    expect(getPriorityControl(chatValue.chatId)).toBeNull();
  });

  it('focuses the matching recovery action when pause and priority notices coexist', async () => {
    data.chat = runningChat;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '恢复焦点优先' })
    ];
    api.interruptAndSend.mockRejectedValueOnce(new Error('lost'));
    const user = userEvent.setup();
    const view = renderWorkspace(runningChat);
    await user.click(
      screen.getByRole('button', { name: '中断并发送：恢复焦点优先' })
    );
    await waitFor(() =>
      expect(screen.getByText(/结果未确认；原操作已保留/)).toBeVisible()
    );
    data.chat = { ...runningChat, queuePaused: true };
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '恢复焦点优先', priority: true })
    ];
    view.rerender(workspaceElement(data.chat));
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: '继续原中断请求' })
      ).toHaveFocus()
    );
    expect(screen.getByRole('button', { name: '继续队列' })).not.toHaveFocus();
  });

  it('does not steal focus when the user moved it before a recovery phase change', async () => {
    data.chat = { ...runningChat, queuePaused: true };
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '不抢焦点', priority: true })
    ];
    setPriorityControl({
      chatId: chatValue.chatId,
      inputId: P_INPUT,
      expectedCurrentInputId: EXPECTED,
      operationId: '99999999-9999-4999-8999-999999999999',
      phase: 'control_pending'
    });
    renderWorkspace(data.chat);
    const textarea = screen.getByLabelText('给 恢复角色 发消息');
    textarea.focus();
    act(() => {
      updatePriorityControl(
        chatValue.chatId,
        '99999999-9999-4999-8999-999999999999',
        'control_unknown'
      );
    });
    expect(textarea).toHaveFocus();
  });

  it('keeps the recovery action when control_unknown persistence fails', async () => {
    data.chat = runningChat;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '未知写入失败' })
    ];
    let priorityWrites = 0;
    const original = Storage.prototype.setItem;
    const storageSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key.startsWith('sidera.chat-priority.v1:')) {
        priorityWrites += 1;
        if (priorityWrites > 2) {
          throw new DOMException('quota', 'QuotaExceededError');
        }
      }
      return original.call(this, key, value);
    });
    api.interruptAndSend.mockRejectedValueOnce(new Error('network lost'));
    const user = userEvent.setup();
    renderWorkspace(runningChat);
    await user.click(
      screen.getByRole('button', { name: '中断并发送：未知写入失败' })
    );
    await waitFor(() =>
      expect(screen.getByText(/结果未确认；原操作已保留/)).toBeVisible()
    );
    expect(getPriorityControl(chatValue.chatId)?.phase).toBe('control_unknown');
    expect(
      screen.getByRole('button', { name: '继续原中断请求' })
    ).toBeVisible();

    api.interruptAndSend.mockImplementation(
      async (chatId: string, inputId: string, input: { operationId: string }) =>
        acceptedControl(chatId, inputId, input.operationId)
    );
    storageSpy.mockRestore();
    await user.click(screen.getByRole('button', { name: '继续原中断请求' }));
    await waitFor(() => expect(api.interruptAndSend).toHaveBeenCalledTimes(2));
    expect(document.activeElement).toHaveAttribute('aria-label', '停止当前轮');
  });

  it('retracts the receipt notice on a same-round cancellation readback', async () => {
    data.chat = runningChat;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '同轮取消' })
    ];
    api.interruptAndSend.mockImplementation(
      async (chatId: string, inputId: string, input: { operationId: string }) =>
        acceptedControl(chatId, inputId, input.operationId)
    );
    const user = userEvent.setup();
    const view = renderWorkspace(runningChat);
    await user.click(screen.getByRole('button', { name: '中断并发送：同轮取消' }));
    await waitFor(() => expect(api.interruptAndSend).toHaveBeenCalledTimes(1));
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '同轮取消', priority: true })
    ];
    view.rerender(workspaceElement(runningChat));
    await waitFor(() =>
      expect(screen.getByText(/中断请求已受理；优先消息已选中/)).toBeVisible()
    );
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '同轮取消', priority: undefined })
    ];
    data.records = [
      {
        chatId: chatValue.chatId,
        sequence: 1,
        kind: 'queue.priority_cancelled',
        data: { inputIds: [P_INPUT], reasonCode: 'manual_resume' },
        createdAt: at
      }
    ];
    view.rerender(workspaceElement(runningChat));
    expect(screen.queryByText(/中断请求已受理；优先消息已选中/)).toBeNull();
    expect(screen.getByText(/优先发送已取消 · 用户继续队列/)).toBeVisible();
  });

  it('leaves a user-moved Stop focus intact when a held original-input GET succeeds', async () => {
    data.chat = runningChat;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '停止优先于恢复' })
    ];
    api.submitInput.mockRejectedValueOnce(new Error('network down'));
    let resolveGet: ((value: unknown) => void) | undefined;
    api.getInput.mockImplementation(
      async () =>
        await new Promise((resolve) => {
          resolveGet = resolve;
        })
    );
    const user = userEvent.setup();
    renderWorkspace(runningChat);
    await user.type(screen.getByLabelText('给 恢复角色 发消息'), '停止优先于恢复');
    await user.click(screen.getByRole('button', { name: '中断并发送当前消息' }));
    await waitFor(() =>
      expect(
        screen.getByText('发送结果未确认：已保留原 input 身份和文本，请先核对原提交。')
      ).toBeVisible()
    );
    const pending = getPendingSubmission(chatValue.chatId)!;
    await user.click(screen.getByRole('button', { name: '核对原提交' }));
    await waitFor(() => expect(api.getInput).toHaveBeenCalledTimes(1));
    const stop = screen.getByRole('button', { name: '停止当前轮' });
    stop.focus();
    act(() => {
      resolveGet!(
        inputView({
          inputId: pending.inputId,
          text: '停止优先于恢复',
          status: 'pending'
        })
      );
    });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '继续中断并发送' })).toBeVisible()
    );
    expect(stop).toHaveFocus();
  });

  it('does not move focus in a switched chat when the old operation completes', async () => {
    data.chat = runningChat;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '旧聊天完成' })
    ];
    let resolveOld: ((value: unknown) => void) | undefined;
    api.interruptAndSend.mockImplementation(
      async () =>
        await new Promise((resolve) => {
          resolveOld = resolve;
        })
    );
    const user = userEvent.setup();
    const first = renderWorkspace(runningChat);
    await user.click(screen.getByRole('button', { name: '中断并发送：旧聊天完成' }));
    await waitFor(() => expect(api.interruptAndSend).toHaveBeenCalledTimes(1));
    const oldCall = api.interruptAndSend.mock.calls[0]!;
    cleanup();
    first.unmount();
    const chatB = {
      ...chatValue,
      chatId: '99999999-9999-4999-8999-999999999999',
      title: '新聊天',
      currentInputId: '88888888-8888-4888-8888-888888888888',
      currentExecutionId: '77777777-7777-4777-8777-777777777777',
      currentExecutionState: 'running' as const
    };
    data.chat = chatB;
    data.inputs = [
      inputView({
        inputId: chatB.currentInputId,
        chatId: chatB.chatId,
        text: '新聊天当前轮',
        status: 'running',
        queueOrder: 1
      })
    ];
    renderWorkspace(chatB);
    const newStop = screen.getByRole('button', { name: '停止当前轮' });
    newStop.focus();
    act(() => {
      resolveOld!(
        acceptedControl(chatValue.chatId, oldCall[1] as string, (oldCall[2] as { operationId: string }).operationId)
      );
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(newStop).toHaveFocus();
  });

  it('suppresses the old selection notice when cancellation arrives before the input refresh', async () => {
    data.chat = runningChat;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '事件先到' })
    ];
    api.interruptAndSend.mockImplementation(
      async (chatId: string, inputId: string, input: { operationId: string }) =>
        acceptedControl(chatId, inputId, input.operationId)
    );
    const user = userEvent.setup();
    const view = renderWorkspace(runningChat);
    await user.click(screen.getByRole('button', { name: '中断并发送：事件先到' }));
    await waitFor(() => expect(api.interruptAndSend).toHaveBeenCalledTimes(1));
    const operationId = (api.interruptAndSend.mock.calls[0]![2] as { operationId: string })
      .operationId;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '事件先到', priority: true })
    ];
    data.records = [
      {
        chatId: chatValue.chatId,
        sequence: 1,
        kind: 'input.priority',
        data: { inputId: P_INPUT, operationId, priority: 'selected' },
        createdAt: at
      }
    ];
    view.rerender(workspaceElement(runningChat));
    await waitFor(() =>
      expect(screen.getByText(/中断请求已受理；优先消息已选中/)).toBeVisible()
    );
    data.records = [
      ...data.records,
      {
        chatId: chatValue.chatId,
        sequence: 2,
        kind: 'queue.priority_cancelled',
        data: { inputIds: [P_INPUT], reasonCode: 'manual_resume' },
        createdAt: at
      }
    ];
    view.rerender(workspaceElement(runningChat));
    expect(screen.queryByText(/中断请求已受理；优先消息已选中/)).toBeNull();
  });

  it('does not let a historical cancellation suppress a legitimate reselection', async () => {
    data.chat = runningChat;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '重新选择' })
    ];
    api.interruptAndSend.mockImplementation(
      async (chatId: string, inputId: string, input: { operationId: string }) =>
        acceptedControl(chatId, inputId, input.operationId)
    );
    const user = userEvent.setup();
    const view = renderWorkspace(runningChat);
    await user.click(screen.getByRole('button', { name: '中断并发送：重新选择' }));
    await waitFor(() => expect(api.interruptAndSend).toHaveBeenCalledTimes(1));
    const operationId = (api.interruptAndSend.mock.calls[0]![2] as { operationId: string })
      .operationId;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '重新选择', priority: true })
    ];
    data.records = [
      {
        chatId: chatValue.chatId,
        sequence: 1,
        kind: 'queue.priority_cancelled',
        data: { inputIds: [P_INPUT], reasonCode: 'manual_resume' },
        createdAt: at
      },
      {
        chatId: chatValue.chatId,
        sequence: 2,
        kind: 'input.priority',
        data: { inputId: P_INPUT, operationId, priority: 'selected' },
        createdAt: at
      }
    ];
    view.rerender(workspaceElement(runningChat));
    expect(screen.getByText(/中断请求已受理；优先消息已选中/)).toBeVisible();
  });

  it('moves keyboard focus from a restored check action to the next recovery action', async () => {
    data.chat = runningChat;
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      })
    ];
    setPendingSubmission(chatValue.chatId, {
      inputId: P_INPUT,
      snapshot: '键盘核对',
      phase: 'unknown'
    });
    setPriorityControl({
      chatId: chatValue.chatId,
      inputId: P_INPUT,
      expectedCurrentInputId: EXPECTED,
      operationId: '99999999-9999-4999-8999-999999999999',
      phase: 'submit_unknown'
    });
    api.getInput.mockResolvedValue(
      inputView({ inputId: P_INPUT, text: '键盘核对', status: 'pending' })
    );
    const user = userEvent.setup();
    renderWorkspace(runningChat);
    const check = screen.getByRole('button', { name: '核对原提交' });
    check.focus();
    await user.keyboard('{Enter}');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '继续中断并发送' })).toBeVisible()
    );
    expect(
      screen.getByRole('button', { name: '继续中断并发送' })
    ).toHaveFocus();
  });

  it('moves keyboard focus from a restored continue action to Stop after delivery', async () => {
    data.chat = { ...runningChat, queuePaused: true };
    data.inputs = [
      inputView({
        inputId: A_INPUT,
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({ text: '键盘续送', priority: true })
    ];
    setPriorityControl({
      chatId: chatValue.chatId,
      inputId: P_INPUT,
      expectedCurrentInputId: EXPECTED,
      operationId: '99999999-9999-4999-8999-999999999999',
      phase: 'control_unknown'
    });
    api.interruptAndSend.mockImplementation(
      async (chatId: string, inputId: string, input: { operationId: string }) =>
        acceptedControl(chatId, inputId, input.operationId)
    );
    const user = userEvent.setup();
    renderWorkspace(data.chat);
    const continueAction = screen.getByRole('button', { name: '继续原中断请求' });
    continueAction.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(api.interruptAndSend).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(document.activeElement).toHaveAttribute('aria-label', '停止当前轮')
    );
  });

});

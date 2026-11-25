// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ChatInput,
  ChatLocalCommandReceipt,
  ChatRecord,
  ChatSummary,
  RoleSummary
} from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  runLocalCommand: vi.fn(),
  submitInput: vi.fn(),
  getProjectContext: vi.fn(),
  getDirectorySuggestions: vi.fn(),
  uploadAttachment: vi.fn(),
  getAttachment: vi.fn(),
  getExecution: vi.fn(),
  listAllRecords: vi.fn()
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
      runLocalCommand: api.runLocalCommand,
      submitInput: api.submitInput,
      getProjectContext: api.getProjectContext,
      getDirectorySuggestions: api.getDirectorySuggestions,
      uploadAttachment: api.uploadAttachment,
      getAttachment: api.getAttachment,
      getExecution: api.getExecution
    },
    listAllRecords: api.listAllRecords
  };
});

const data = vi.hoisted(() => ({
  refresh: vi.fn(async () => undefined),
  inputs: [] as import('../src/features/chat/types.js').ChatInput[],
  records: [] as ChatRecord[],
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
  chatId: '11111111-1111-4111-8111-111111111111',
  roleId: '22222222-2222-4222-8222-222222222222',
  title: '本机命令',
  status: 'active',
  queuePaused: false,
  settings: {},
  revision: 1,
  createdAt: '2026-11-24T00:00:00.000Z',
  updatedAt: '2026-11-24T00:00:00.000Z'
};

const role: RoleSummary = {
  roleId: chatValue.roleId,
  name: '命令角色',
  description: '',
  instructions: '',
  revision: 1,
  createdAt: '2026-11-24T00:00:00.000Z',
  updatedAt: '2026-11-24T00:00:00.000Z',
  archived: false,
  resources: [],
  missing: [],
  runnable: true
};

const COMMAND_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_CHAT = '44444444-4444-4444-8444-444444444444';
const at = '2026-11-24T00:00:00.000Z';

function chatInput(
  inputId: string,
  queueOrder: number,
  textValue: string,
  overrides: Partial<ChatInput> = {}
): ChatInput {
  return {
    inputId,
    chatId: chatValue.chatId,
    kind: 'message',
    text: textValue,
    status: 'succeeded',
    queueOrder,
    revision: 1,
    createdAt: at,
    updatedAt: at,
    ...overrides
  };
}

const helpResult = {
  command: 'help',
  commands: [
    { name: '/help', usage: '/help' },
    { name: '/status', usage: '/status' },
    { name: '/cd', usage: '/cd <path>' }
  ]
} as const;

const statusResult = {
  command: 'status',
  directory: '/tmp/work',
  queuePaused: true,
  pendingCount: 2,
  current: { kind: 'message', status: 'running', executionState: 'running' },
  nativeSession: 'recorded',
  modelOverride: true,
  thinkingOverride: false
} as const;

function localRecord(
  chatId: string,
  commandId: string,
  command: 'help' | 'status' = 'help',
  sequence = 7
): ChatRecord {
  return {
    chatId,
    sequence,
    kind: 'local_command',
    data: {
      schema: 'workbench.chat-local-command.v1',
      commandId,
      command,
      result: command === 'help' ? helpResult : statusResult
    },
    createdAt: at
  };
}

function receipt(
  chatId: string,
  commandId: string,
  command: 'help' | 'status' = 'help',
  status: 'accepted' | 'duplicate' = 'accepted',
  sequence = 7
): ChatLocalCommandReceipt {
  return {
    chatId,
    commandId,
    command,
    status,
    record: localRecord(chatId, commandId, command, sequence)
  };
}

const { ChatWorkspace } = await import('../src/features/chat/ChatWorkspace.js');
const { chatApi, ApiError } = await import('../src/shared/api/client.js');
const {
  clearChatDraft,
  loadChatDraft,
  updateChatDraft
} = await import('../src/features/chat/draft.js');
const {
  beginLocalCommandResubmit,
  clearLocalCommandIntent,
  clearLocalCommandIntents,
  findLocalCommandRecord,
  getLocalCommandIntent,
  isDefiniteLocalCommandRefusal,
  matchesLocalCommandReceipt,
  resetLocalCommandIntentMemory,
  setLocalCommandIntent
} = await import('../src/features/chat/localCommandIntent.js');
const {
  clearPendingSubmissions,
  getPendingSubmission
} = await import('../src/features/chat/pendingSubmissions.js');
const { clearPriorityControls } = await import('../src/features/chat/priorityControl.js');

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

function seedIntent(
  chatId: string,
  phase: 'submitting' | 'unknown' = 'submitting',
  commandId = COMMAND_ID,
  text = '/help',
  editId = 'edit-local'
) {
  return setLocalCommandIntent({
    chatId,
    commandId,
    text,
    command: 'help',
    draftEditId: editId,
    phase
  });
}

beforeEach(() => {
  window.sessionStorage.clear();
  clearPendingSubmissions();
  clearPriorityControls();
  clearLocalCommandIntents();
  clearChatDraft(chatValue.chatId);
  clearChatDraft(OTHER_CHAT);
  data.refresh.mockClear();
  data.inputs = [];
  data.records = [];
  data.chat = chatValue;
  api.runLocalCommand.mockReset();
  api.submitInput.mockReset();
  api.getProjectContext.mockReset().mockResolvedValue({ authorized: true });
  api.getDirectorySuggestions.mockReset().mockResolvedValue({
    chatId: chatValue.chatId,
    scope: 'authorized-roots',
    suggestions: [],
    truncated: false
  });
  api.uploadAttachment.mockReset();
  api.getAttachment.mockReset();
  api.getExecution.mockReset().mockResolvedValue({
    contractVersion: 'fixture',
    executionId: 'exec-effect',
    runtimeId: 'runtime-effect',
    state: 'running',
    requestedModel: { providerId: 'fixture', modelId: 'fixture' },
    lastEventSequence: 0
  });
  api.listAllRecords.mockReset().mockResolvedValue([]);
  fileStore.put.mockReset().mockResolvedValue(true);
  fileStore.get.mockReset();
  fileStore.delete.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  clearPendingSubmissions();
  clearPriorityControls();
  clearLocalCommandIntents();
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

describe('public local-command client admission', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function stubFetch(response: Response): Array<{ url: string; method: string; body?: string }> {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        ...(init?.body === undefined ? {} : { body: String(init.body) })
      });
      return response;
    }) as typeof fetch;
    return calls;
  }

  it('sends only commandId and raw text to the Chat local-commands route', async () => {
    const real = await vi.importActual<typeof import('../src/shared/api/client.js')>(
      '../src/shared/api/client.js'
    );
    const calls = stubFetch(
      new Response(JSON.stringify({ data: receipt(chatValue.chatId, COMMAND_ID) }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    );
    const result = await real.chatApi.runLocalCommand(chatValue.chatId, {
      commandId: COMMAND_ID,
      text: ' /help '
    });
    expect(result).toEqual(receipt(chatValue.chatId, COMMAND_ID));
    expect(calls).toEqual([
      {
        url: `/api/chats/${chatValue.chatId}/local-commands`,
        method: 'POST',
        body: JSON.stringify({ commandId: COMMAND_ID, text: ' /help ' })
      }
    ]);
    expect(calls[0]?.url).not.toContain('/inputs');
    expect(calls[0]?.url).not.toContain('/stop');
  });

  it('rejects loose 2xx, bare bodies and non-200 envelopes', async () => {
    const real = await vi.importActual<typeof import('../src/shared/api/client.js')>(
      '../src/shared/api/client.js'
    );
    stubFetch(
      new Response(JSON.stringify({ data: receipt(chatValue.chatId, COMMAND_ID) }), {
        status: 201,
        headers: { 'content-type': 'application/json' }
      })
    );
    await expect(
      real.chatApi.runLocalCommand(chatValue.chatId, { commandId: COMMAND_ID, text: '/help' })
    ).rejects.toMatchObject({
      name: 'ApiError',
      status: 201,
      reasonCode: 'local_command_response_invalid'
    });

    stubFetch(
      new Response(JSON.stringify(receipt(chatValue.chatId, COMMAND_ID)), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    );
    await expect(
      real.chatApi.runLocalCommand(chatValue.chatId, { commandId: COMMAND_ID, text: '/help' })
    ).rejects.toMatchObject({
      name: 'ApiError',
      status: 200,
      reasonCode: 'local_command_response_invalid'
    });

    stubFetch(
      new Response(JSON.stringify({ data: null }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    );
    await expect(
      real.chatApi.runLocalCommand(chatValue.chatId, { commandId: COMMAND_ID, text: '/help' })
    ).rejects.toMatchObject({
      name: 'ApiError',
      status: 200,
      reasonCode: 'local_command_response_invalid'
    });

    stubFetch(
      new Response(
        JSON.stringify({
          data: receipt(chatValue.chatId, COMMAND_ID),
          error: 'conflicting_success'
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    await expect(
      real.chatApi.runLocalCommand(chatValue.chatId, { commandId: COMMAND_ID, text: '/help' })
    ).rejects.toMatchObject({
      name: 'ApiError',
      status: 200,
      reasonCode: 'local_command_response_invalid'
    });
  });

  it('preserves structured E1 errors as ApiError reason codes', async () => {
    const real = await vi.importActual<typeof import('../src/shared/api/client.js')>(
      '../src/shared/api/client.js'
    );
    stubFetch(
      new Response(
        JSON.stringify({ error: 'local_command_unknown', message: 'The local command is not available.' }),
        { status: 400, headers: { 'content-type': 'application/json' } }
      )
    );
    await expect(
      real.chatApi.runLocalCommand(chatValue.chatId, { commandId: COMMAND_ID, text: '/deploy' })
    ).rejects.toMatchObject({
      name: 'ApiError',
      status: 400,
      reasonCode: 'local_command_unknown'
    });
  });
});

describe('local command intent identity', () => {
  it('persists one original intent per chat before any request', () => {
    expect(seedIntent(chatValue.chatId)).toBe(true);
    expect(getLocalCommandIntent(chatValue.chatId)).toMatchObject({
      commandId: COMMAND_ID,
      text: '/help',
      command: 'help',
      draftEditId: 'edit-local',
      phase: 'submitting'
    });
    expect(getLocalCommandIntent(OTHER_CHAT)).toBeNull();
    expect(
      window.sessionStorage.getItem(`workbench.chat-local-command.v1:${chatValue.chatId}`)
    ).not.toBeNull();
    expect(
      setLocalCommandIntent({
        chatId: chatValue.chatId,
        commandId: '55555555-5555-4555-8555-555555555555',
        text: '/status',
        command: 'status',
        draftEditId: 'edit-local',
        phase: 'submitting'
      })
    ).toBe(false);
    expect(getLocalCommandIntent(chatValue.chatId)?.commandId).toBe(COMMAND_ID);
  });

  it('turns a reloaded submitting intent into an unconfirmed intent without sending', async () => {
    window.sessionStorage.setItem(
      `workbench.chat-local-command.v1:${chatValue.chatId}`,
      JSON.stringify({
        chatId: chatValue.chatId,
        commandId: COMMAND_ID,
        text: '/help',
        command: 'help',
        draftEditId: 'edit-local',
        phase: 'submitting'
      })
    );
    vi.resetModules();
    const reloaded = await import('../src/features/chat/localCommandIntent.js');
    expect(reloaded.getLocalCommandIntent(chatValue.chatId)?.phase).toBe('unknown');
    expect(api.runLocalCommand).not.toHaveBeenCalled();
    reloaded.clearLocalCommandIntents();
  });

  it('requires a successful phase write before an explicit same-ID resubmit', () => {
    expect(seedIntent(chatValue.chatId, 'unknown')).toBe(true);
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key.startsWith('workbench.chat-local-command.v1:')) {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      }
      return original.call(this, key, value);
    });
    expect(beginLocalCommandResubmit(chatValue.chatId, COMMAND_ID)).toBe(false);
    expect(getLocalCommandIntent(chatValue.chatId)?.phase).toBe('unknown');
    vi.restoreAllMocks();
    expect(beginLocalCommandResubmit(chatValue.chatId, COMMAND_ID)).toBe(true);
    expect(getLocalCommandIntent(chatValue.chatId)?.phase).toBe('submitting');
  });

  it('distinguishes definite structured refusals from unknown outcomes', () => {
    expect(isDefiniteLocalCommandRefusal(400, 'local_command_invalid')).toBe(true);
    expect(isDefiniteLocalCommandRefusal(400, 'local_command_unknown')).toBe(true);
    expect(isDefiniteLocalCommandRefusal(400, 'invalid_request')).toBe(true);
    expect(isDefiniteLocalCommandRefusal(409, 'operation_conflict')).toBe(true);
    expect(isDefiniteLocalCommandRefusal(409, 'chat_archived')).toBe(true);
    expect(isDefiniteLocalCommandRefusal(503, 'chat_closed')).toBe(true);
    expect(isDefiniteLocalCommandRefusal(404, 'chat_not_found')).toBe(true);
    expect(isDefiniteLocalCommandRefusal(500, 'local_command_unknown')).toBe(false);
    expect(isDefiniteLocalCommandRefusal(400, 'local_command_response_invalid')).toBe(false);
    expect(isDefiniteLocalCommandRefusal(409, 'some_future_error')).toBe(false);
  });

  it('validates exact receipt and record identities', () => {
    const intent = {
      chatId: chatValue.chatId,
      commandId: COMMAND_ID,
      text: '/help',
      command: 'help' as const,
      draftEditId: 'edit-local',
      phase: 'submitting' as const
    };
    expect(matchesLocalCommandReceipt(receipt(chatValue.chatId, COMMAND_ID), intent)).toBe(true);
    expect(
      matchesLocalCommandReceipt(
        receipt(chatValue.chatId, COMMAND_ID, 'help', 'duplicate', 9),
        intent
      )
    ).toBe(true);
    expect(
      matchesLocalCommandReceipt(receipt(OTHER_CHAT, COMMAND_ID), intent)
    ).toBe(false);
    expect(
      matchesLocalCommandReceipt(receipt(chatValue.chatId, COMMAND_ID, 'status'), intent)
    ).toBe(false);
    expect(
      matchesLocalCommandReceipt(
        { ...receipt(chatValue.chatId, COMMAND_ID), status: 'accepted ' as 'accepted' },
        intent
      )
    ).toBe(false);
    const malformed = receipt(chatValue.chatId, COMMAND_ID);
    malformed.record.data = {
      ...malformed.record.data,
      result: { command: 'help', commands: [{ name: '/shell', usage: '/shell' }] }
    };
    expect(matchesLocalCommandReceipt(malformed, intent)).toBe(false);
    const partialHelp = receipt(chatValue.chatId, COMMAND_ID);
    partialHelp.record.data = {
      ...partialHelp.record.data,
      result: { command: 'help', commands: [{ name: '/help', usage: '/help' }] }
    };
    expect(matchesLocalCommandReceipt(partialHelp, intent)).toBe(false);
    const missingResult = receipt(chatValue.chatId, COMMAND_ID);
    missingResult.record.data = {
      schema: 'workbench.chat-local-command.v1',
      commandId: COMMAND_ID,
      command: 'help'
    };
    expect(matchesLocalCommandReceipt(missingResult, intent)).toBe(false);
  });

  it('finds only one exact authoritative record for read-only reconciliation', () => {
    const intent = {
      chatId: chatValue.chatId,
      commandId: COMMAND_ID,
      text: '/help',
      command: 'help' as const,
      draftEditId: 'edit-local',
      phase: 'unknown' as const
    };
    const record = localRecord(chatValue.chatId, COMMAND_ID);
    expect(findLocalCommandRecord([record], intent)).toMatchObject({
      status: 'one',
      record
    });
    expect(findLocalCommandRecord([], intent)).toEqual({ status: 'none' });
    expect(
      findLocalCommandRecord(
        [record, localRecord(chatValue.chatId, COMMAND_ID, 'help', 8)],
        intent
      )
    ).toEqual({ status: 'ambiguous' });
    expect(
      findLocalCommandRecord([localRecord(OTHER_CHAT, COMMAND_ID)], intent)
    ).toEqual({ status: 'none' });
    expect(
      findLocalCommandRecord([localRecord(chatValue.chatId, COMMAND_ID, 'status')], intent)
    ).toEqual({ status: 'none' });
  });
});

describe('chat local command Web flow', () => {
  it('posts exact /help once as a local command and renders the returned record', async () => {
    api.runLocalCommand.mockImplementation(async (chatId: string, input: { commandId: string; text: string }) =>
      receipt(chatId, input.commandId)
    );
    const user = userEvent.setup();
    renderWorkspace();
    await user.type(screen.getByLabelText('给 命令角色 发消息'), '/help');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(api.runLocalCommand).toHaveBeenCalledTimes(1));
    const [chatId, input] = api.runLocalCommand.mock.calls[0] as [
      string,
      { commandId: string; text: string }
    ];
    expect(chatId).toBe(chatValue.chatId);
    expect(input.text).toBe('/help');
    expect(input.commandId).toMatch(/^[0-9a-f-]{36}$/);
    expect(api.submitInput).not.toHaveBeenCalled();
    expect(getPendingSubmission(chatValue.chatId)).toBeNull();
    await waitFor(() => expect(screen.getByLabelText('给 命令角色 发消息')).toHaveValue(''));
    expect(loadChatDraft(chatValue.chatId).text).toBe('');
    expect(screen.getByLabelText('本机命令 /help')).toBeVisible();
    expect(screen.getByText('/cd <path>')).toBeVisible();
    expect(getLocalCommandIntent(chatValue.chatId)).toBeNull();
    expect(data.refresh).toHaveBeenCalled();
  });

  it('keeps the draft and pinned intent when the receipt is malformed, then resubmits the same ID explicitly', async () => {
    api.runLocalCommand.mockResolvedValueOnce({
      ...receipt(chatValue.chatId, COMMAND_ID),
      chatId: OTHER_CHAT
    });
    const user = userEvent.setup();
    renderWorkspace();
    await user.type(screen.getByLabelText('给 命令角色 发消息'), '/help');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(screen.getByText(/本机命令结果未确认/)).toBeVisible());
    expect(screen.getByLabelText('给 命令角色 发消息')).toHaveValue('/help');
    expect(getLocalCommandIntent(chatValue.chatId)).toMatchObject({
      phase: 'unknown',
      commandId: expect.any(String)
    });
    expect(screen.queryByLabelText('本机命令 /help')).toBeNull();

    await user.click(screen.getByRole('button', { name: '核对原命令' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '再次提交原命令' })).toBeVisible()
    );
    expect(api.runLocalCommand).toHaveBeenCalledTimes(1);
    const firstCommandId = getLocalCommandIntent(chatValue.chatId)!.commandId;
    api.runLocalCommand.mockImplementationOnce(async (chatId: string, input: { commandId: string }) =>
      receipt(chatId, input.commandId)
    );
    await user.click(screen.getByRole('button', { name: '再次提交原命令' }));
    await waitFor(() => expect(api.runLocalCommand).toHaveBeenCalledTimes(2));
    const [, resubmit] = api.runLocalCommand.mock.calls[1] as [
      string,
      { commandId: string; text: string }
    ];
    expect(resubmit).toEqual({ commandId: firstCommandId, text: '/help' });
    await waitFor(() => expect(screen.getByLabelText('本机命令 /help')).toBeVisible());
    expect(getLocalCommandIntent(chatValue.chatId)).toBeNull();
  });

  it('keeps a partial help success pinned instead of clearing the draft', async () => {
    api.runLocalCommand.mockResolvedValueOnce({
      ...receipt(chatValue.chatId, COMMAND_ID),
      record: {
        ...localRecord(chatValue.chatId, COMMAND_ID),
        data: {
          schema: 'workbench.chat-local-command.v1',
          commandId: COMMAND_ID,
          command: 'help',
          result: { command: 'help', commands: [{ name: '/help', usage: '/help' }] }
        }
      }
    });
    const user = userEvent.setup();
    renderWorkspace();
    await user.type(screen.getByLabelText('给 命令角色 发消息'), '/help');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(screen.getByText(/本机命令结果未确认/)).toBeVisible());
    expect(screen.getByLabelText('给 命令角色 发消息')).toHaveValue('/help');
    expect(getLocalCommandIntent(chatValue.chatId)?.phase).toBe('unknown');
    expect(screen.queryByLabelText('本机命令 /help')).toBeNull();
  });

  it('does not POST or lose the visible draft when the intent cannot be persisted', async () => {
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key.startsWith('workbench.chat-local-command.v1:')) {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      }
      return original.call(this, key, value);
    });
    const user = userEvent.setup();
    renderWorkspace();
    await user.type(screen.getByLabelText('给 命令角色 发消息'), '/help');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(screen.getByText(/未能保存原命令身份/)).toBeVisible());
    expect(api.runLocalCommand).not.toHaveBeenCalled();
    expect(api.submitInput).not.toHaveBeenCalled();
    expect(screen.getByLabelText('给 命令角色 发消息')).toHaveValue('/help');
  });

  it('clears a definite structured refusal without clearing the draft or auto-sending', async () => {
    api.runLocalCommand.mockRejectedValue(
      new ApiError(400, 'local_command_unknown', 'The local command is not available.')
    );
    const user = userEvent.setup();
    renderWorkspace();
    await user.type(screen.getByLabelText('给 命令角色 发消息'), '/help');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(screen.getByText(/本机命令未受理/)).toBeVisible());
    expect(getLocalCommandIntent(chatValue.chatId)).toBeNull();
    expect(screen.getByLabelText('给 命令角色 发消息')).toHaveValue('/help');
    expect(api.submitInput).not.toHaveBeenCalled();
    expect(api.runLocalCommand).toHaveBeenCalledTimes(1);
  });

  it('keeps a later edit when a valid receipt arrives late', async () => {
    let resolveReceipt: ((value: ChatLocalCommandReceipt) => void) | undefined;
    api.runLocalCommand.mockImplementation(
      () =>
        new Promise<ChatLocalCommandReceipt>((resolve) => {
          resolveReceipt = resolve;
        })
    );
    const user = userEvent.setup();
    renderWorkspace();
    await user.type(screen.getByLabelText('给 命令角色 发消息'), '/help');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(api.runLocalCommand).toHaveBeenCalledTimes(1));
    const commandId = (api.runLocalCommand.mock.calls[0]![1] as { commandId: string }).commandId;
    fireEvent.change(screen.getByLabelText('给 命令角色 发消息'), {
      target: { value: '/status later' }
    });
    await act(async () => {
      resolveReceipt?.(receipt(chatValue.chatId, commandId));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByLabelText('本机命令 /help')).toBeVisible());
    expect(screen.getByLabelText('给 命令角色 发消息')).toHaveValue('/status later');
    expect(getLocalCommandIntent(chatValue.chatId)).toBeNull();
  });

  it('keeps a same-text later edit when a valid receipt arrives late', async () => {
    let resolveReceipt: ((value: ChatLocalCommandReceipt) => void) | undefined;
    api.runLocalCommand.mockImplementation(
      () =>
        new Promise<ChatLocalCommandReceipt>((resolve) => {
          resolveReceipt = resolve;
        })
    );
    const user = userEvent.setup();
    renderWorkspace();
    await user.type(screen.getByLabelText('给 命令角色 发消息'), '/help');
    const submittedEditId = loadChatDraft(chatValue.chatId).editId;
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(api.runLocalCommand).toHaveBeenCalledTimes(1));
    const commandId = (api.runLocalCommand.mock.calls[0]![1] as { commandId: string }).commandId;
    fireEvent.change(screen.getByLabelText('给 命令角色 发消息'), {
      target: { value: '/status' }
    });
    fireEvent.change(screen.getByLabelText('给 命令角色 发消息'), {
      target: { value: '/help' }
    });
    expect(loadChatDraft(chatValue.chatId).editId).not.toBe(submittedEditId);
    await act(async () => {
      resolveReceipt?.(receipt(chatValue.chatId, commandId));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByLabelText('本机命令 /help')).toBeVisible());
    expect(screen.getByLabelText('给 命令角色 发消息')).toHaveValue('/help');
    expect(loadChatDraft(chatValue.chatId).text).toBe('/help');
    expect(getLocalCommandIntent(chatValue.chatId)).toBeNull();
  });

  it('keeps the draft pinned when a corrupt receipt arrives while intent storage is unavailable', async () => {
    let resolveReceipt: ((value: ChatLocalCommandReceipt) => void) | undefined;
    api.runLocalCommand.mockImplementation(
      () =>
        new Promise<ChatLocalCommandReceipt>((resolve) => {
          resolveReceipt = resolve;
        })
    );
    let failIntentStorage = false;
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (failIntentStorage && key.startsWith('workbench.chat-local-command.v1:')) {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      }
      return original.call(this, key, value);
    });
    const user = userEvent.setup();
    renderWorkspace();
    await user.type(screen.getByLabelText('给 命令角色 发消息'), '/help');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(api.runLocalCommand).toHaveBeenCalledTimes(1));
    failIntentStorage = true;
    await act(async () => {
      resolveReceipt?.({
        ...receipt(chatValue.chatId, COMMAND_ID),
        chatId: OTHER_CHAT
      });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText(/本机命令结果未确认/)).toBeVisible());
    expect(screen.getByLabelText('给 命令角色 发消息')).toHaveValue('/help');
    expect(loadChatDraft(chatValue.chatId).text).toBe('/help');
    expect(getLocalCommandIntent(chatValue.chatId)).toMatchObject({
      phase: 'unknown'
    });
  });

  it('does not POST on mount or reload and reconciles only with a matching authoritative record', async () => {
    updateChatDraft(chatValue.chatId, '/help');
    const editId = loadChatDraft(chatValue.chatId).editId!;
    seedIntent(chatValue.chatId, 'submitting', COMMAND_ID, '/help', editId);
    resetLocalCommandIntentMemory();
    expect(getLocalCommandIntent(chatValue.chatId)?.phase).toBe('unknown');
    api.listAllRecords.mockResolvedValue([localRecord(chatValue.chatId, COMMAND_ID)]);
    const user = userEvent.setup();
    renderWorkspace();
    expect(api.runLocalCommand).not.toHaveBeenCalled();
    expect(screen.getByText(/本机命令结果未确认/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: '核对原命令' }));
    await waitFor(() => expect(screen.getByLabelText('本机命令 /help')).toBeVisible());
    expect(api.runLocalCommand).not.toHaveBeenCalled();
    expect(api.listAllRecords).toHaveBeenCalledWith(chatValue.chatId);
    expect(getLocalCommandIntent(chatValue.chatId)).toBeNull();
    expect(loadChatDraft(chatValue.chatId).text).toBe('');
  });

  it('uses only read-only reconciliation for an archived pinned command', async () => {
    updateChatDraft(chatValue.chatId, '/help');
    const editId = loadChatDraft(chatValue.chatId).editId!;
    seedIntent(chatValue.chatId, 'unknown', COMMAND_ID, '/help', editId);
    const archived: ChatSummary = { ...chatValue, status: 'archived' };
    data.chat = archived;
    const user = userEvent.setup();
    renderWorkspace(archived);
    await user.click(screen.getByRole('button', { name: '核对原命令' }));
    await waitFor(() =>
      expect(
        screen.getByText('未找到原命令记录；此聊天已归档，只能只读核对。')
      ).toBeVisible()
    );
    expect(screen.queryByRole('button', { name: '再次提交原命令' })).toBeNull();
    expect(api.runLocalCommand).not.toHaveBeenCalled();
  });

  it('blocks local commands with refs and pending attachments without dropping them', async () => {
    updateChatDraft(chatValue.chatId, '/help', [{ relativePath: 'README.md' }]);
    const user = userEvent.setup();
    renderWorkspace();
    expect(screen.getByText(/本机命令不能附带项目引用或附件/)).toBeVisible();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    expect(api.runLocalCommand).not.toHaveBeenCalled();
    expect(loadChatDraft(chatValue.chatId).projectRefs).toEqual([
      { relativePath: 'README.md' }
    ]);
  });

  it('posts during a running, paused queue without an input or interrupt', async () => {
    const running: ChatSummary = {
      ...chatValue,
      queuePaused: true,
      currentInputId: '66666666-6666-4666-8666-666666666666',
      currentExecutionId: '77777777-7777-4777-8777-777777777777',
      currentExecutionState: 'running'
    };
    data.chat = running;
    api.runLocalCommand.mockImplementation(async (chatId: string, input: { commandId: string }) =>
      receipt(chatId, input.commandId, 'status')
    );
    const user = userEvent.setup();
    renderWorkspace(running);
    await user.type(screen.getByLabelText('给 命令角色 发消息'), '/status');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(api.runLocalCommand).toHaveBeenCalledTimes(1));
    expect(api.submitInput).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '停止当前轮' })).toBeEnabled();
    expect(screen.getByLabelText('本机命令 /status')).toBeVisible();
  });

  it('uses the ordinary send flow only after the explicit action for command-like text', async () => {
    api.submitInput.mockResolvedValue({
      inputId: '88888888-8888-4888-8888-888888888888',
      chatId: chatValue.chatId,
      status: 'accepted'
    });
    const user = userEvent.setup();
    renderWorkspace();
    await user.type(screen.getByLabelText('给 命令角色 发消息'), '/deploy now');
    expect(api.submitInput).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '作为普通消息发送' }));
    await waitFor(() => expect(api.submitInput).toHaveBeenCalledTimes(1));
    expect(api.runLocalCommand).not.toHaveBeenCalled();
    expect(api.submitInput.mock.calls[0]![1]).toMatchObject({
      kind: 'message',
      text: '/deploy now'
    });
  });

  it('does not allocate a second command on double activation', async () => {
    let resolveReceipt: ((value: ChatLocalCommandReceipt) => void) | undefined;
    api.runLocalCommand.mockImplementation(
      () =>
        new Promise<ChatLocalCommandReceipt>((resolve) => {
          resolveReceipt = resolve;
        })
    );
    const user = userEvent.setup();
    renderWorkspace();
    await user.type(screen.getByLabelText('给 命令角色 发消息'), '/help');
    const send = screen.getByRole('button', { name: '发送消息' });
    fireEvent.click(send);
    fireEvent.click(send);
    await waitFor(() => expect(api.runLocalCommand).toHaveBeenCalledTimes(1));
    const commandId = (api.runLocalCommand.mock.calls[0]![1] as { commandId: string }).commandId;
    await act(async () => {
      resolveReceipt?.(receipt(chatValue.chatId, commandId));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByLabelText('本机命令 /help')).toBeVisible());
  });

  it('clears in-flight local busy state on a chat switch without posting the old command elsewhere', async () => {
    let resolveReceipt: ((value: ChatLocalCommandReceipt) => void) | undefined;
    api.runLocalCommand.mockImplementation(
      () =>
        new Promise<ChatLocalCommandReceipt>((resolve) => {
          resolveReceipt = resolve;
        })
    );
    const user = userEvent.setup();
    const view = renderWorkspace();
    await user.type(screen.getByLabelText('给 命令角色 发消息'), '/help');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(api.runLocalCommand).toHaveBeenCalledTimes(1));
    const commandId = (api.runLocalCommand.mock.calls[0]![1] as { commandId: string }).commandId;
    const otherChat: ChatSummary = {
      ...chatValue,
      chatId: OTHER_CHAT,
      title: '切换后的聊天'
    };
    data.chat = otherChat;
    view.rerender(workspaceElement(otherChat));
    await user.type(screen.getByLabelText('给 命令角色 发消息'), '普通消息');
    expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled();
    expect(api.runLocalCommand).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveReceipt?.(receipt(chatValue.chatId, commandId));
      await Promise.resolve();
    });
    expect(getLocalCommandIntent(chatValue.chatId)).toBeNull();
    expect(loadChatDraft(OTHER_CHAT).text).toBe('普通消息');
  });

  it('isolates a pinned intent per chat and never replays it on a switch', async () => {
    updateChatDraft(OTHER_CHAT, '/help');
    const otherEdit = loadChatDraft(OTHER_CHAT).editId!;
    seedIntent(OTHER_CHAT, 'unknown', COMMAND_ID, '/help', otherEdit);
    const otherChat: ChatSummary = {
      ...chatValue,
      chatId: OTHER_CHAT,
      title: '另一个聊天'
    };
    const view = renderWorkspace(chatValue);
    expect(screen.queryByText(/本机命令结果未确认/)).toBeNull();
    expect(api.runLocalCommand).not.toHaveBeenCalled();
    view.rerender(workspaceElement(otherChat));
    await waitFor(() => expect(screen.getByText(/本机命令结果未确认/)).toBeVisible());
    expect(api.runLocalCommand).not.toHaveBeenCalled();
    expect(screen.getByLabelText('给 命令角色 发消息')).toHaveValue('/help');
  });

  it('does not move focus from Stop when a late receipt settles', async () => {
    const running: ChatSummary = {
      ...chatValue,
      currentInputId: '66666666-6666-4666-8666-666666666666',
      currentExecutionId: '77777777-7777-4777-8777-777777777777',
      currentExecutionState: 'running'
    };
    data.chat = running;
    let resolveReceipt: ((value: ChatLocalCommandReceipt) => void) | undefined;
    api.runLocalCommand.mockImplementation(
      () =>
        new Promise<ChatLocalCommandReceipt>((resolve) => {
          resolveReceipt = resolve;
        })
    );
    const user = userEvent.setup();
    renderWorkspace(running);
    await user.type(screen.getByLabelText('给 命令角色 发消息'), '/help');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(api.runLocalCommand).toHaveBeenCalledTimes(1));
    const commandId = (api.runLocalCommand.mock.calls[0]![1] as { commandId: string }).commandId;
    const stop = screen.getByRole('button', { name: '停止当前轮' });
    stop.focus();
    await act(async () => {
      resolveReceipt?.(receipt(chatValue.chatId, commandId));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByLabelText('本机命令 /help')).toBeVisible());
    expect(document.activeElement).toBe(stop);
  });

  it('does not re-read execution snapshots when only local command records arrive', async () => {
    const executionInput = chatInput(
      '99999999-9999-4999-8999-999999999999',
      1,
      'existing turn',
      {
        status: 'succeeded',
        executionId: 'exec-effect'
      }
    );
    data.inputs = [executionInput];
    data.records = [
      {
        chatId: chatValue.chatId,
        sequence: 1,
        kind: 'input.submitted',
        data: { inputId: executionInput.inputId },
        createdAt: at
      },
      {
        chatId: chatValue.chatId,
        sequence: 2,
        kind: 'terminal',
        data: { outcome: 'succeeded' },
        executionId: 'exec-effect',
        runtimeSequence: 1,
        createdAt: at
      }
    ];
    const view = renderWorkspace();
    await waitFor(() => expect(api.getExecution).toHaveBeenCalled());
    const baseline = api.getExecution.mock.calls.length;
    data.records = [
      ...data.records,
      localRecord(chatValue.chatId, COMMAND_ID, 'help', 3)
    ];
    view.rerender(workspaceElement());
    await act(async () => {
      await Promise.resolve();
    });
    expect(api.getExecution).toHaveBeenCalledTimes(baseline);
    data.records = [
      ...data.records,
      {
        chatId: chatValue.chatId,
        sequence: 4,
        kind: 'status',
        data: { phase: 'running' },
        executionId: 'exec-effect',
        runtimeSequence: 2,
        createdAt: at
      }
    ];
    view.rerender(workspaceElement());
    await waitFor(() =>
      expect(api.getExecution.mock.calls.length).toBeGreaterThan(baseline)
    );
  });

  it('places a command card between anchored turns instead of after later history', () => {
    const first = chatInput(
      'aaaaaaaa-1111-4111-8111-111111111111',
      1,
      'message first'
    );
    const second = chatInput(
      'bbbbbbbb-2222-4222-8222-222222222222',
      2,
      'message second'
    );
    data.inputs = [first, second];
    data.records = [
      {
        chatId: chatValue.chatId,
        sequence: 1,
        kind: 'input.submitted',
        data: { inputId: first.inputId },
        createdAt: at
      },
      localRecord(chatValue.chatId, COMMAND_ID, 'help', 2),
      {
        chatId: chatValue.chatId,
        sequence: 3,
        kind: 'input.submitted',
        data: { inputId: second.inputId },
        createdAt: at
      }
    ];
    renderWorkspace();
    const turns = [...document.querySelectorAll('.turn-group')];
    const card = document.querySelector('.local-command');
    expect(turns).toHaveLength(2);
    expect(card).not.toBeNull();
    expect(
      turns[0]!.compareDocumentPosition(card!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      card!.compareDocumentPosition(turns[1]!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it('labels an idle status snapshot as recorded and not as a running queue', () => {
    const idle = localRecord(chatValue.chatId, COMMAND_ID, 'status', 1);
    idle.data = {
      ...idle.data,
      result: {
        ...statusResult,
        queuePaused: false,
        current: null
      }
    };
    data.records = [idle];
    renderWorkspace();
    expect(screen.getByText('记录时快照')).toBeVisible();
    expect(screen.getByText('未暂停')).toBeVisible();
    expect(screen.queryByText('运行中')).toBeNull();
  });

  it('returns focus to the composer after a pointer local-command success', async () => {
    api.runLocalCommand.mockImplementation(
      async (chatId: string, input: { commandId: string }) =>
        receipt(chatId, input.commandId)
    );
    const user = userEvent.setup();
    renderWorkspace();
    await user.type(screen.getByLabelText('给 命令角色 发消息'), '/help');
    const send = screen.getByRole('button', { name: '发送消息' });
    send.focus();
    await user.click(send);
    await waitFor(() => expect(screen.getByLabelText('本机命令 /help')).toBeVisible());
    await waitFor(() =>
      expect(screen.getByLabelText('给 命令角色 发消息')).toHaveFocus()
    );
  });

  it('returns focus to the composer after an ordinary opt-in send', async () => {
    api.submitInput.mockImplementation(
      async (
        chatId: string,
        input: { inputId: string; text: string; kind: string }
      ) => ({
        inputId: input.inputId,
        chatId,
        status: 'accepted' as const
      })
    );
    const user = userEvent.setup();
    renderWorkspace();
    await user.type(screen.getByLabelText('给 命令角色 发消息'), '/deploy now');
    const optIn = screen.getByRole('button', { name: '作为普通消息发送' });
    optIn.focus();
    await user.click(optIn);
    await waitFor(() =>
      expect(screen.getByLabelText('给 命令角色 发消息')).toHaveValue('')
    );
    await waitFor(() =>
      expect(screen.getByLabelText('给 命令角色 发消息')).toHaveFocus()
    );
    expect(api.submitInput).toHaveBeenCalledTimes(1);
  });

  it('blocks explicit resend while another ordinary submission owns the write', async () => {
    updateChatDraft(chatValue.chatId, '/help');
    const editId = loadChatDraft(chatValue.chatId).editId!;
    seedIntent(chatValue.chatId, 'unknown', COMMAND_ID, '/help', editId);
    let resolveSubmit: ((value: unknown) => void) | undefined;
    api.submitInput.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSubmit = resolve;
        })
    );
    const user = userEvent.setup();
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '核对原命令' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '再次提交原命令' })).toBeVisible()
    );
    const textarea = screen.getByLabelText('给 命令角色 发消息');
    await user.clear(textarea);
    await user.type(textarea, 'ordinary owner');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(api.submitInput).toHaveBeenCalledTimes(1));
    const resend = screen.getByRole('button', { name: '再次提交原命令' });
    expect(resend).toBeDisabled();
    fireEvent.click(resend);
    expect(api.runLocalCommand).not.toHaveBeenCalled();
    await act(async () => {
      resolveSubmit?.({
        inputId: '99999999-9999-4999-8999-999999999999',
        chatId: chatValue.chatId,
        status: 'accepted'
      });
      await Promise.resolve();
    });
  });

  it('rechecks the recorded miss before an explicit same-ID resend', async () => {
    updateChatDraft(chatValue.chatId, '/help');
    const editId = loadChatDraft(chatValue.chatId).editId!;
    seedIntent(chatValue.chatId, 'unknown', COMMAND_ID, '/help', editId);
    api.listAllRecords.mockResolvedValue([]);
    const user = userEvent.setup();
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '核对原命令' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '再次提交原命令' })).toBeVisible()
    );
    api.listAllRecords.mockResolvedValue([
      localRecord(chatValue.chatId, COMMAND_ID)
    ]);
    await user.click(screen.getByRole('button', { name: '再次提交原命令' }));
    await waitFor(() => expect(screen.getByLabelText('本机命令 /help')).toBeVisible());
    expect(api.runLocalCommand).not.toHaveBeenCalled();
    expect(getLocalCommandIntent(chatValue.chatId)).toBeNull();
  });


  it('returns focus to the composer after an explicit same-ID resend settles', async () => {
    updateChatDraft(chatValue.chatId, '/help');
    const editId = loadChatDraft(chatValue.chatId).editId!;
    seedIntent(chatValue.chatId, 'unknown', COMMAND_ID, '/help', editId);
    let resolveReceipt: ((value: ChatLocalCommandReceipt) => void) | undefined;
    api.listAllRecords.mockResolvedValue([]);
    const user = userEvent.setup();
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '核对原命令' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '再次提交原命令' })).toBeVisible()
    );
    api.runLocalCommand.mockImplementation(
      () =>
        new Promise<ChatLocalCommandReceipt>((resolve) => {
          resolveReceipt = resolve;
        })
    );
    const resend = screen.getByRole('button', { name: '再次提交原命令' });
    resend.focus();
    await user.click(resend);
    await waitFor(() => expect(api.runLocalCommand).toHaveBeenCalledTimes(1));
    const commandId = (api.runLocalCommand.mock.calls[0]![1] as { commandId: string }).commandId;
    await act(async () => {
      resolveReceipt?.(receipt(chatValue.chatId, commandId));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByLabelText('本机命令 /help')).toBeVisible());
    await waitFor(() =>
      expect(screen.getByLabelText('给 命令角色 发消息')).toHaveFocus()
    );
  });


  it('does not resend if an ordinary submission starts during the read-only recheck', async () => {
    updateChatDraft(chatValue.chatId, '/help');
    const editId = loadChatDraft(chatValue.chatId).editId!;
    seedIntent(chatValue.chatId, 'unknown', COMMAND_ID, '/help', editId);
    api.listAllRecords.mockResolvedValueOnce([]);
    let resolveRecheck: ((value: ChatRecord[]) => void) | undefined;
    api.listAllRecords.mockImplementationOnce(
      () =>
        new Promise<ChatRecord[]>((resolve) => {
          resolveRecheck = resolve;
        })
    );
    let resolveSubmit: ((value: unknown) => void) | undefined;
    api.submitInput.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSubmit = resolve;
        })
    );
    const user = userEvent.setup();
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '核对原命令' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '再次提交原命令' })).toBeVisible()
    );
    await user.click(screen.getByRole('button', { name: '再次提交原命令' }));
    const textarea = screen.getByLabelText('给 命令角色 发消息');
    await user.clear(textarea);
    await user.type(textarea, 'ordinary race');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() => expect(api.submitInput).toHaveBeenCalledTimes(1));
    await act(async () => {
      resolveRecheck?.([]);
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.getByText(/未再次提交原命令/)).toBeVisible()
    );
    expect(api.runLocalCommand).not.toHaveBeenCalled();
    await act(async () => {
      resolveSubmit?.({
        inputId: '77777777-7777-4777-8777-777777777777',
        chatId: chatValue.chatId,
        status: 'accepted'
      });
      await Promise.resolve();
    });
  });

  it('does not resend after the chat unmounts during the recheck', async () => {
    updateChatDraft(chatValue.chatId, '/help');
    const editId = loadChatDraft(chatValue.chatId).editId!;
    seedIntent(chatValue.chatId, 'unknown', COMMAND_ID, '/help', editId);
    api.listAllRecords.mockResolvedValueOnce([]);
    let resolveRecheck: ((value: ChatRecord[]) => void) | undefined;
    api.listAllRecords.mockImplementationOnce(
      () =>
        new Promise<ChatRecord[]>((resolve) => {
          resolveRecheck = resolve;
        })
    );
    const user = userEvent.setup();
    const view = renderWorkspace();
    await user.click(screen.getByRole('button', { name: '核对原命令' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '再次提交原命令' })).toBeVisible()
    );
    await user.click(screen.getByRole('button', { name: '再次提交原命令' }));
    view.unmount();
    await act(async () => {
      resolveRecheck?.([]);
      await Promise.resolve();
    });
    expect(api.runLocalCommand).not.toHaveBeenCalled();
  });

  it('hands focus from a check action when SSE settles before the read-only query', async () => {
    updateChatDraft(chatValue.chatId, '/help');
    const editId = loadChatDraft(chatValue.chatId).editId!;
    seedIntent(chatValue.chatId, 'unknown', COMMAND_ID, '/help', editId);
    let resolveCheck: ((value: ChatRecord[]) => void) | undefined;
    api.listAllRecords.mockImplementationOnce(
      () =>
        new Promise<ChatRecord[]>((resolve) => {
          resolveCheck = resolve;
        })
    );
    const user = userEvent.setup();
    const view = renderWorkspace();
    const check = screen.getByRole('button', { name: '核对原命令' });
    check.focus();
    await user.click(check);
    data.records = [localRecord(chatValue.chatId, COMMAND_ID)];
    view.rerender(workspaceElement());
    await waitFor(() => expect(screen.getByLabelText('本机命令 /help')).toBeVisible());
    await waitFor(() =>
      expect(screen.getByLabelText('给 命令角色 发消息')).toHaveFocus()
    );
    await act(async () => {
      resolveCheck?.([localRecord(chatValue.chatId, COMMAND_ID)]);
      await Promise.resolve();
    });
    expect(api.runLocalCommand).not.toHaveBeenCalled();
  });

  it('leaves manually focused Stop alone when SSE settles the check first', async () => {
    const running: ChatSummary = {
      ...chatValue,
      currentInputId: '66666666-6666-4666-8666-666666666666',
      currentExecutionId: '77777777-7777-4777-8777-777777777777',
      currentExecutionState: 'running'
    };
    data.chat = running;
    updateChatDraft(chatValue.chatId, '/help');
    const editId = loadChatDraft(chatValue.chatId).editId!;
    seedIntent(chatValue.chatId, 'unknown', COMMAND_ID, '/help', editId);
    let resolveCheck: ((value: ChatRecord[]) => void) | undefined;
    api.listAllRecords.mockImplementationOnce(
      () =>
        new Promise<ChatRecord[]>((resolve) => {
          resolveCheck = resolve;
        })
    );
    const user = userEvent.setup();
    const view = renderWorkspace(running);
    await user.click(screen.getByRole('button', { name: '核对原命令' }));
    const stop = screen.getByRole('button', { name: '停止当前轮' });
    stop.focus();
    data.records = [localRecord(chatValue.chatId, COMMAND_ID)];
    view.rerender(workspaceElement(running));
    await waitFor(() => expect(screen.getByLabelText('本机命令 /help')).toBeVisible());
    expect(document.activeElement).toBe(stop);
    await act(async () => {
      resolveCheck?.([]);
      await Promise.resolve();
    });
  });


  it('does not steal focus back when the user left the check action for blank body', async () => {
    const running: ChatSummary = {
      ...chatValue,
      currentInputId: '66666666-6666-4666-8666-666666666666',
      currentExecutionId: '77777777-7777-4777-8777-777777777777',
      currentExecutionState: 'running'
    };
    data.chat = running;
    updateChatDraft(chatValue.chatId, '/help');
    const editId = loadChatDraft(chatValue.chatId).editId!;
    seedIntent(chatValue.chatId, 'unknown', COMMAND_ID, '/help', editId);
    let resolveCheck: ((value: ChatRecord[]) => void) | undefined;
    api.listAllRecords.mockImplementationOnce(
      () =>
        new Promise<ChatRecord[]>((resolve) => {
          resolveCheck = resolve;
        })
    );
    const user = userEvent.setup();
    const view = renderWorkspace(running);
    const check = screen.getByRole('button', { name: '核对原命令' });
    check.focus();
    await user.click(check);
    const stop = screen.getByRole('button', { name: '停止当前轮' });
    stop.focus();
    expect(document.activeElement).toBe(stop);
    const meta = document.querySelector('.chat-header__meta');
    expect(meta).not.toBeNull();
    fireEvent.pointerDown(meta!);
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    data.records = [localRecord(chatValue.chatId, COMMAND_ID)];
    view.rerender(workspaceElement(running));
    await waitFor(() => expect(screen.getByLabelText('本机命令 /help')).toBeVisible());
    expect(document.activeElement).toBe(document.body);
    await act(async () => {
      resolveCheck?.([]);
      await Promise.resolve();
    });
    expect(api.runLocalCommand).not.toHaveBeenCalled();
    expect(api.submitInput).not.toHaveBeenCalled();
  });

});

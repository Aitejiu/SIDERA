// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { chatApi } from '../src/shared/api/client.js';
import type {
  ChatInput,
  ChatRecord,
  ChatSummary,
  RoleSummary
} from '../src/features/chat/types.js';

const { ChatWorkspace } = await import('../src/features/chat/ChatWorkspace.js');

const at = '2026-11-22T00:00:00.000Z';
const chatId = 'directory-readback-chat';
const role: RoleSummary = {
  roleId: 'directory-readback-role',
  name: '目录回读角色',
  description: '',
  instructions: '',
  revision: 1,
  createdAt: at,
  updatedAt: at,
  archived: false,
  resources: [],
  missing: [],
  runnable: true
};
const chatA: ChatSummary = {
  chatId,
  roleId: role.roleId,
  title: '目录回读',
  status: 'active',
  queuePaused: false,
  settings: {},
  directory: '/authorized/old-cwd',
  revision: 1,
  createdAt: at,
  updatedAt: at
};
const chatB: ChatSummary = {
  ...chatA,
  directory: '/authorized/new-cwd',
  updatedAt: '2026-11-22T00:00:02.000Z'
};
const pendingInput: ChatInput = {
  inputId: 'readback-command',
  chatId,
  kind: 'directory_command',
  text: '/cd ../next',
  status: 'pending',
  queueOrder: 1,
  revision: 1,
  createdAt: at,
  updatedAt: at
};
const succeededInput: ChatInput = {
  ...pendingInput,
  status: 'succeeded',
  revision: 2,
  updatedAt: '2026-11-22T00:00:02.000Z'
};
const directoryEvent: ChatRecord = {
  chatId,
  sequence: 1,
  kind: 'directory.reconciled',
  data: { inputId: pendingInput.inputId, toDirectory: '/event-body-is-not-authority' },
  createdAt: at
};

beforeEach(() => {
  vi.spyOn(chatApi, 'getChat')
    .mockResolvedValueOnce(chatA)
    .mockResolvedValue(chatB);
  vi.spyOn(chatApi, 'listInputs')
    .mockResolvedValueOnce([pendingInput])
    .mockResolvedValue([succeededInput]);
  vi.spyOn(chatApi, 'getRecords').mockResolvedValue({
    records: [directoryEvent],
    nextSequence: 1,
    hasMore: false
  });
  vi.spyOn(chatApi, 'getProjectContext')
    .mockResolvedValueOnce({ authorized: false })
    .mockResolvedValue({ authorized: true });
  vi.spyOn(chatApi, 'submitInput').mockResolvedValue({
    inputId: pendingInput.inputId,
    chatId,
    status: 'accepted'
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 }))
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function Harness() {
  const [chat, setChat] = useState<ChatSummary>(chatA);
  return (
    <ChatWorkspace
      chat={chat}
      role={role}
      configs={[]}
      onChatChanged={setChat}
      onArchive={async () => undefined}
    />
  );
}

describe('chat directory pagination readback', () => {
  it('converges the same input and cwd through authority GETs and refetches authorization', async () => {
    render(<Harness />);

    await waitFor(() =>
      expect(screen.getByText('当前目录：/authorized/new-cwd')).toBeVisible()
    );
    expect(screen.getByText('目录已切换')).toBeVisible();
    expect(screen.getByText('/cd ../next')).toBeVisible();
    expect(screen.queryByText('/event-body-is-not-authority')).toBeNull();
    await waitFor(() => expect(chatApi.getProjectContext).toHaveBeenCalledTimes(2));
    expect(chatApi.getProjectContext).toHaveBeenNthCalledWith(1, chatId);
    expect(chatApi.getProjectContext).toHaveBeenNthCalledWith(2, chatId);
    expect(chatApi.submitInput).not.toHaveBeenCalled();
  });
});

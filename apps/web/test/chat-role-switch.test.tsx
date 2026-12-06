// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, chatApi } from '../src/shared/api/client.js';
import { ChatWorkspace } from '../src/features/chat/ChatWorkspace.js';
import { roleSwitchEligibility } from '../src/features/chat/ChatRolePicker.js';
import {
  clearRoleSwitchIntents,
  getRoleSwitchIntent,
  setRoleSwitchIntent
} from '../src/features/chat/roleSwitchIntent.js';
import type {
  ChatInput,
  ChatRecord,
  ChatSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../src/features/chat/types.js';

const at = '2026-11-26T00:00:00.000Z';
const chatId = '11111111-1111-4111-8111-111111111111';
const roleAId = '22222222-2222-4222-8222-222222222222';
const roleBId = '33333333-3333-4333-8333-333333333333';
const roleCId = '44444444-4444-4444-8444-444444444444';
const roleDId = '55555555-5555-4555-8555-555555555555';
const roleEId = '66666666-6666-4666-8666-666666666666';
const configAId = '77777777-7777-4777-8777-777777777777';
const configBId = '88888888-8888-4888-8888-888888888888';
const configCId = '99999999-9999-4999-8999-999999999999';
const configDId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const configEId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function role(
  roleId: string,
  name: string,
  runtimeConfigId: string,
  overrides: Partial<RoleSummary> = {}
): RoleSummary {
  return {
    roleId,
    name,
    description: `${name} 描述`,
    instructions: '',
    revision: 1,
    createdAt: at,
    updatedAt: at,
    archived: false,
    runtimeConfigId,
    model: { providerId: 'provider', modelId: name },
    thinking: { variant: 'max' },
    resources: [],
    missing: [],
    runnable: true,
    ...overrides
  };
}

const roleA = role(roleAId, '角色 A', configAId);
const roleB = role(roleBId, '角色 B', configBId);
const roleC = role(roleCId, '角色 C', configCId);
const roleD = role(roleDId, '角色 D', configDId, { archived: true });
const roleE = role(roleEId, '角色 E', configEId, { runnable: false });

function config(
  runtimeConfigId: string,
  name: string,
  runtimeId: string
): RuntimeConfigSummary {
  return {
    runtimeConfigId,
    name,
    description: '',
    runtimeId,
    revision: 1,
    createdAt: at,
    updatedAt: at,
    archived: false,
    credentialIds: [],
    missing: [],
    runnable: true
  };
}

const configs = [
  config(configAId, '配置 A', 'runtime-1'),
  config(configBId, '配置 B', 'runtime-1'),
  config(configCId, '配置 C', 'runtime-2'),
  config(configDId, '配置 D', 'runtime-1'),
  config(configEId, '配置 E', 'runtime-1')
];

const runtimes: readonly RuntimeInstallation[] = [
  {
    runtimeId: 'runtime-1',
    kind: 'opencode',
    executablePath: '/opt/opencode',
    version: 'v1.0.0',
    capabilities: {},
    registeredAt: at
  },
  {
    runtimeId: 'runtime-2',
    kind: 'codex',
    executablePath: '/opt/codex',
    version: 'v6.0.0',
    capabilities: {},
    registeredAt: at
  }
];

const chatA: ChatSummary = {
  chatId,
  roleId: roleAId,
  title: '首轮切换',
  status: 'active',
  queuePaused: false,
  settings: {
    model: { providerId: 'provider', modelId: 'override-A', variant: 'high' },
    thinking: { variant: 'high' }
  },
  revision: 1,
  createdAt: at,
  updatedAt: at
};

const chatB: ChatSummary = {
  ...chatA,
  roleId: roleBId,
  settings: {},
  revision: 2,
  updatedAt: '2026-11-26T00:00:01.000Z'
};

let currentChat: ChatSummary;
let inputs: readonly ChatInput[];
let records: readonly ChatRecord[];
let lastOperationId = '';
let lastRequestRevision = 0;

function roleSwitchRecord(operationId: string): ChatRecord {
  return {
    chatId,
    sequence: 1,
    kind: 'chat.role_switched',
    data: {
      operationId,
      fromRoleId: roleAId,
      toRoleId: roleBId,
      fromRevision: 1,
      revision: 2,
      targetRoleRevision: 1,
      runtimeId: 'runtime-1'
    },
    createdAt: at
  };
}

function deferredGetChat(): {
  readonly gates: Array<(chat: ChatSummary) => void>;
  readonly calls: () => number;
} {
  let calls = 0;
  const gates: Array<(chat: ChatSummary) => void> = [];
  vi.spyOn(chatApi, 'getChat').mockImplementation(async () => {
    calls += 1;
    if (calls === 1) return currentChat;
    return new Promise<ChatSummary>((resolve) => gates.push(resolve));
  });
  return { gates, calls: () => calls };
}

beforeEach(() => {
  window.sessionStorage.clear();
  clearRoleSwitchIntents();
  currentChat = chatA;
  inputs = [];
  records = [];
  lastOperationId = '';
  lastRequestRevision = 0;
  vi.spyOn(chatApi, 'getChat').mockImplementation(async () => currentChat);
  vi.spyOn(chatApi, 'listInputs').mockImplementation(async () => inputs);
  vi.spyOn(chatApi, 'getRecords').mockImplementation(async () => ({
    records,
    nextSequence: records.at(-1)?.sequence ?? 0,
    hasMore: false
  }));
  vi.spyOn(chatApi, 'getProjectContext').mockResolvedValue({ authorized: false });
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 })
    )
  );
});

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  clearRoleSwitchIntents();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function Harness() {
  const [chat, setChat] = useState<ChatSummary>(chatA);
  const activeRole = [roleA, roleB, roleC, roleD, roleE].find(
    (candidate) => candidate.roleId === chat.roleId
  );
  return (
    <ChatWorkspace
      chat={chat}
      role={activeRole}
      roles={[roleA, roleB, roleC, roleD, roleE]}
      configs={configs}
      runtimes={runtimes}
      onChatChanged={setChat}
      onArchive={async () => undefined}
    />
  );
}

async function openPicker() {
  fireEvent.click(screen.getByRole('button', { name: '聊天菜单' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '更换智能体' }));
  await waitFor(() =>
    expect(screen.getByRole('dialog', { name: '更换智能体' })).toBeVisible()
  );
}

describe('first-turn role switch', () => {
  it('filters candidates by exact runtime installation and commits once without optimistic role change', async () => {
    const switchSpy = vi
      .spyOn(chatApi, 'switchChatRole')
      .mockImplementation(async (_chatId, request) => {
        lastOperationId = request.operationId;
        lastRequestRevision = request.expectedRevision;
        currentChat = chatB;
        return {
          operationId: request.operationId,
          chatId,
          status: 'accepted',
          fromRoleId: roleAId,
          toRoleId: roleBId,
          targetRoleRevision: 1,
          runtimeId: 'runtime-1',
          revision: 2
        };
      });

    render(<Harness />);
    const box = screen.getByRole('textbox', { name: '给 角色 A 发消息' });
    fireEvent.change(box, { target: { value: '保留的首条草稿' } });
    await openPicker();

    expect(screen.getByRole('dialog', { name: '更换智能体' })).toBeVisible();
    expect(screen.getAllByText('角色 A').length).toBeGreaterThan(0);
    expect(screen.getByRole('radio', { name: /角色 B/ })).toBeEnabled();
    expect(screen.getByRole('radio', { name: /角色 C/ })).toBeEnabled();
    expect(screen.getByText('跨 Runtime · 自动衔接历史')).toBeVisible();
    expect(screen.queryByRole('radio', { name: /角色 D/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: /角色 E/ })).not.toBeInTheDocument();
    expect(screen.getByText(/2 个智能体因归档或不可运行不可选/)).toBeVisible();
    expect(screen.getByText(/清除本对话的模型\/思考覆盖/)).toBeVisible();
    expect(switchSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '确认更换' })).toBeDisabled();

    fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }));

    await waitFor(() => expect(switchSpy).toHaveBeenCalledTimes(1));
    expect(lastRequestRevision).toBe(1);
    expect(lastOperationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );
    expect(switchSpy).toHaveBeenCalledWith(chatId, {
      operationId: lastOperationId,
      expectedRevision: 1,
      roleId: roleBId
    });
    await waitFor(() => expect(screen.getAllByText('角色 B').length).toBeGreaterThan(0));
    expect(screen.queryByText(/override-A/)).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: '给 角色 B 发消息' })).toHaveValue(
      '保留的首条草稿'
    );
    expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled();
    expect(screen.queryByText(/更换智能体待核对/)).not.toBeInTheDocument();
  });

  it('commits a cross-runtime switch and renders the default-view handoff divider', async () => {
    const chatC: ChatSummary = {
      ...chatA,
      roleId: roleCId,
      settings: {},
      revision: 2,
      updatedAt: '2026-11-26T00:00:02.000Z'
    };
    records = [
      {
        chatId,
        sequence: 1,
        kind: 'chat.runtime_handoff',
        data: {
          reason: 'runtime_switched',
          fromRuntimeId: 'runtime-1',
          toRuntimeId: 'runtime-2'
        },
        createdAt: at
      }
    ];
    const switchSpy = vi
      .spyOn(chatApi, 'switchChatRole')
      .mockImplementation(async (_chatId, request) => {
        lastOperationId = request.operationId;
        currentChat = chatC;
        return {
          operationId: request.operationId,
          chatId,
          status: 'accepted',
          fromRoleId: roleAId,
          toRoleId: roleCId,
          targetRoleRevision: 1,
          runtimeId: 'runtime-2',
          revision: 2
        };
      });

    render(<Harness />);
    await openPicker();
    fireEvent.click(screen.getByRole('radio', { name: /角色 C/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }));

    await waitFor(() => expect(switchSpy).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getAllByText('角色 C').length).toBeGreaterThan(0)
    );
    expect(getRoleSwitchIntent(chatId)).toBeNull();
    expect(
      screen.getByText('已切换至 Codex CLI · 已自动衔接前序对话')
    ).toBeVisible();
  });

  it('does not apply a success receipt until the authoritative Chat reaches its revision', async () => {
    const switchSpy = vi
      .spyOn(chatApi, 'switchChatRole')
      .mockImplementation(async (_chatId, request) => {
        lastOperationId = request.operationId;
        return {
          operationId: request.operationId,
          chatId,
          status: 'accepted',
          fromRoleId: roleAId,
          toRoleId: roleBId,
          targetRoleRevision: 1,
          runtimeId: 'runtime-1',
          revision: 2
        };
      });

    render(<Harness />);
    await openPicker();
    fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }));

    await waitFor(() => expect(switchSpy).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(
        screen.getAllByText(/权威聊天回读尚未确认|等待聊天权威回读/).length
      ).toBeGreaterThan(0)
    );
    expect(screen.getAllByText('角色 A').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '聊天菜单' }));
    expect(screen.getByRole('menuitem', { name: '本轮设置' })).toBeDisabled();
    expect(screen.getByRole('menuitem', { name: '更换智能体' })).toBeDisabled();
    fireEvent.keyDown(document, { key: 'Escape' });

    currentChat = chatB;
    fireEvent.click(screen.getByRole('button', { name: '核对原切换' }));
    await waitFor(() => expect(screen.getAllByText('角色 B').length).toBeGreaterThan(0));
    expect(switchSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled();
  });

  it('does not send a selection captured before the authoritative Chat revision changed', async () => {
    const switchSpy = vi.spyOn(chatApi, 'switchChatRole');
    const onChatChanged = vi.fn();
    const rendered = render(
      <ChatWorkspace
        chat={chatA}
        role={roleA}
        roles={[roleA, roleB]}
        configs={configs}
        onChatChanged={onChatChanged}
        onArchive={async () => undefined}
      />
    );
    await openPicker();
    fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
    const moved: ChatSummary = {
      ...chatA,
      title: '首轮切换 v2',
      revision: 2,
      updatedAt: '2026-11-26T00:00:02.000Z'
    };
    currentChat = moved;
    rendered.rerender(
      <ChatWorkspace
        chat={moved}
        role={roleA}
        roles={[roleA, roleB]}
        configs={configs}
        onChatChanged={onChatChanged}
        onArchive={async () => undefined}
      />
    );
    await waitFor(() => expect(screen.getByText('首轮切换 v2')).toBeVisible());
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('聊天在面板打开后已变化')
    );
    expect(switchSpy).not.toHaveBeenCalled();
  });

  it('does not reuse a target role after that target revision changed under the open panel', async () => {
    const switchSpy = vi.spyOn(chatApi, 'switchChatRole');
    const onChatChanged = vi.fn();
    const rendered = render(
      <ChatWorkspace
        chat={chatA}
        role={roleA}
        roles={[roleA, roleB]}
        configs={configs}
        onChatChanged={onChatChanged}
        onArchive={async () => undefined}
      />
    );
    await openPicker();
    fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
    const roleB2 = { ...roleB, revision: 2, updatedAt: '2026-11-26T00:00:02.000Z' };
    rendered.rerender(
      <ChatWorkspace
        chat={chatA}
        role={roleA}
        roles={[roleA, roleB2]}
        configs={configs}
        onChatChanged={onChatChanged}
        onArchive={async () => undefined}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('目标智能体在面板打开后已变化')
    );
    expect(switchSpy).not.toHaveBeenCalled();
  });

  it('keeps the pending identity when a success receipt is followed by a readback 403', async () => {
    let readbackFails = false;
    vi.spyOn(chatApi, 'getChat').mockImplementation(async () => {
      if (readbackFails) throw new ApiError(403, 'forbidden', 'readback denied');
      return currentChat;
    });
    const switchSpy = vi
      .spyOn(chatApi, 'switchChatRole')
      .mockImplementation(async (_chatId, request) => {
        readbackFails = true;
        return {
          operationId: request.operationId,
          chatId,
          status: 'accepted',
          fromRoleId: roleAId,
          toRoleId: roleBId,
          targetRoleRevision: 1,
          runtimeId: 'runtime-1',
          revision: 2
        };
      });
    render(<Harness />);
    await openPicker();
    fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }));
    await waitFor(() => expect(switchSpy).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog', { name: '更换智能体' })).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getAllByText(/权威回读失败/).length).toBeGreaterThan(0)
    );
    expect(getRoleSwitchIntent(chatId)?.phase).toBe('awaiting_readback');
    expect(screen.getByText('角色 A')).toBeVisible();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
  });

  it('keeps an unknown intent, then settles only from the exact role_switched record and one read-only check', async () => {
    const switchSpy = vi
      .spyOn(chatApi, 'switchChatRole')
      .mockImplementation(async (_chatId, request) => {
        lastOperationId = request.operationId;
        throw new TypeError('synthetic network loss');
      });
    render(<Harness />);
    await openPicker();
    fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }));

    await waitFor(() => expect(switchSpy).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getAllByText(/结果未确认/).length).toBeGreaterThan(0)
    );
    expect(screen.getAllByText('角色 A').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();

    currentChat = chatB;
    records = [roleSwitchRecord(lastOperationId)];
    fireEvent.click(screen.getByRole('button', { name: '核对原切换' }));
    await waitFor(() => expect(screen.getAllByText('角色 B').length).toBeGreaterThan(0));
    expect(switchSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled();
  });

  it('does not settle an unknown intent from a wrong-version role_switched record', async () => {
    const switchSpy = vi
      .spyOn(chatApi, 'switchChatRole')
      .mockImplementation(async (_chatId, request) => {
        lastOperationId = request.operationId;
        throw new TypeError('synthetic network loss');
      });
    render(<Harness />);
    await openPicker();
    fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }));
    await waitFor(() => expect(switchSpy).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getAllByText(/结果未确认/).length).toBeGreaterThan(0)
    );
    currentChat = chatB;
    const exact = roleSwitchRecord(lastOperationId);
    records = [
      {
        ...exact,
        data: { ...exact.data, fromRevision: 0, revision: 1 }
      }
    ];
    fireEvent.click(screen.getByRole('button', { name: '核对原切换' }));
    await waitFor(() =>
      expect(screen.getAllByText(/权威回读尚未确认|只读核对失败/).length).toBeGreaterThan(0)
    );
    expect(screen.getAllByText('角色 A').length).toBeGreaterThan(0);
    expect(getRoleSwitchIntent(chatId)?.phase).toBe('unknown');

    records = [exact];
    fireEvent.click(screen.getByRole('button', { name: '核对原切换' }));
    await waitFor(() => expect(screen.getAllByText('角色 B').length).toBeGreaterThan(0));
    expect(switchSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects a mismatched receipt and settles only from the exact Chat record', async () => {
    const switchSpy = vi
      .spyOn(chatApi, 'switchChatRole')
      .mockImplementation(async (_chatId, request) => {
        lastOperationId = request.operationId;
        return {
          operationId: request.operationId,
          chatId,
          status: 'accepted',
          fromRoleId: roleAId,
          toRoleId: roleCId,
          targetRoleRevision: 1,
          runtimeId: 'runtime-1',
          revision: 2
        };
      });
    render(<Harness />);
    await openPicker();
    fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }));
    await waitFor(() => expect(switchSpy).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getAllByText(/回执与本地操作不一致/).length).toBeGreaterThan(0)
    );
    expect(screen.getAllByText('角色 A').length).toBeGreaterThan(0);
    expect(getRoleSwitchIntent(chatId)?.phase).toBe('unknown');

    currentChat = chatB;
    records = [roleSwitchRecord(lastOperationId)];
    fireEvent.click(screen.getByRole('button', { name: '核对原切换' }));
    await waitFor(() => expect(screen.getAllByText('角色 B').length).toBeGreaterThan(0));
    expect(switchSpy).toHaveBeenCalledTimes(1);
  });

  it('does not settle an inflated receipt revision and only accepts the exact next revision', async () => {
    const switchSpy = vi
      .spyOn(chatApi, 'switchChatRole')
      .mockImplementation(async (_chatId, request) => {
        lastOperationId = request.operationId;
        return {
          operationId: request.operationId,
          chatId,
          status: 'accepted',
          fromRoleId: roleAId,
          toRoleId: roleBId,
          targetRoleRevision: 1,
          runtimeId: 'runtime-1',
          revision: 3
        };
      });
    render(<Harness />);
    await openPicker();
    fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }));
    await waitFor(() => expect(switchSpy).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getAllByText(/回执与本地操作不一致/).length).toBeGreaterThan(0)
    );
    expect(screen.getAllByText('角色 A').length).toBeGreaterThan(0);
    expect(getRoleSwitchIntent(chatId)?.phase).toBe('unknown');
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();

    currentChat = chatB;
    records = [roleSwitchRecord(lastOperationId)];
    fireEvent.click(screen.getByRole('button', { name: '核对原切换' }));
    await waitFor(() => expect(screen.getAllByText('角色 B').length).toBeGreaterThan(0));
    expect(switchSpy).toHaveBeenCalledTimes(1);
  });

  it.each(['queue_not_empty', 'unknown_pending', 'control_pending'])(
    'settles the exact 409 %s refusal and unlocks',
    async (code) => {
      const switchSpy = vi
        .spyOn(chatApi, 'switchChatRole')
        .mockRejectedValue(new ApiError(409, code, `refused-${code}`));
      render(<Harness />);
      await openPicker();
      fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
      fireEvent.click(screen.getByRole('button', { name: '确认更换' }));
      await waitFor(() => expect(switchSpy).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(screen.getByRole('alert')).toHaveTextContent(`refused-${code}`)
      );
      expect(getRoleSwitchIntent(chatId)).toBeNull();
      expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled();
    }
  );

  it('does not settle a known reason code with the wrong HTTP status', async () => {
    const switchSpy = vi
      .spyOn(chatApi, 'switchChatRole')
      .mockRejectedValue(new ApiError(403, 'revision_conflict', 'mismatched status'));
    render(<Harness />);
    await openPicker();
    fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }));
    await waitFor(() => expect(switchSpy).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getAllByText(/结果未确认/).length).toBeGreaterThan(0)
    );
    expect(getRoleSwitchIntent(chatId)?.phase).toBe('unknown');
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
  });

  it('keeps the pending lock when the tuple cannot be removed after readback', async () => {
    vi.spyOn(chatApi, 'switchChatRole').mockImplementation(async (_chatId, request) => {
      currentChat = chatB;
      return {
        operationId: request.operationId,
        chatId,
        status: 'accepted',
        fromRoleId: roleAId,
        toRoleId: roleBId,
        targetRoleRevision: 1,
        runtimeId: 'runtime-1',
        revision: 2
      };
    });
    const originalRemove = Storage.prototype.removeItem;
    let removeCalls = 0;
    const removeSpy = vi
      .spyOn(Storage.prototype, 'removeItem')
      .mockImplementation(function (this: Storage, key: string) {
        removeCalls += 1;
        if (removeCalls === 1) throw new Error('quota');
        originalRemove.call(this, key);
      });
    render(<Harness />);
    await openPicker();
    fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('本地待定状态未能清除')
    );
    expect(getRoleSwitchIntent(chatId)?.phase).toBe('awaiting_readback');
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();

    removeSpy.mockRestore();
    fireEvent.click(screen.getByRole('button', { name: '核对原切换' }));
    await waitFor(() => expect(screen.getAllByText('角色 B').length).toBeGreaterThan(0));
    expect(getRoleSwitchIntent(chatId)).toBeNull();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled();
  });

  it('keeps the lock and allows replay when a definite refusal cannot clear the tuple', async () => {
    const switchSpy = vi
      .spyOn(chatApi, 'switchChatRole')
      .mockRejectedValue(new ApiError(409, 'chat_busy', 'busy refusal'));
    const originalRemove = Storage.prototype.removeItem;
    let removeCalls = 0;
    const removeSpy = vi
      .spyOn(Storage.prototype, 'removeItem')
      .mockImplementation(function (this: Storage, key: string) {
        removeCalls += 1;
        if (removeCalls === 1) throw new Error('quota');
        originalRemove.call(this, key);
      });
    render(<Harness />);
    await openPicker();
    fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('本地待定状态未能清除')
    );
    expect(getRoleSwitchIntent(chatId)).not.toBeNull();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();

    removeSpy.mockRestore();
    fireEvent.click(screen.getByRole('button', { name: '显式重放原切换' }));
    await waitFor(() => expect(switchSpy).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('聊天当前有输入或执行占用')
    );
    expect(getRoleSwitchIntent(chatId)).toBeNull();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled();
  });

  it('settles an old inflated receipt tuple from an exact record', async () => {
    const operationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    setRoleSwitchIntent({
      chatId,
      operationId,
      expectedRevision: 1,
      fromRoleId: roleAId,
      toRoleId: roleBId,
      runtimeId: 'runtime-1',
      phase: 'awaiting_readback',
      receiptRevision: 3
    });
    currentChat = chatB;
    records = [roleSwitchRecord(operationId)];
    const switchSpy = vi.spyOn(chatApi, 'switchChatRole');
    render(<Harness />);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '核对原切换' })).toBeVisible()
    );
    fireEvent.click(screen.getByRole('button', { name: '核对原切换' }));
    await waitFor(() => expect(screen.getAllByText('角色 B').length).toBeGreaterThan(0));
    expect(getRoleSwitchIntent(chatId)).toBeNull();
    expect(switchSpy).not.toHaveBeenCalled();
  });

  it('offers explicit replay when an awaiting-readback tuple cannot settle from records', async () => {
    const operationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    setRoleSwitchIntent({
      chatId,
      operationId,
      expectedRevision: 1,
      fromRoleId: roleAId,
      toRoleId: roleBId,
      runtimeId: 'runtime-1',
      phase: 'awaiting_readback',
      receiptRevision: 3
    });
    currentChat = chatB;
    records = [];
    render(<Harness />);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '核对原切换' })).toBeVisible()
    );
    fireEvent.click(screen.getByRole('button', { name: '核对原切换' }));
    await waitFor(() =>
      expect(screen.getAllByText(/权威回读尚未确认/).length).toBeGreaterThan(0)
    );
    expect(screen.getByRole('button', { name: '显式重放原切换' })).toBeVisible();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
    expect(getRoleSwitchIntent(chatId)?.phase).toBe('awaiting_readback');
  });

  it('does not treat a generic 4xx as a definite refusal', async () => {
    const switchSpy = vi
      .spyOn(chatApi, 'switchChatRole')
      .mockRejectedValue(new ApiError(403, 'forbidden', 'denied'));
    render(<Harness />);
    await openPicker();
    fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }));
    await waitFor(() => expect(switchSpy).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getAllByText(/结果未确认/).length).toBeGreaterThan(0)
    );
    expect(getRoleSwitchIntent(chatId)?.phase).toBe('unknown');
    expect(screen.getAllByText('角色 A').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
  });

  it('maps a definite refusal without changing role or draft', async () => {
    const switchSpy = vi
      .spyOn(chatApi, 'switchChatRole')
      .mockRejectedValue(new ApiError(409, 'queue_paused', '队列已暂停'));
    render(<Harness />);
    const box = screen.getByRole('textbox', { name: '给 角色 A 发消息' });
    fireEvent.change(box, { target: { value: '不被拒绝清掉' } });
    await openPicker();
    fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }));

    await waitFor(() => expect(switchSpy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('队列已暂停，先恢复队列再更换。'));
    expect(screen.queryByRole('dialog', { name: '更换智能体' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重新选择' }));
    await waitFor(() =>
      expect(screen.getByRole('dialog', { name: '更换智能体' })).toBeVisible()
    );
    expect(screen.getByRole('radio', { name: /角色 B/ })).toBeChecked();
    expect(screen.getByRole('button', { name: '确认更换' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.getByRole('textbox', { name: '给 角色 A 发消息' })).toHaveValue('不被拒绝清掉');
  });

  it('sends zero role-switch POSTs when tab storage rejects the pending tuple', async () => {
    const switchSpy = vi.spyOn(chatApi, 'switchChatRole');
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    render(<Harness />);
    await openPicker();
    fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('无法保存切换待定状态')
    );
    expect(switchSpy).not.toHaveBeenCalled();
    setItem.mockRestore();
  });

  it('does not allocate a second operation on double confirm', async () => {
    let resolveSwitch!: (value: {
      operationId: string;
      chatId: string;
      status: 'accepted';
      fromRoleId: string;
      toRoleId: string;
      targetRoleRevision: number;
      runtimeId: string;
      revision: number;
    }) => void;
    const switchSpy = vi.spyOn(chatApi, 'switchChatRole').mockImplementation(
      async (_chatId, request) =>
        new Promise((resolve) => {
          lastOperationId = request.operationId;
          resolveSwitch = resolve;
        })
    );
    render(<Harness />);
    await openPicker();
    fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
    const confirm = screen.getByRole('button', { name: '确认更换' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(switchSpy).toHaveBeenCalledTimes(1));
    resolveSwitch({
      operationId: lastOperationId,
      chatId,
      status: 'accepted',
      fromRoleId: roleAId,
      toRoleId: roleBId,
      targetRoleRevision: 1,
      runtimeId: 'runtime-1',
      revision: 2
    });
    currentChat = chatB;
    await waitFor(() => expect(screen.getAllByText('角色 B').length).toBeGreaterThan(0));
    expect(switchSpy).toHaveBeenCalledTimes(1);
  });

  it('closes with Escape and returns focus to the chat menu trigger', async () => {
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: '聊天菜单' });
    trigger.focus();
    await openPicker();
    expect(screen.getByRole('dialog', { name: '更换智能体' })).toBeVisible();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '关闭更换智能体' })).toHaveFocus()
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '更换智能体' })).not.toBeInTheDocument()
    );
    expect(trigger).toHaveFocus();
  });

  it('does not open the picker when a slow Chat GET resolves after Escape', async () => {
    const gate = deferredGetChat();
    render(<Harness />);
    await waitFor(() => expect(screen.getByRole('textbox')).toBeVisible());
    const trigger = screen.getByRole('button', { name: '聊天菜单' });
    trigger.focus();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitem', { name: '更换智能体' }));
    await waitFor(() => expect(gate.gates.length).toBe(1));
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(trigger).toHaveFocus());
    gate.gates[0]!(chatA);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByRole('dialog', { name: '更换智能体' })).not.toBeInTheDocument();
  });

  it('does not open the picker over settings when the slow Chat GET resolves', async () => {
    const gate = deferredGetChat();
    render(<Harness />);
    await waitFor(() => expect(screen.getByRole('textbox')).toBeVisible());
    fireEvent.click(screen.getByRole('button', { name: '聊天菜单' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '更换智能体' }));
    await waitFor(() => expect(gate.gates.length).toBe(1));
    fireEvent.click(screen.getByRole('menuitem', { name: '本轮设置' }));
    await waitFor(() =>
      expect(screen.getByRole('dialog', { name: '模型与思考覆盖' })).toBeVisible()
    );
    gate.gates[0]!(chatA);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByRole('dialog', { name: '更换智能体' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: '模型与思考覆盖' })).toBeVisible();
  });

  it('does not steal focus when the slow Chat GET resolves after focusing the editor', async () => {
    const gate = deferredGetChat();
    render(<Harness />);
    await waitFor(() => expect(screen.getByRole('textbox')).toBeVisible());
    fireEvent.click(screen.getByRole('button', { name: '聊天菜单' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '更换智能体' }));
    await waitFor(() => expect(gate.gates.length).toBe(1));
    const box = screen.getByRole('textbox', { name: '给 角色 A 发消息' });
    box.focus();
    fireEvent.mouseDown(box);
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    gate.gates[0]!(chatA);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByRole('dialog', { name: '更换智能体' })).not.toBeInTheDocument();
    expect(box).toHaveFocus();
  });

  it('does not open the picker when a retry GET resolves after Escape', async () => {
    const switchSpy = vi
      .spyOn(chatApi, 'switchChatRole')
      .mockRejectedValue(new ApiError(409, 'chat_busy', 'busy refusal'));
    const getChatSpy = vi.spyOn(chatApi, 'getChat').mockResolvedValue(currentChat);
    render(<Harness />);
    await openPicker();
    fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '重新选择' })).toBeVisible()
    );
    const gates: Array<(chat: ChatSummary) => void> = [];
    getChatSpy.mockImplementation(
      async () => new Promise<ChatSummary>((resolve) => gates.push(resolve))
    );
    fireEvent.click(screen.getByRole('button', { name: '重新选择' }));
    await waitFor(() => expect(gates.length).toBe(1));
    fireEvent.keyDown(document, { key: 'Escape' });
    gates[0]!(chatA);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByRole('dialog', { name: '更换智能体' })).not.toBeInTheDocument();
    expect(switchSpy).toHaveBeenCalledTimes(1);
  });

  it('does not steal focus when a retry GET resolves after focusing the editor', async () => {
    const switchSpy = vi
      .spyOn(chatApi, 'switchChatRole')
      .mockRejectedValue(new ApiError(409, 'chat_busy', 'busy refusal'));
    const getChatSpy = vi.spyOn(chatApi, 'getChat').mockResolvedValue(currentChat);
    render(<Harness />);
    await openPicker();
    fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '重新选择' })).toBeVisible()
    );
    const gates: Array<(chat: ChatSummary) => void> = [];
    getChatSpy.mockImplementation(
      async () => new Promise<ChatSummary>((resolve) => gates.push(resolve))
    );
    fireEvent.click(screen.getByRole('button', { name: '重新选择' }));
    await waitFor(() => expect(gates.length).toBe(1));
    const box = screen.getByRole('textbox', { name: '给 角色 A 发消息' });
    box.focus();
    fireEvent.mouseDown(box);
    gates[0]!(chatA);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByRole('dialog', { name: '更换智能体' })).not.toBeInTheDocument();
    expect(box).toHaveFocus();
    expect(switchSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps editor focus when retry activation leaves document.activeElement at BODY', async () => {
    const switchSpy = vi
      .spyOn(chatApi, 'switchChatRole')
      .mockRejectedValue(new ApiError(409, 'chat_busy', 'busy refusal'));
    const getChatSpy = vi.spyOn(chatApi, 'getChat').mockResolvedValue(currentChat);
    render(<Harness />);
    await openPicker();
    fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '重新选择' })).toBeVisible()
    );
    const gates: Array<(chat: ChatSummary) => void> = [];
    getChatSpy.mockImplementation(
      async () => new Promise<ChatSummary>((resolve) => gates.push(resolve))
    );
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    fireEvent.click(screen.getByRole('button', { name: '重新选择' }));
    expect(document.activeElement).toBe(document.body);
    await waitFor(() => expect(gates.length).toBe(1));
    const box = screen.getByRole('textbox', { name: '给 角色 A 发消息' });
    box.focus();
    fireEvent.mouseDown(box);
    gates[0]!(chatA);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByRole('dialog', { name: '更换智能体' })).not.toBeInTheDocument();
    expect(box).toHaveFocus();
    expect(switchSpy).toHaveBeenCalledTimes(1);
  });

  it('still opens the picker from retry when the interaction remains active', async () => {
    const switchSpy = vi
      .spyOn(chatApi, 'switchChatRole')
      .mockRejectedValue(new ApiError(409, 'chat_busy', 'busy refusal'));
    const getChatSpy = vi.spyOn(chatApi, 'getChat').mockResolvedValue(currentChat);
    render(<Harness />);
    await openPicker();
    fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '重新选择' })).toBeVisible()
    );
    const gates: Array<(chat: ChatSummary) => void> = [];
    getChatSpy.mockImplementation(
      async () => new Promise<ChatSummary>((resolve) => gates.push(resolve))
    );
    fireEvent.click(screen.getByRole('button', { name: '重新选择' }));
    await waitFor(() => expect(gates.length).toBe(1));
    gates[0]!(chatA);
    await waitFor(() =>
      expect(screen.getByRole('dialog', { name: '更换智能体' })).toBeVisible()
    );
    expect(screen.getByRole('radio', { name: /角色 B/ })).toBeChecked();
    expect(switchSpy).toHaveBeenCalledTimes(1);
  });

  it('clears the old pending notice after an explicit replay refusal settles', async () => {
    const switchSpy = vi
      .spyOn(chatApi, 'switchChatRole')
      .mockRejectedValueOnce(new TypeError('synthetic network loss'))
      .mockRejectedValueOnce(new ApiError(409, 'chat_busy', 'busy refusal'));
    render(<Harness />);
    await openPicker();
    fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }));
    await waitFor(() =>
      expect(screen.getAllByText(/结果未确认/).length).toBeGreaterThan(0)
    );
    fireEvent.click(screen.getByRole('button', { name: '核对原切换' }));
    await waitFor(() =>
      expect(screen.getAllByText(/权威回读尚未确认|只读核对失败/).length).toBeGreaterThan(0)
    );
    fireEvent.click(screen.getByRole('button', { name: '显式重放原切换' }));
    await waitFor(() => expect(switchSpy).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('聊天当前有输入或执行占用')
    );
    expect(screen.queryByText(/原操作保留/)).not.toBeInTheDocument();
    expect(getRoleSwitchIntent(chatId)).toBeNull();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled();
  });

  it('hard-blocks used, paused, archived and cross-install states in the browser-known eligibility', () => {
    const paused = roleSwitchEligibility(
      { ...chatA, queuePaused: true },
      roleA,
      [roleA, roleB],
      configs,
      []
    );
    expect(paused.allowed).toBe(false);
    expect(paused.reason).toContain('队列已暂停');

    const archived = roleSwitchEligibility(
      { ...chatA, status: 'archived' },
      roleA,
      [roleA, roleB],
      configs,
      []
    );
    expect(archived.allowed).toBe(false);
    expect(archived.reason).toContain('归档');

    const used = roleSwitchEligibility(chatA, roleA, [roleA, roleB], configs, [
      {
        inputId: 'used-input',
        chatId,
        kind: 'message',
        text: '已经发送',
        status: 'succeeded',
        queueOrder: 1,
        revision: 1,
        createdAt: at,
        updatedAt: at
      }
    ]);
    expect(used.allowed).toBe(true);

    const pending = roleSwitchEligibility(chatA, roleA, [roleA, roleB], configs, [
      {
        inputId: 'pending-input',
        chatId,
        kind: 'message',
        text: '还在运行',
        status: 'running',
        queueOrder: 1,
        revision: 1,
        createdAt: at,
        updatedAt: at
      }
    ]);
    expect(pending.allowed).toBe(false);
    expect(pending.reason).toContain('未完成的消息');

    const cross = roleSwitchEligibility(chatA, roleA, [roleA, roleB, roleC, roleD, roleE], configs, []);
    expect(cross.candidates.map((candidate) => candidate.roleId)).toEqual([
      roleBId,
      roleCId
    ]);
    expect(cross.filteredCount).toBe(2);
  });

  it('replays the exact original tuple once without allocating a new operation id', async () => {
    const switchSpy = vi
      .spyOn(chatApi, 'switchChatRole')
      .mockImplementation(async (_chatId, request) => {
        lastOperationId = request.operationId;
        throw new TypeError('synthetic network loss');
      });
    render(<Harness />);
    await openPicker();
    fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }));
    await waitFor(() => expect(switchSpy).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getAllByText(/结果未确认/).length).toBeGreaterThan(0)
    );

    switchSpy.mockImplementation(async (_chatId, request) => {
      currentChat = chatB;
      return {
        operationId: request.operationId,
        chatId,
        status: 'duplicate',
        fromRoleId: roleAId,
        toRoleId: roleBId,
        targetRoleRevision: 1,
        runtimeId: 'runtime-1',
        revision: 2
      };
    });
    fireEvent.click(screen.getByRole('button', { name: '显式重放原切换' }));
    await waitFor(() => expect(switchSpy).toHaveBeenCalledTimes(2));
    expect(switchSpy.mock.calls[0]?.[1].operationId).toBe(lastOperationId);
    expect(switchSpy.mock.calls[1]?.[1].operationId).toBe(lastOperationId);
    await waitFor(() => expect(screen.getAllByText('角色 B').length).toBeGreaterThan(0));
    expect(switchSpy).toHaveBeenCalledTimes(2);
  });

  it('does not publish a late result into another chat or steal its state', async () => {
    let resolveSwitch!: (value: {
      operationId: string;
      chatId: string;
      status: 'accepted';
      fromRoleId: string;
      toRoleId: string;
      targetRoleRevision: number;
      runtimeId: string;
      revision: number;
    }) => void;
    const switchSpy = vi.spyOn(chatApi, 'switchChatRole').mockImplementation(
      async (_chatId, request) =>
        new Promise((resolve) => {
          lastOperationId = request.operationId;
          resolveSwitch = resolve;
        })
    );
    const onChatChanged = vi.fn();
    const rendered = render(
      <ChatWorkspace
        chat={chatA}
        role={roleA}
        roles={[roleA, roleB]}
        configs={configs}
        onChatChanged={onChatChanged}
        onArchive={async () => undefined}
      />
    );
    await openPicker();
    fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }));
    await waitFor(() => expect(switchSpy).toHaveBeenCalledTimes(1));

    const otherChat: ChatSummary = {
      ...chatA,
      chatId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      title: '另一个聊天'
    };
    currentChat = otherChat;
    rendered.rerender(
      <ChatWorkspace
        chat={otherChat}
        role={roleA}
        roles={[roleA, roleB]}
        configs={configs}
        onChatChanged={onChatChanged}
        onArchive={async () => undefined}
      />
    );
    resolveSwitch({
      operationId: lastOperationId,
      chatId,
      status: 'accepted',
      fromRoleId: roleAId,
      toRoleId: roleBId,
      targetRoleRevision: 1,
      runtimeId: 'runtime-1',
      revision: 2
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(
      onChatChanged.mock.calls.some(
        ([next]) => next.chatId === chatId && next.roleId === roleBId
      )
    ).toBe(false);
    expect(getRoleSwitchIntent(chatId)).not.toBeNull();
  });

  it('turns an ownerless submitting intent into unknown, then replays the same ID after Chat revision moved', async () => {
    let releaseFirst!: (value: {
      operationId: string;
      chatId: string;
      status: 'accepted';
      fromRoleId: string;
      toRoleId: string;
      targetRoleRevision: number;
      runtimeId: string;
      revision: number;
    }) => void;
    const switchSpy = vi
      .spyOn(chatApi, 'switchChatRole')
      .mockImplementationOnce(
        async (_chatId, request) =>
          new Promise((resolve) => {
            lastOperationId = request.operationId;
            releaseFirst = resolve;
          })
      )
      .mockImplementation(async (_chatId, request) => ({
        operationId: request.operationId,
        chatId,
        status: 'duplicate',
        fromRoleId: roleAId,
        toRoleId: roleBId,
        targetRoleRevision: 1,
        runtimeId: 'runtime-1',
        revision: 2
      }));
    const first = render(
      <ChatWorkspace
        chat={chatA}
        role={roleA}
        roles={[roleA, roleB]}
        configs={configs}
        onChatChanged={vi.fn()}
        onArchive={async () => undefined}
      />
    );
    await openPicker();
    fireEvent.click(screen.getByRole('radio', { name: /角色 B/ }));
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }));
    await waitFor(() => expect(switchSpy).toHaveBeenCalledTimes(1));
    first.unmount();
    expect(getRoleSwitchIntent(chatId)?.phase).toBe('unknown');

    currentChat = chatB;
    const second = render(
      <ChatWorkspace
        chat={chatB}
        role={roleB}
        roles={[roleA, roleB]}
        configs={configs}
        onChatChanged={vi.fn()}
        onArchive={async () => undefined}
      />
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '显式重放原切换' })).toBeVisible()
    );
    fireEvent.click(screen.getByRole('button', { name: '显式重放原切换' }));
    await waitFor(() => expect(switchSpy).toHaveBeenCalledTimes(2));
    expect(switchSpy.mock.calls[0]?.[1].operationId).toBe(lastOperationId);
    expect(switchSpy.mock.calls[1]?.[1].operationId).toBe(lastOperationId);
    await waitFor(() =>
      expect(screen.getAllByText(/已更新为/).length).toBeGreaterThan(0)
    );
    second.unmount();
    releaseFirst({
      operationId: lastOperationId,
      chatId,
      status: 'accepted',
      fromRoleId: roleAId,
      toRoleId: roleBId,
      targetRoleRevision: 1,
      runtimeId: 'runtime-1',
      revision: 2
    });
  });

  it('does not re-read executions merely because a role-switch record arrived', async () => {
    const executionId = 'execution-existing';
    inputs = [
      {
        inputId: 'existing-input',
        chatId,
        kind: 'message',
        text: '已有执行',
        status: 'running',
        queueOrder: 1,
        revision: 1,
        executionId,
        createdAt: at,
        updatedAt: at
      }
    ];
    records = [
      {
        chatId,
        sequence: 1,
        kind: 'reply.delta',
        executionId,
        runtimeSequence: 1,
        data: { delta: '回复' },
        createdAt: at
      }
    ];
    const executionSpy = vi.spyOn(chatApi, 'getExecution').mockResolvedValue({
      contractVersion: 'workbench.v1',
      executionId,
      runtimeId: 'runtime-1',
      state: 'running',
      requestedModel: { providerId: 'fixture', modelId: '角色 A' },
      lastEventSequence: 1
    });
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        // Deliver the role record only after the initial page has rendered the
        // existing execution, so the assertion measures the record's effect.
        await new Promise((resolve) => setTimeout(resolve, 150));
        controller.enqueue(
          encoder.encode(
            `id: 2\ndata: ${JSON.stringify({
              ...roleSwitchRecord('operation-existing'),
              sequence: 2
            })}\n\n`
          )
        );
      }
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, { status: 200 })));
    render(<Harness />);
    await waitFor(() => expect(screen.getByText('回复')).toBeVisible());
    await waitFor(() => expect(executionSpy).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(executionSpy).toHaveBeenCalledTimes(1);
  });

  it('preserves per-input responsibleRole and never relabels old history with the current role', async () => {
    const oldInput: ChatInput = {
      inputId: 'old-input',
      chatId,
      kind: 'message',
      text: '旧消息',
      status: 'succeeded',
      queueOrder: 1,
      revision: 1,
      executionId: 'execution-old',
      createdAt: at,
      updatedAt: at
    };
    const newInput: ChatInput = {
      ...oldInput,
      inputId: 'new-input',
      text: '新消息',
      queueOrder: 2,
      executionId: 'execution-new',
      responsibleRole: { roleId: roleBId, roleRevision: 1, runtimeId: 'runtime-1' }
    };
    inputs = [oldInput, newInput];
    records = [
      {
        chatId,
        sequence: 1,
        kind: 'reply.delta',
        executionId: 'execution-old',
        runtimeSequence: 1,
        data: { delta: '旧回复' },
        createdAt: at
      },
      {
        chatId,
        sequence: 2,
        kind: 'reply.delta',
        executionId: 'execution-new',
        runtimeSequence: 1,
        data: { delta: '新回复' },
        createdAt: at
      }
    ];
    render(<Harness />);
    await waitFor(() => expect(screen.getByText(/历史未记录负责智能体/)).toBeVisible());
    expect(screen.getByText(/角色 B · r1/)).toBeVisible();
    expect(screen.queryByText(/角色 A · r1/)).not.toBeInTheDocument();
  });
});

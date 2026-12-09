// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { createHash } from 'node:crypto';

import type {
  ChatInput,
  ChatRecord,
  ChatSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../src/features/chat/types.js';
import type { ChatPastedTextBlock } from '../src/features/chat/draft.js';
import {
  clearChatDraft,
  loadChatDraft,
  updateChatDraft
} from '../src/features/chat/draft.js';
import { loadChatStash } from '../src/features/chat/stashStorage.js';
import { ChatComposer } from '../src/features/chat/ChatComposer.js';
import { ChatPendingQueueBar } from '../src/features/chat/ChatPendingQueueBar.js';
import { ChatDraftHero } from '../src/features/chat/ChatDraftHero.js';
import { ChatWorkspace } from '../src/features/chat/ChatWorkspace.js';
import { PlanApprovalBanner } from '../src/features/chat/PlanApprovalBanner.js';
import { PermissionModeMenu } from '../src/features/chat/PermissionModeMenu.js';
import { ComposerModelEffortPopover } from '../src/features/chat/ComposerModelEffortPopover.js';
import { ComposerStashMenu } from '../src/features/chat/ComposerStashMenu.js';
import { AttachmentLightbox } from '../src/features/chat/AttachmentLightbox.js';
import { hasOpenOverlay, pushOverlay, removeOverlay } from '../src/shared/ui/overlayStack.js';
import {
  clearRoleSwitchIntents,
  setRoleSwitchIntent
} from '../src/features/chat/roleSwitchIntent.js';
import { clearPendingSubmissions } from '../src/features/chat/pendingSubmissions.js';
import { clearPriorityControls } from '../src/features/chat/priorityControl.js';
import { ApiError } from '../src/shared/api/client.js';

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

const api = vi.hoisted(() => ({
  createChat: vi.fn(),
  submitInput: vi.fn(),
  editInput: vi.fn(),
  withdrawInput: vi.fn(),
  interruptAndSend: vi.fn(),
  updateSettings: vi.fn(),
  switchChatRole: vi.fn(),
  getChat: vi.fn(),
  getInput: vi.fn(),
  getExecution: vi.fn(),
  getProjectContext: vi.fn(),
  getDirectorySuggestions: vi.fn(),
  uploadAttachment: vi.fn(),
  getAttachment: vi.fn(),
  listAllInputs: vi.fn(),
  listAllRecords: vi.fn()
}));

const data = vi.hoisted(() => ({
  refresh: vi.fn(async () => undefined),
  applyAuthoritativeChat: vi.fn(),
  inputs: [] as ChatInput[],
  records: [] as ChatRecord[],
  chat: null as ChatSummary | null
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      createChat: api.createChat,
      submitInput: api.submitInput,
      editInput: api.editInput,
      withdrawInput: api.withdrawInput,
      interruptAndSend: api.interruptAndSend,
      updateSettings: api.updateSettings,
      switchChatRole: api.switchChatRole,
      getChat: api.getChat,
      getInput: api.getInput,
      getExecution: api.getExecution,
      getProjectContext: api.getProjectContext,
      getDirectorySuggestions: api.getDirectorySuggestions,
      uploadAttachment: api.uploadAttachment,
      getAttachment: api.getAttachment
    },
    listAllInputs: api.listAllInputs,
    listAllRecords: api.listAllRecords
  };
});

vi.mock('../src/features/chat/useChatData.js', () => ({
  useChatData: () => ({
    chat:
      data.chat ??
      ({
        chatId: 'chat-m2',
        roleId: 'role-a',
        title: 'M2 对话',
        status: 'active',
        queuePaused: false,
        settings: {},
        revision: 1,
        createdAt: '2026-12-08T00:00:00.000Z',
        updatedAt: '2026-12-08T00:00:00.000Z'
      } satisfies ChatSummary),
    inputs: data.inputs,
    records: data.records,
    loading: false,
    error: null,
    streamState: 'live',
    refresh: data.refresh,
    retry: () => undefined,
    applyAuthoritativeChat: (next: ChatSummary) => {
      data.chat = next;
      data.applyAuthoritativeChat(next);
      return { applied: true, chat: next };
    }
  })
}));

const at = '2026-12-08T00:00:00.000Z';

const runtime: RuntimeInstallation = {
  runtimeId: 'runtime-1',
  kind: 'codex',
  executablePath: '/usr/local/bin/codex',
  version: '1.0.0',
  capabilities: {
    permissionModes: {
      status: 'supported',
      constraints: { supportedModes: ['full-access', 'auto', 'accept-edits', 'plan'] }
    }
  },
  registeredAt: at
};

const config: RuntimeConfigSummary = {
  runtimeConfigId: 'config-a',
  name: 'Codex 本机',
  description: '',
  runtimeId: 'runtime-1',
  revision: 1,
  createdAt: at,
  updatedAt: at,
  archived: false,
  model: { providerId: 'openai', modelId: 'gpt-5' },
  thinking: { variant: 'medium' },
  credentialIds: [],
  missing: [],
  runnable: true
};

function role(
  roleId: string,
  name: string,
  overrides: Partial<RoleSummary> = {}
): RoleSummary {
  return {
    roleId,
    name,
    description: `${name} 的说明`,
    instructions: '',
    revision: 1,
    createdAt: at,
    updatedAt: at,
    archived: false,
    runtimeConfigId: config.runtimeConfigId,
    model: { providerId: 'openai', modelId: 'gpt-5' },
    thinking: { variant: 'medium' },
    resources: [],
    missing: [],
    runnable: true,
    ...overrides
  };
}

const ROLE_A = role('role-a', '日常助手');
const ROLE_B = role('role-b', '架构审校员');

const baseChat: ChatSummary = {
  chatId: 'chat-m2',
  roleId: ROLE_A.roleId,
  title: 'M2 对话',
  status: 'active',
  queuePaused: false,
  settings: {},
  revision: 1,
  createdAt: at,
  updatedAt: at
};

const nativeStatus: RuntimeNativeStatus = {
  runtimeId: runtime.runtimeId,
  executablePath: runtime.executablePath,
  executableVersion: runtime.version,
  checkedAt: at,
  models: [
    {
      providerId: 'openai',
      modelId: 'gpt-5',
      displayName: 'GPT-5',
      defaultEffort: 'medium',
      efforts: ['low', 'medium', 'high']
    },
    {
      providerId: 'openai',
      modelId: 'gpt-5-mini',
      displayName: 'GPT-5 mini',
      efforts: ['low', 'high']
    },
    {
      providerId: 'openai',
      modelId: 'gpt-4o',
      displayName: 'GPT-4o',
      efforts: ['low']
    }
  ]
};

function inputView(overrides: Partial<ChatInput> = {}): ChatInput {
  return {
    inputId: crypto.randomUUID(),
    chatId: baseChat.chatId,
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

function composerProps(overrides: Record<string, unknown> = {}) {
  return {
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
    onSend: vi.fn(async () => true),
    onStop: vi.fn(async () => undefined),
    sending: false,
    stopping: false,
    running: false,
    disabled: false,
    error: null,
    blockedReason: null,
    roleName: ROLE_A.name,
    ...overrides
  };
}

function StatefulComposer(props: Record<string, unknown>) {
  const [value, setValue] = useState('');
  return (
    <ChatComposer
      {...(composerProps(props) as Parameters<typeof ChatComposer>[0])}
      value={value}
      onChange={setValue}
    />
  );
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  clearChatDraft(baseChat.chatId);
  clearChatDraft('__new__');
  clearRoleSwitchIntents();
  clearPendingSubmissions();
  clearPriorityControls();
  window.history.replaceState({}, '', '/chats');
  data.inputs = [];
  data.records = [];
  data.chat = baseChat;
  data.refresh.mockClear();
  data.applyAuthoritativeChat.mockClear();
  for (const mock of Object.values(api)) mock.mockReset();
  api.submitInput.mockImplementation(
    async (_chatId: string, input: { inputId: string }) => ({
      inputId: input.inputId,
      chatId: baseChat.chatId,
      status: 'accepted'
    })
  );
  api.updateSettings.mockImplementation(async (_chatId: string, patch: { permissionMode?: string }) => ({
    ...(data.chat ?? baseChat),
    revision: (data.chat ?? baseChat).revision + 1,
    settings: {
      ...(data.chat ?? baseChat).settings,
      ...(patch.permissionMode === undefined ? {} : { permissionMode: patch.permissionMode })
    }
  }));
  api.getProjectContext.mockResolvedValue({ authorized: true });
  api.getExecution.mockRejectedValue(new Error('execution unavailable'));
  api.getDirectorySuggestions.mockResolvedValue({
    chatId: baseChat.chatId,
    scope: 'authorized-roots',
    suggestions: [],
    truncated: false
  });
  api.listAllInputs.mockResolvedValue([]);
  api.listAllRecords.mockResolvedValue([]);
  api.getChat.mockResolvedValue(baseChat);
  fileStore.put.mockReset().mockResolvedValue(true);
  fileStore.get.mockReset();
  fileStore.delete.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  window.sessionStorage.clear();
  clearChatDraft(baseChat.chatId);
  clearChatDraft('__new__');
  clearRoleSwitchIntents();
  clearPendingSubmissions();
  clearPriorityControls();
  vi.restoreAllMocks();
});

describe('CHAT-M2 inline role popover', () => {
  it('searches by pinyin and switches the draft role without touching the draft', async () => {
    const user = userEvent.setup();
    const onSelectDraftRole = vi.fn();
    render(
      <ComposerRolePopoverHarness
        onSelectDraftRole={onSelectDraftRole}
        initialValue="保留这段草稿"
      />
    );
    const textbox = screen.getByRole('textbox', { name: `给 ${ROLE_A.name} 发消息` });
    expect(textbox).toHaveValue('保留这段草稿');
    await user.click(screen.getByRole('button', { name: '切换当前智能体' }));
    const dialog = screen.getByRole('dialog', { name: '切换当前智能体' });
    const search = within(dialog).getByRole('searchbox', { name: '搜索切换智能体' });
    await user.type(search, 'jiagou');
    expect(within(dialog).getByRole('option', { name: /架构审校员/ })).toBeVisible();
    await user.click(within(dialog).getByRole('option', { name: /架构审校员/ }));
    expect(onSelectDraftRole).toHaveBeenCalledWith(ROLE_B.roleId);
    expect(screen.queryByRole('dialog', { name: '切换当前智能体' })).not.toBeInTheDocument();
    expect(textbox).toHaveValue('保留这段草稿');
  });

  it('shows the disabled reason and confirms an idle chat handoff through the parent chain', async () => {
    const user = userEvent.setup();
    const onConfirmSwitch = vi.fn(async () => undefined);
    render(
      <ComposerRolePopoverHarness
        mode="chat"
        currentRole={ROLE_A}
        candidates={[ROLE_B]}
        eligibilityReason={null}
        onConfirmSwitch={onConfirmSwitch}
      />
    );
    await user.click(screen.getByRole('button', { name: '切换当前智能体' }));
    const dialog = screen.getByRole('dialog', { name: '切换当前智能体' });
    const search = within(dialog).getByRole('searchbox', { name: '搜索切换智能体' });
    await user.type(search, 'jiagou');
    await user.click(within(dialog).getByRole('option', { name: /架构审校员/ }));
    expect(
      within(dialog).getByText(/切换后将清除本对话模型\/思考覆盖，保留目录与草稿/)
    ).toBeVisible();
    await user.click(within(dialog).getByRole('button', { name: '确认切换智能体' }));
    expect(onConfirmSwitch).toHaveBeenCalledWith(ROLE_B);
  });

  it('renders the eligibility reason and blocks selection while the chat is busy', async () => {
    const user = userEvent.setup();
    render(
      <ComposerRolePopoverHarness
        mode="chat"
        currentRole={ROLE_A}
        candidates={[]}
        eligibilityReason="当前聊天有输入或执行占用；等这一轮结束即可更换智能体。"
      />
    );
    await user.click(screen.getByRole('button', { name: '切换当前智能体' }));
    expect(
      screen.getByText('当前聊天有输入或执行占用；等这一轮结束即可更换智能体。')
    ).toBeVisible();
  });
});

function ComposerRolePopoverHarness({
  mode = 'draft',
  currentRole = ROLE_A,
  candidates,
  eligibilityReason = null,
  onSelectDraftRole = () => undefined,
  onConfirmSwitch,
  initialValue = ''
}: {
  readonly mode?: 'draft' | 'chat';
  readonly currentRole?: RoleSummary;
  readonly candidates?: readonly RoleSummary[];
  readonly eligibilityReason?: string | null;
  readonly onSelectDraftRole?: (roleId: string) => void;
  readonly onConfirmSwitch?: (role: RoleSummary) => Promise<void> | void;
  readonly initialValue?: string;
}) {
  const [value, setValue] = useState(initialValue);
  return (
    <ChatComposer
      {...(composerProps({
        value,
        onChange: setValue,
        rolePopover: {
          mode,
          currentRole,
          roles: [ROLE_A, ROLE_B],
          configs: [config],
          runtimes: [runtime],
          candidates,
          eligibilityReason,
          onSelectDraftRole,
          onConfirmSwitch
        }
      }) as Parameters<typeof ChatComposer>[0])}
    />
  );
}

describe('CHAT-M2 model and effort popover', () => {
  it('opens from the model pill and slash command, filters, applies immediately and restores focus on Escape', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    render(
      <StatefulComposer
        modelEffortPopover={{
          summaryLabel: 'gpt-5 · medium',
          nativeModels: nativeStatus.models,
          currentModel: undefined,
          currentThinking: undefined,
          roleModel: { providerId: 'openai', modelId: 'gpt-5' },
          roleThinking: { variant: 'medium' },
          onApply
        }}
      />
    );
    const trigger = screen.getByRole('button', { name: '模型与思考设置' });
    await user.click(trigger);
    let dialog = screen.getByRole('dialog', { name: '模型与思考设置' });
    expect(within(dialog).queryByRole('dialog')).not.toBeInTheDocument();
    const search = within(dialog).getByRole('searchbox', { name: '搜索模型' });
    await user.type(search, 'mini');
    expect(within(dialog).getByRole('option', { name: /GPT-5 mini/ })).toBeVisible();
    await user.click(within(dialog).getByRole('option', { name: /GPT-5 mini/ }));
    expect(onApply).toHaveBeenCalledWith({
      model: { providerId: 'openai', modelId: 'gpt-5-mini' }
    });
    await user.click(within(dialog).getByRole('button', { name: /高/ }));
    expect(onApply).toHaveBeenCalledWith({ thinking: { variant: 'high' } });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '模型与思考设置' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);

    await user.type(screen.getByRole('textbox'), '/model');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', code: 'Enter' });
    dialog = await screen.findByRole('dialog', { name: '模型与思考设置' });
    expect(dialog).toBeVisible();
  });

  it('keeps the legacy onOpenSettings fallback when no inline config is passed', async () => {
    const user = userEvent.setup();
    const onOpenSettings = vi.fn();
    render(<ChatComposer {...(composerProps({ onOpenSettings }) as Parameters<typeof ChatComposer>[0])} />);
    await user.click(screen.getByRole('button', { name: '模型与思考设置' }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: '模型与思考设置' })).not.toBeInTheDocument();
  });

  it('uses manual Provider/Model inputs when the runtime returns no native models', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    render(
      <ChatComposer
        {...(composerProps({
          modelEffortPopover: {
            summaryLabel: '模型与思考',
            nativeModels: [],
            onApply
          }
        }) as Parameters<typeof ChatComposer>[0])}
      />
    );
    await user.click(screen.getByRole('button', { name: '模型与思考设置' }));
    await user.type(screen.getByRole('textbox', { name: '手动 Provider' }), 'local');
    await user.type(screen.getByRole('textbox', { name: '手动 Model' }), 'qwen');
    await user.click(screen.getByRole('button', { name: '应用模型' }));
    expect(onApply).toHaveBeenCalledWith({
      model: { providerId: 'local', modelId: 'qwen' }
    });
  });
});

describe('CHAT-M2 queue drawer', () => {
  const queueInput = (text: string, order: number, overrides: Partial<ChatInput> = {}) =>
    inputView({ text, queueOrder: order, ...overrides });

  it('collapses beyond three rows and exposes edit, steer, withdraw and fill actions', async () => {
    const user = userEvent.setup();
    const onEdit = vi.fn(async () => undefined);
    const onWithdraw = vi.fn(async () => undefined);
    const onWithdrawAndFill = vi.fn(async () => undefined);
    const onInterrupt = vi.fn(async () => undefined);
    const inputs = [
      queueInput('第一条', 1),
      queueInput('第二条', 2),
      queueInput('第三条', 3),
      queueInput('第四条', 4)
    ];
    render(
      <ChatPendingQueueBar
        chatId={baseChat.chatId}
        inputs={inputs}
        pendingBusy={null}
        interruptEligible
        priorityBusy={false}
        onEdit={onEdit}
        onWithdraw={onWithdraw}
        onWithdrawAndFill={onWithdrawAndFill}
        onInterrupt={onInterrupt}
      />
    );
    expect(screen.getAllByRole('button', { name: '编辑' })).toHaveLength(3);
    await user.click(screen.getByRole('button', { name: '展开其余 1 条' }));
    expect(screen.getAllByRole('button', { name: '编辑' })).toHaveLength(4);
    await user.click(screen.getByRole('button', { name: '收起' }));
    await user.click(screen.getAllByRole('button', { name: '编辑' })[0]!);
    const editor = screen.getByRole('textbox', { name: '编辑排队中的消息' });
    await user.clear(editor);
    await user.type(editor, '改后');
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(onEdit).toHaveBeenCalledWith(inputs[0], '改后');
    await user.click(screen.getByRole('button', { name: '中断并发送：第二条' }));
    expect(onInterrupt).toHaveBeenCalledWith(inputs[1]);
    await user.click(screen.getAllByRole('button', { name: '编辑' })[0]!);
    await user.click(screen.getByRole('button', { name: '撤回并填入输入框' }));
    expect(onWithdrawAndFill).toHaveBeenCalledWith(inputs[0]);
    await user.click(screen.getAllByRole('button', { name: '撤回' })[0]!);
    expect(onWithdraw).toHaveBeenCalledWith(inputs[1]);
  });

  it('withdraws a queued row and fills its text and refs back into the composer', async () => {
    const user = userEvent.setup();
    data.chat = { ...baseChat, currentInputId: 'running-input' };
    const pending = inputView({
      inputId: 'pending-fill',
      text: '排队的原文',
      status: 'pending',
      queueOrder: 2,
      projectRefs: [
        {
          relativePath: 'src/app.ts',
          lineStart: 2,
          lineEnd: 4,
          bytes: 10,
          sha256: 'a'.repeat(64)
        }
      ]
    });
    data.inputs = [
      inputView({
        inputId: 'running-input',
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      pending
    ];
    api.withdrawInput.mockResolvedValue({ ...pending, status: 'withdrawn' });
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '编辑' }));
    await user.click(screen.getByRole('button', { name: '撤回并填入输入框' }));
    await waitFor(() =>
      expect(api.withdrawInput).toHaveBeenCalledWith(baseChat.chatId, 'pending-fill', 1)
    );
    expect(
      screen.getByRole('textbox', { name: `给 ${ROLE_A.name} 发消息` })
    ).toHaveValue('排队的原文');
    expect(screen.getAllByText('src/app.ts:2-4').length).toBeGreaterThan(0);
  });

  it('keeps the editor open with an alert when saving fails', async () => {
    const user = userEvent.setup();
    const onEdit = vi.fn(async () => {
      throw new Error('保存失败');
    });
    const inputs = [queueInput('待编辑', 1)];
    render(
      <ChatPendingQueueBar
        chatId={baseChat.chatId}
        inputs={inputs}
        pendingBusy={null}
        interruptEligible={false}
        priorityBusy={false}
        onEdit={onEdit}
        onWithdraw={vi.fn()}
        onWithdrawAndFill={vi.fn()}
        onInterrupt={vi.fn()}
      />
    );
    await user.click(screen.getByRole('button', { name: '编辑' }));
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('保存失败');
    expect(screen.getByRole('textbox', { name: '编辑排队中的消息' })).toBeVisible();
  });

  it('edits and withdraws the real workspace queue through the authoritative APIs', async () => {
    const user = userEvent.setup();
    data.chat = { ...baseChat, currentInputId: 'running-input' };
    data.inputs = [
      inputView({
        inputId: 'running-input',
        text: '当前轮',
        status: 'running',
        queueOrder: 1
      }),
      inputView({
        inputId: 'pending-input',
        text: '真实排队',
        status: 'pending',
        queueOrder: 2
      })
    ];
    api.editInput.mockResolvedValue({ ...data.inputs[1], revision: 2 });
    api.withdrawInput.mockResolvedValue({ ...data.inputs[1], status: 'withdrawn' });
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '编辑' }));
    const editor = screen.getByRole('textbox', { name: '编辑排队中的消息' });
    await user.clear(editor);
    await user.type(editor, '真实改后');
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(api.editInput).toHaveBeenCalledWith(baseChat.chatId, 'pending-input', {
        expectedRevision: 1,
        text: '真实改后'
      })
    );
  });
});

function renderWorkspace(chat: ChatSummary = baseChat) {
  return render(
    <ChatWorkspace
      chat={chat}
      role={ROLE_A}
      roles={[ROLE_A, ROLE_B]}
      configs={[config]}
      runtimes={[runtime]}
      runtimeStatuses={{ [runtime.runtimeId]: nativeStatus }}
      onChatChanged={() => undefined}
      onArchive={async () => undefined}
    />
  );
}

describe('CHAT-M2 workspace model and role handoff', () => {
  it('applies a model choice immediately with updateSettings and authoritative readback', async () => {
    const user = userEvent.setup();
    const updated = {
      ...baseChat,
      revision: 2,
      settings: { model: { providerId: 'openai', modelId: 'gpt-5-mini' } }
    } satisfies ChatSummary;
    api.updateSettings.mockResolvedValue(updated);
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '模型与思考设置' }));
    await user.click(screen.getByRole('option', { name: /GPT-5 mini/ }));
    await waitFor(() =>
      expect(api.updateSettings).toHaveBeenCalledWith(baseChat.chatId, {
        expectedRevision: 1,
        model: { providerId: 'openai', modelId: 'gpt-5-mini' }
      })
    );
    expect(data.applyAuthoritativeChat).toHaveBeenCalledWith(updated);
  });

  it('converges an unsupported thinking override to null when the new model lacks that effort', async () => {
    const user = userEvent.setup();
    const chat: ChatSummary = {
      ...baseChat,
      settings: {
        model: { providerId: 'openai', modelId: 'gpt-5' },
        thinking: { variant: 'high' }
      }
    };
    data.chat = chat;
    const updated: ChatSummary = {
      ...chat,
      revision: 2,
      settings: { model: { providerId: 'openai', modelId: 'gpt-4o' } }
    };
    api.updateSettings.mockResolvedValue(updated);
    renderWorkspace(chat);
    await user.click(screen.getByRole('button', { name: '模型与思考设置' }));
    await user.click(screen.getByRole('option', { name: /GPT-4o/ }));
    await waitFor(() =>
      expect(api.updateSettings).toHaveBeenCalledWith(baseChat.chatId, {
        expectedRevision: 1,
        model: { providerId: 'openai', modelId: 'gpt-4o' },
        thinking: null
      })
    );
  });

  it('confirms an idle cross-runtime role handoff through switchChatRole', async () => {
    const user = userEvent.setup();
    const configB: RuntimeConfigSummary = {
      ...config,
      runtimeConfigId: 'config-b',
      runtimeId: 'runtime-2'
    };
    const roleB = { ...ROLE_B, runtimeConfigId: configB.runtimeConfigId };
    api.switchChatRole.mockResolvedValue({
      operationId: 'operation-1',
      chatId: baseChat.chatId,
      status: 'accepted',
      fromRoleId: ROLE_A.roleId,
      toRoleId: roleB.roleId,
      targetRoleRevision: roleB.revision,
      runtimeId: 'runtime-2',
      revision: 2
    });
    api.getChat.mockResolvedValue({
      ...baseChat,
      roleId: roleB.roleId,
      revision: 2
    });
    api.listAllRecords.mockResolvedValue([
      {
        chatId: baseChat.chatId,
        sequence: 1,
        kind: 'chat.role_switched',
        data: {
          operationId: 'operation-1',
          fromRoleId: ROLE_A.roleId,
          toRoleId: roleB.roleId,
          runtimeId: 'runtime-2',
          fromRevision: 1,
          revision: 2
        },
        createdAt: at
      }
    ]);
    render(
      <ChatWorkspace
        chat={baseChat}
        role={ROLE_A}
        roles={[ROLE_A, roleB]}
        configs={[config, configB]}
        runtimes={[runtime, { ...runtime, runtimeId: 'runtime-2', kind: 'claude' }]}
        onChatChanged={() => undefined}
        onArchive={async () => undefined}
      />
    );
    await user.click(screen.getByRole('button', { name: '切换当前智能体' }));
    const dialog = screen.getByRole('dialog', { name: '切换当前智能体' });
    await user.click(within(dialog).getByRole('option', { name: /架构审校员/ }));
    expect(within(dialog).getByText(/跨 Runtime · 自动衔接历史/)).toBeVisible();
    await user.click(within(dialog).getByRole('button', { name: '确认切换智能体' }));
    await waitFor(() => expect(api.switchChatRole).toHaveBeenCalledTimes(1));
    expect(api.switchChatRole.mock.calls[0]![0]).toBe(baseChat.chatId);
    expect(api.switchChatRole.mock.calls[0]![1]).toMatchObject({
      expectedRevision: 1,
      roleId: roleB.roleId
    });
  });
});

describe('CHAT-M2 plan approval banner', () => {
  it('renders the approve and dismiss actions', async () => {
    const user = userEvent.setup();
    const onApprove = vi.fn();
    const onDismiss = vi.fn();
    render(
      <PlanApprovalBanner
        targetMode="auto"
        onApprove={onApprove}
        onDismiss={onDismiss}
      />
    );
    expect(screen.getByText('只读规划方案已生成')).toBeVisible();
    await user.click(
      screen.getByRole('button', { name: '批准方案并切回智能批准开始实现' })
    );
    expect(onApprove).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: '关闭规划批准提示' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('switches to auto and sends the implementation prompt after an idle succeeded plan', async () => {
    const user = userEvent.setup();
    const planChat: ChatSummary = {
      ...baseChat,
      settings: { permissionMode: 'plan' }
    };
    data.chat = planChat;
    const executionId = 'execution-plan';
    data.inputs = [
      inputView({
        inputId: 'plan-input',
        text: '先规划',
        status: 'succeeded',
        queueOrder: 1,
        executionId
      })
    ];
    data.records = [
      {
        chatId: baseChat.chatId,
        sequence: 1,
        kind: 'terminal',
        executionId,
        data: { outcome: 'succeeded' },
        createdAt: at
      }
    ];
    api.updateSettings.mockResolvedValue({
      ...planChat,
      revision: 2,
      settings: { permissionMode: 'auto' }
    });
    renderWorkspace(planChat);
    await user.click(
      screen.getByRole('button', { name: '批准方案并切回智能批准开始实现' })
    );
    await waitFor(() =>
      expect(api.updateSettings).toHaveBeenCalledWith(baseChat.chatId, {
        expectedRevision: 1,
        permissionMode: 'auto'
      })
    );
    await waitFor(() =>
      expect(api.submitInput).toHaveBeenCalledWith(
        baseChat.chatId,
        expect.objectContaining({
          kind: 'message',
          text: '请按上述方案开始实施。'
        })
      )
    );
  });

  it('dismisses by execution id and stays hidden on rerender', async () => {
    const user = userEvent.setup();
    const planChat: ChatSummary = {
      ...baseChat,
      settings: { permissionMode: 'plan' }
    };
    data.chat = planChat;
    data.inputs = [
      inputView({
        inputId: 'plan-input',
        text: '先规划',
        status: 'succeeded',
        queueOrder: 1,
        executionId: 'execution-plan'
      })
    ];
    data.records = [
      {
        chatId: baseChat.chatId,
        sequence: 1,
        kind: 'terminal',
        executionId: 'execution-plan',
        data: { outcome: 'succeeded' },
        createdAt: at
      }
    ];
    const rendered = renderWorkspace(planChat);
    await user.click(screen.getByRole('button', { name: '关闭规划批准提示' }));
    expect(
      screen.queryByText('只读规划方案已生成')
    ).not.toBeInTheDocument();
    rendered.rerender(
      <ChatWorkspace
        chat={planChat}
        role={ROLE_A}
        roles={[ROLE_A, ROLE_B]}
        configs={[config]}
        runtimes={[runtime]}
        runtimeStatuses={{ [runtime.runtimeId]: nativeStatus }}
        onChatChanged={() => undefined}
        onArchive={async () => undefined}
      />
    );
    expect(screen.queryByText('只读规划方案已生成')).not.toBeInTheDocument();
  });
});

describe('CHAT-M2 paste chips, stash, history and global input', () => {
  it('turns a large paste into a chip, previews it, expands and removes it', async () => {
    const user = userEvent.setup();
    render(<StatefulComposer />);
    const textarea = screen.getByRole('textbox', { name: `给 ${ROLE_A.name} 发消息` });
    const large = Array.from({ length: 160 }, (_, index) => `line ${index}`).join('\n');
    fireEvent.paste(textarea, {
      clipboardData: { files: [], getData: () => large }
    });
    const chip = screen.getByRole('button', { name: '预览粘贴文本' });
    expect(chip).toHaveTextContent('粘贴文本 · 160 行');
    await user.click(chip);
    const preview = screen.getByRole('dialog', { name: '粘贴文本预览' });
    expect(within(preview).getByText(/line 159/)).toBeVisible();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '粘贴文本预览' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '将粘贴文本展开回输入框' }));
    expect(textarea).toHaveValue(large);
    expect(screen.queryByRole('button', { name: '预览粘贴文本' })).not.toBeInTheDocument();

    fireEvent.paste(textarea, {
      clipboardData: { files: [], getData: () => large }
    });
    await user.click(screen.getByRole('button', { name: '移除粘贴文本' }));
    expect(screen.queryByRole('button', { name: '预览粘贴文本' })).not.toBeInTheDocument();
  });

  it('sends a chip-only draft with the full text and clears the chip on success', async () => {
    const user = userEvent.setup();
    const onSend = vi.fn(async () => true);
    render(<StatefulComposer onSend={onSend} />);
    const textarea = screen.getByRole('textbox', { name: `给 ${ROLE_A.name} 发消息` });
    const large = Array.from({ length: 160 }, (_, index) => `row ${index}`).join('\n');
    fireEvent.paste(textarea, {
      clipboardData: { files: [], getData: () => large }
    });
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    expect(onSend).toHaveBeenCalledWith(large, []);
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: '预览粘贴文本' })).not.toBeInTheDocument()
    );
  });

  it('keeps the chip when the send is rejected', async () => {
    const user = userEvent.setup();
    const onSend = vi.fn(async () => false);
    render(<StatefulComposer onSend={onSend} />);
    const textarea = screen.getByRole('textbox', { name: `给 ${ROLE_A.name} 发消息` });
    fireEvent.paste(textarea, {
      clipboardData: { files: [], getData: () => 'x'.repeat(9000) }
    });
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '预览粘贴文本' })).toBeVisible();
  });

  it('stashes and restores text, refs and pasted blocks, then deletes an entry', async () => {
    const user = userEvent.setup();
    function StashHarness() {
      const [value, setValue] = useState('文本草稿');
      const [refs, setRefs] = useState([{ relativePath: 'src/app.ts', lineStart: 1, lineEnd: 2 }]);
      const [blocks, setBlocks] = useState<readonly ChatPastedTextBlock[]>([
        { id: 'block-1', text: '大段粘贴内容', lineCount: 160, charCount: 9000 }
      ]);
      return (
        <ChatComposer
          {...(composerProps({
            projectRefs: refs,
            onProjectRefsChange: setRefs,
            pastedBlocks: blocks,
            onPastedBlocksChange: setBlocks
          }) as Parameters<typeof ChatComposer>[0])}
          value={value}
          onChange={setValue}
        />
      );
    }
    render(<StashHarness />);
    expect(screen.getByText('src/app.ts:1-2')).toBeVisible();
    expect(screen.getByRole('button', { name: '预览粘贴文本' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '暂存当前草稿' }));
    expect(screen.getByRole('textbox', { name: `给 ${ROLE_A.name} 发消息` })).toHaveValue('');
    expect(screen.queryByText('src/app.ts:1-2')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '预览粘贴文本' })).not.toBeInTheDocument();
    const badge = screen.getByRole('button', { name: '打开草稿暂存箱' });
    await user.click(badge);
    await user.click(screen.getByRole('button', { name: /恢复暂存草稿：文本草稿/ }));
    expect(screen.getByRole('textbox', { name: `给 ${ROLE_A.name} 发消息` })).toHaveValue('文本草稿');
    expect(screen.getByText('src/app.ts:1-2')).toBeVisible();
    expect(screen.getByRole('button', { name: '预览粘贴文本' })).toBeVisible();

    await user.click(screen.getByRole('button', { name: '暂存当前草稿' }));
    await user.click(screen.getByRole('button', { name: '打开草稿暂存箱' }));
    await user.click(screen.getByRole('button', { name: /删除暂存草稿：文本草稿/ }));
    expect(screen.queryByRole('button', { name: '打开草稿暂存箱' })).not.toBeInTheDocument();
  });

  it('stashes and restores text, refs and pasted blocks', async () => {
    const user = userEvent.setup();
    render(<StatefulComposer />);
    const textarea = screen.getByRole('textbox', { name: `给 ${ROLE_A.name} 发消息` });
    await user.type(textarea, '暂存草稿');
    await user.click(screen.getByRole('button', { name: '暂存当前草稿' }));
    expect(textarea).toHaveValue('');
    const badge = screen.getByRole('button', { name: '打开草稿暂存箱' });
    expect(badge).toHaveTextContent('暂存箱 (1)');
    await user.click(badge);
    await user.click(screen.getByRole('button', { name: /恢复暂存草稿：暂存草稿/ }));
    expect(textarea).toHaveValue('暂存草稿');
    expect(screen.queryByRole('button', { name: '打开草稿暂存箱' })).not.toBeInTheDocument();
  });

  it('navigates sent history with ArrowUp/ArrowDown and restores the saved draft', async () => {
    const user = userEvent.setup();
    render(
      <StatefulComposer sentHistory={['第一条历史', '第二条历史']} />
    );
    const textarea = screen.getByRole('textbox', { name: `给 ${ROLE_A.name} 发消息` }) as HTMLTextAreaElement;
    await user.type(textarea, '保留草稿');
    textarea.setSelectionRange(0, 0);
    fireEvent.keyDown(textarea, { key: 'ArrowUp' });
    expect(textarea).toHaveValue('第二条历史');
    fireEvent.keyDown(textarea, { key: 'ArrowUp' });
    expect(textarea).toHaveValue('第一条历史');
    fireEvent.keyDown(textarea, { key: 'ArrowDown' });
    expect(textarea).toHaveValue('第二条历史');
    fireEvent.keyDown(textarea, { key: 'ArrowDown' });
    expect(textarea).toHaveValue('保留草稿');
  });

  it('redirects stray typing and paste only when the page is at rest', async () => {
    const user = userEvent.setup();
    const onFiles = vi.fn();
    render(<StatefulComposer globalInputEnabled onFiles={onFiles} />);
    const textarea = screen.getByRole('textbox', { name: `给 ${ROLE_A.name} 发消息` });
    fireEvent.keyDown(document.body, { key: 'a' });
    expect(textarea).toHaveValue('a');
    fireEvent.paste(document.body, {
      clipboardData: {
        files: [new File(['png'], 'shot.png', { type: 'image/png' })],
        getData: () => ''
      }
    });
    expect(onFiles).toHaveBeenCalledTimes(1);

    const token = Symbol('guard');
    pushOverlay(token);
    fireEvent.keyDown(document.body, { key: 'b' });
    expect(textarea).toHaveValue('a');
    removeOverlay(token);

    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();
    fireEvent.keyDown(input, { key: 'c' });
    expect(textarea).toHaveValue('a');
    input.remove();

    const selectionSpy = vi
      .spyOn(window, 'getSelection')
      .mockReturnValue({ toString: () => 'selected text' } as Selection);
    fireEvent.keyDown(document.body, { key: 'd' });
    expect(textarea).toHaveValue('a');
    selectionSpy.mockRestore();
    await user.clear(textarea);
  });
});

describe('CHAT-M2 drop overlay and image lightbox', () => {
  it('shows the drop overlay and routes dropped files into the draft', async () => {
    render(
      <ChatDraftHero
        roles={[ROLE_A]}
        configs={[config]}
        runtimes={[runtime]}
        runtimeStatuses={{ [runtime.runtimeId]: nativeStatus }}
        loading={false}
        error={null}
        onCreated={() => undefined}
        onCancel={() => undefined}
      />
    );
    const hero = document.querySelector('.chat-draft-hero')!;
    const file = new File(['hello'], 'note.txt', { type: 'text/plain' });
    fireEvent.dragEnter(hero, {
      dataTransfer: { types: ['Files'], files: [file] }
    });
    expect(screen.getByText('释放文件以添加附件')).toBeVisible();
    fireEvent.drop(hero, {
      dataTransfer: { types: ['Files'], files: [file] }
    });
    expect(screen.queryByText('释放文件以添加附件')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('note.txt')).toBeVisible());
  });

  it('opens the image lightbox from a thumbnail, closes with Escape and revokes preview URLs', async () => {
    const user = userEvent.setup();
    const createObjectURL = vi.fn(() => 'blob:preview');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL });
    fileStore.get.mockResolvedValue(new Blob(['png'], { type: 'image/png' }));
    const rendered = render(
      <ChatComposer
        {...(composerProps({
          attachments: [
            {
              clientUploadId: 'upload-1',
              filename: 'shot.png',
              contentType: 'image/png',
              sizeBytes: 3,
              status: 'ready'
            }
          ],
          draftStorageChatId: baseChat.chatId
        }) as Parameters<typeof ChatComposer>[0])}
      />
    );
    const thumb = await screen.findByRole('button', { name: '预览图片附件 shot.png' });
    await user.click(thumb);
    const dialog = screen.getByRole('dialog', { name: '图片附件 shot.png' });
    expect(within(dialog).getByRole('img', { name: 'shot.png' })).toHaveAttribute(
      'src',
      'blob:preview'
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '图片附件 shot.png' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(thumb);
    rendered.unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:preview');
  });

  it('closes the lightbox from its explicit close button', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <AttachmentLightbox
        src="blob:test"
        filename="preview.png"
        onClose={onClose}
      />
    );
    await user.click(screen.getByRole('button', { name: '关闭图片预览' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('CHAT-M2 permission overlay isolation', () => {
  it('marks an override, joins the overlay stack and only consumes the top Escape', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <PermissionModeMenu
        value="auto"
        isOverride
        supportedModes={new Set(['auto', 'plan', 'full-access'])}
        onSelect={onSelect}
      />
    );
    const trigger = screen.getByRole('button', { name: '权限模式' });
    expect(trigger).toHaveClass('is-override');
    await user.click(trigger);
    expect(screen.getByRole('menu', { name: '权限模式选择' })).toBeVisible();
    const other = Symbol('other-overlay');
    pushOverlay(other);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByRole('menu', { name: '权限模式选择' })).toBeVisible();
    removeOverlay(other);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: '权限模式选择' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });
});

describe('CHAT-M2 composer keyboard shortcuts', () => {
  it('keeps Enter enqueueing while an agent is running', () => {
    const onSend = vi.fn(async () => true);
    render(
      <ChatComposer
        {...(composerProps({ running: true, value: '排队消息', onSend }) as Parameters<
          typeof ChatComposer
        >[0])}
      />
    );
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', code: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('排队消息', []);
  });

  it('sends on Cmd+Enter when idle and interrupts on Cmd+Enter while running', async () => {
    const onSend = vi.fn(async () => true);
    const onInterruptAndSend = vi.fn(async () => true);
    const { unmount } = render(
      <StatefulComposer onSend={onSend} onInterruptAndSend={onInterruptAndSend} />
    );
    let textarea = screen.getByRole('textbox', { name: `给 ${ROLE_A.name} 发消息` });
    await userEvent.setup().type(textarea, '快捷键');
    fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true });
    expect(onSend).toHaveBeenCalledWith('快捷键', []);
    unmount();

    render(
      <ChatComposer
        {...(composerProps({
          running: true,
          interruptEligible: true,
          value: '运行中',
          onInterruptAndSend
        }) as Parameters<typeof ChatComposer>[0])}
      />
    );
    textarea = screen.getByRole('textbox', { name: `给 ${ROLE_A.name} 发消息` });
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });
    expect(onInterruptAndSend).toHaveBeenCalledTimes(1);
  });
});

describe('CHAT-M2 draft hero model override', () => {
  it('persists the chosen draft model and updates the hero labels immediately', async () => {
    const user = userEvent.setup();
    render(
      <ChatDraftHero
        roles={[ROLE_A]}
        configs={[config]}
        runtimes={[runtime]}
        runtimeStatuses={{ [runtime.runtimeId]: nativeStatus }}
        loading={false}
        error={null}
        onCreated={() => undefined}
        onCancel={() => undefined}
      />
    );
    await user.click(screen.getByRole('button', { name: '模型与思考设置' }));
    await user.click(screen.getByRole('option', { name: /GPT-5 mini/ }));
    await waitFor(() =>
      expect(screen.getAllByText(/openai \/ gpt-5-mini/).length).toBeGreaterThan(0)
    );
    const meta = JSON.parse(
      window.sessionStorage.getItem('sidera.chat-new-draft-meta.v1') ?? '{}'
    ) as { model?: { modelId?: string } };
    expect(meta.model?.modelId).toBe('gpt-5-mini');
  });
});

describe('CHAT-M2 R2 repairs', () => {
  it('keeps stash, restore and paste-chip expansion lossless in the draft hero', async () => {
    const user = userEvent.setup();
    render(
      <ChatDraftHero
        roles={[ROLE_A, ROLE_B]}
        configs={[config]}
        runtimes={[runtime]}
        runtimeStatuses={{ [runtime.runtimeId]: nativeStatus }}
        initialDirectory="/repo"
        loading={false}
        error={null}
        onCreated={() => undefined}
        onCancel={() => undefined}
      />
    );
    const textarea = screen.getByRole('textbox', { name: `给 ${ROLE_A.name} 发消息` });
    await user.type(textarea, '草稿正文');

    await user.click(screen.getByRole('button', { name: '添加附件或引用' }));
    await user.click(screen.getByRole('menuitem', { name: /引用工作区文件/ }));
    await user.type(screen.getByRole('textbox', { name: '项目相对路径' }), 'src/app.ts');
    await user.type(screen.getByRole('textbox', { name: '起始行（可选）' }), '1');
    await user.type(screen.getByRole('textbox', { name: '结束行（可选）' }), '2');
    await user.click(screen.getByRole('button', { name: '添加引用' }));
    expect(screen.getByText('src/app.ts:1-2')).toBeVisible();

    const large = Array.from({ length: 160 }, (_, index) => `R2 大段粘贴 ${index}`).join('\n');
    fireEvent.paste(textarea, {
      clipboardData: { files: [], getData: () => large }
    });
    expect(screen.getByRole('button', { name: '预览粘贴文本' })).toBeVisible();

    await user.click(screen.getByRole('button', { name: '暂存当前草稿' }));
    expect(textarea).toHaveValue('');
    expect(screen.queryByText('src/app.ts:1-2')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '预览粘贴文本' })).not.toBeInTheDocument();
    const stash = loadChatStash();
    expect(stash).toHaveLength(1);
    expect(stash[0]?.text).toBe('草稿正文');
    expect(stash[0]?.projectRefs).toEqual([
      { relativePath: 'src/app.ts', lineStart: 1, lineEnd: 2 }
    ]);
    expect(stash[0]?.pastedBlocks).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: '打开草稿暂存箱' }));
    await user.click(screen.getByRole('button', { name: /恢复暂存草稿：草稿正文/ }));
    expect(textarea).toHaveValue('草稿正文');
    expect(screen.getByText('src/app.ts:1-2')).toBeVisible();
    expect(screen.getByRole('button', { name: '预览粘贴文本' })).toBeVisible();
    expect(loadChatStash()).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: '将粘贴文本展开回输入框' }));
    expect(textarea).toHaveValue(`草稿正文\n\n${large}`);
    expect(screen.queryByRole('button', { name: '预览粘贴文本' })).not.toBeInTheDocument();
  });

  it('migrates the original text and pasted blocks without double concatenation', async () => {
    const user = userEvent.setup();
    const createdChat: ChatSummary = {
      ...baseChat,
      chatId: 'migrated-chat',
      title: '迁移会话'
    };
    api.createChat.mockResolvedValue(createdChat);
    api.submitInput.mockRejectedValueOnce(new Error('boom'));
    const onCreated = vi.fn();
    render(
      <ChatDraftHero
        roles={[ROLE_A]}
        configs={[config]}
        runtimes={[runtime]}
        runtimeStatuses={{ [runtime.runtimeId]: nativeStatus }}
        loading={false}
        error={null}
        onCreated={onCreated}
        onCancel={() => undefined}
      />
    );
    const textarea = screen.getByRole('textbox', { name: `给 ${ROLE_A.name} 发消息` });
    await user.type(textarea, '原始正文');
    const large = '迁移大段文本'.repeat(2000);
    fireEvent.paste(textarea, {
      clipboardData: { files: [], getData: () => large }
    });
    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    const migrated = loadChatDraft('migrated-chat');
    expect(migrated.text).toBe('原始正文');
    expect(migrated.pastedBlocks).toHaveLength(1);
    expect(migrated.pastedBlocks?.[0]?.text).toBe(large);
  });

  it('authorizes an ordinary command-style send with pasted blocks', async () => {
    const user = userEvent.setup();
    const block: ChatPastedTextBlock = {
      id: 'ordinary-block',
      text: '普通消息大段块',
      lineCount: 160,
      charCount: 9000
    };
    updateChatDraft(
      baseChat.chatId,
      '/unknown-cmd',
      [],
      0,
      undefined,
      undefined,
      [block]
    );
    renderWorkspace();
    expect(screen.getByRole('textbox')).toHaveValue('/unknown-cmd');
    await user.click(screen.getByRole('button', { name: '作为普通消息发送' }));
    await waitFor(() =>
      expect(api.submitInput).toHaveBeenCalledWith(
        baseChat.chatId,
        expect.objectContaining({
          kind: 'message',
          text: `${block.text}\n\n/unknown-cmd`
        })
      )
    );
  });

  it('keeps a real ChatWorkspace PNG blob for the thumbnail and clears it after send', async () => {
    const user = userEvent.setup();
    const bytes = 'workspace-png-bytes';
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    api.uploadAttachment.mockImplementation(
      async (
        chatId: string,
        input: { clientUploadId: string; blob: Blob }
      ) => ({
        chatId,
        clientUploadId: input.clientUploadId,
        attachmentId: 'attachment-png',
        sizeBytes: input.blob.size,
        sha256
      })
    );
    fileStore.get.mockResolvedValue(new Blob([bytes], { type: 'image/png' }));
    const createObjectURL = vi.fn(() => 'blob:workspace-preview');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL });

    renderWorkspace();
    await user.upload(
      screen.getByLabelText('选择附件文件'),
      new File([bytes], 'diagram.png', { type: 'image/png' })
    );
    await waitFor(() => expect(api.uploadAttachment).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText('已暂存')).toBeVisible());
    const thumb = await screen.findByRole('button', {
      name: '预览图片附件 diagram.png'
    });
    const uploadId = (api.uploadAttachment.mock.calls[0]![1] as {
      clientUploadId: string;
    }).clientUploadId;
    expect(fileStore.delete).not.toHaveBeenCalledWith(baseChat.chatId, uploadId);

    await user.click(thumb);
    expect(
      screen.getByRole('dialog', { name: '图片附件 diagram.png' })
    ).toBeVisible();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(
      screen.queryByRole('dialog', { name: '图片附件 diagram.png' })
    ).not.toBeInTheDocument();

    await user.type(screen.getByRole('textbox'), '发送图片');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() =>
      expect(fileStore.delete).toHaveBeenCalledWith(baseChat.chatId, uploadId)
    );
  });

  it('adds a file dropped on the composer exactly once and closes the overlay', async () => {
    render(
      <ChatDraftHero
        roles={[ROLE_A]}
        configs={[config]}
        runtimes={[runtime]}
        runtimeStatuses={{ [runtime.runtimeId]: nativeStatus }}
        loading={false}
        error={null}
        onCreated={() => undefined}
        onCancel={() => undefined}
      />
    );
    const hero = document.querySelector('.chat-draft-hero')!;
    const composer = document.querySelector('.composer')!;
    const file = new File(['once'], 'once.txt', { type: 'text/plain' });
    fireEvent.dragEnter(hero, {
      dataTransfer: { types: ['Files'], files: [file] }
    });
    expect(screen.getByText('释放文件以添加附件')).toBeVisible();
    fireEvent.drop(composer, {
      dataTransfer: { types: ['Files'], files: [file] }
    });
    await waitFor(() => expect(screen.getByText('once.txt')).toBeVisible());
    expect(fileStore.put).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('释放文件以添加附件')).not.toBeInTheDocument();
  });

  it('ignores file drops for archived workspaces', async () => {
    const archived: ChatSummary = { ...baseChat, status: 'archived' };
    data.chat = archived;
    renderWorkspace(archived);
    const composer = document.querySelector('.composer')!;
    fireEvent.drop(composer, {
      dataTransfer: {
        types: ['Files'],
        files: [new File(['no'], 'ignored.txt', { type: 'text/plain' })]
      }
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(fileStore.put).not.toHaveBeenCalled();
    expect(api.uploadAttachment).not.toHaveBeenCalled();
    expect(loadChatDraft(baseChat.chatId).attachments).toHaveLength(0);
  });

  it('does not re-push a lower composer popover when its parent rerenders', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <ComposerModelEffortPopover
        summaryLabel="gpt-5"
        nativeModels={nativeStatus.models}
        currentModel={undefined}
        onApply={vi.fn()}
        onReturnFocus={() => undefined}
      />
    );
    await user.click(screen.getByRole('button', { name: '模型与思考设置' }));
    expect(screen.getByRole('dialog', { name: '模型与思考设置' })).toBeVisible();
    const upper = Symbol('command-palette');
    pushOverlay(upper);
    rerender(
      <ComposerModelEffortPopover
        summaryLabel="gpt-5"
        nativeModels={nativeStatus.models}
        currentModel={undefined}
        onApply={vi.fn()}
        onReturnFocus={() => undefined}
      />
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: '模型与思考设置' })).toBeVisible();
    removeOverlay(upper);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(
      screen.queryByRole('dialog', { name: '模型与思考设置' })
    ).not.toBeInTheDocument();
  });

  it('releases the stash overlay when the last entry disappears while open', async () => {
    const user = userEvent.setup();
    const entry = {
      id: 'stash-only',
      createdAt: at,
      text: '最后一条',
      projectRefs: [],
      pastedBlocks: [],
      activeSkill: null
    };
    const { rerender } = render(
      <ComposerStashMenu
        entries={[entry]}
        onRestore={vi.fn()}
        onDelete={vi.fn()}
      />
    );
    await user.click(screen.getByRole('button', { name: '打开草稿暂存箱' }));
    expect(hasOpenOverlay()).toBe(true);
    rerender(<ComposerStashMenu entries={[]} onRestore={vi.fn()} onDelete={vi.fn()} />);
    await waitFor(() => expect(hasOpenOverlay()).toBe(false));
  });

  it('returns focus to the paste chip when the preview is closed by its button', async () => {
    const user = userEvent.setup();
    render(<StatefulComposer />);
    const textarea = screen.getByRole('textbox', { name: `给 ${ROLE_A.name} 发消息` });
    fireEvent.paste(textarea, {
      clipboardData: { files: [], getData: () => 'x'.repeat(9000) }
    });
    const chip = screen.getByRole('button', { name: '预览粘贴文本' });
    await user.click(chip);
    await user.click(screen.getByRole('button', { name: '关闭粘贴文本预览' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '粘贴文本预览' })).not.toBeInTheDocument()
    );
    await waitFor(() => expect(document.activeElement).toBe(chip));
  });

  it('blocks the composer role picker while a role switch intent is pending', async () => {
    const user = userEvent.setup();
    data.chat = baseChat;
    setRoleSwitchIntent({
      chatId: baseChat.chatId,
      operationId: crypto.randomUUID(),
      expectedRevision: 1,
      fromRoleId: ROLE_A.roleId,
      toRoleId: ROLE_B.roleId,
      runtimeId: runtime.runtimeId,
      phase: 'unknown'
    });
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '切换当前智能体' }));
    const dialog = screen.getByRole('dialog', { name: '切换当前智能体' });
    expect(
      within(dialog).getByText('已有更换智能体操作待核对，请先核对或重放原操作。')
    ).toBeVisible();
    expect(
      within(dialog).getByRole('option', { name: /架构审校员/ })
    ).toBeDisabled();
  });

  it('keeps the role popover open and shows the alert when the switch is refused', async () => {
    const user = userEvent.setup();
    api.switchChatRole.mockRejectedValue(new ApiError(409, 'chat_busy', 'busy'));
    renderWorkspace();
    await user.click(screen.getByRole('button', { name: '切换当前智能体' }));
    const dialog = screen.getByRole('dialog', { name: '切换当前智能体' });
    await user.click(within(dialog).getByRole('option', { name: /架构审校员/ }));
    await user.click(within(dialog).getByRole('button', { name: '确认切换智能体' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent(/占用/);
    expect(screen.getByRole('dialog', { name: '切换当前智能体' })).toBeVisible();
  });

  it('ignores legacy IME keyCode 229 in the global input hook', () => {
    render(<StatefulComposer globalInputEnabled />);
    const textarea = screen.getByRole('textbox', { name: `给 ${ROLE_A.name} 发消息` });
    const imeEvent = new KeyboardEvent('keydown', {
      key: 'a',
      bubbles: true,
      isComposing: false
    });
    Object.defineProperty(imeEvent, 'keyCode', { get: () => 229 });
    window.dispatchEvent(imeEvent);
    expect(textarea).toHaveValue('');
    fireEvent.keyDown(document.body, { key: 'b' });
    expect(textarea).toHaveValue('b');
  });

  it('resets history navigation after a successful send', async () => {
    const user = userEvent.setup();
    function HistoryHarness() {
      const [value, setValue] = useState('');
      return (
        <ChatComposer
          {...(composerProps({
            value,
            onChange: setValue,
            sentHistory: ['旧消息', '最新消息'],
            onSend: vi.fn(async () => {
              setValue('');
              return true;
            })
          }) as Parameters<typeof ChatComposer>[0])}
        />
      );
    }
    render(<HistoryHarness />);
    const textarea = screen.getByRole('textbox', { name: `给 ${ROLE_A.name} 发消息` });
    fireEvent.keyDown(textarea, { key: 'ArrowUp' });
    expect(textarea).toHaveValue('最新消息');
    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(textarea).toHaveValue(''));
    fireEvent.keyDown(textarea, { key: 'ArrowUp' });
    expect(textarea).toHaveValue('最新消息');
    fireEvent.keyDown(textarea, { key: 'ArrowDown' });
    expect(textarea).toHaveValue('');
  });

  it('does not clear an existing thinking override for an unknown manual model', async () => {
    const user = userEvent.setup();
    const chat: ChatSummary = {
      ...baseChat,
      settings: {
        model: { providerId: 'openai', modelId: 'gpt-5' },
        thinking: { variant: 'high' }
      }
    };
    data.chat = chat;
    render(
      <ChatWorkspace
        chat={chat}
        role={ROLE_A}
        roles={[ROLE_A, ROLE_B]}
        configs={[config]}
        runtimes={[runtime]}
        runtimeStatuses={{}}
        onChatChanged={() => undefined}
        onArchive={async () => undefined}
      />
    );
    await user.click(screen.getByRole('button', { name: '模型与思考设置' }));
    const provider = screen.getByRole('textbox', { name: '手动 Provider' });
    const model = screen.getByRole('textbox', { name: '手动 Model' });
    await user.clear(provider);
    await user.type(provider, 'local');
    await user.clear(model);
    await user.type(model, 'unknown-model');
    await user.click(screen.getByRole('button', { name: '应用模型' }));
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledTimes(1));
    const body = api.updateSettings.mock.calls[0]![1] as Record<string, unknown>;
    expect(body.model).toEqual({ providerId: 'local', modelId: 'unknown-model' });
    expect(body).not.toHaveProperty('thinking');
  });
});

describe('CHAT-M2 QA-FIX pill and boundary repairs', () => {
  it('clears the pending handoff when the role pill is collapsed and reopened', async () => {
    const user = userEvent.setup();
    api.switchChatRole.mockImplementation(async (_chatId, request) => ({
      operationId: request.operationId,
      chatId: baseChat.chatId,
      status: 'accepted',
      fromRoleId: ROLE_A.roleId,
      toRoleId: ROLE_B.roleId,
      targetRoleRevision: ROLE_B.revision,
      runtimeId: runtime.runtimeId,
      revision: 2
    }));
    api.getChat.mockResolvedValue({
      ...baseChat,
      roleId: ROLE_B.roleId,
      revision: 2
    });
    renderWorkspace();
    const trigger = screen.getByRole('button', { name: '切换当前智能体' });
    await user.click(trigger);
    let dialog = screen.getByRole('dialog', { name: '切换当前智能体' });
    await user.click(within(dialog).getByRole('option', { name: /架构审校员/ }));
    expect(within(dialog).getByRole('button', { name: '确认切换智能体' })).toBeVisible();

    await user.click(trigger);
    expect(screen.queryByRole('dialog', { name: '切换当前智能体' })).not.toBeInTheDocument();
    await user.click(trigger);
    dialog = screen.getByRole('dialog', { name: '切换当前智能体' });
    expect(
      within(dialog).queryByRole('button', { name: '确认切换智能体' })
    ).not.toBeInTheDocument();

    await user.click(within(dialog).getByRole('option', { name: /架构审校员/ }));
    await user.click(within(dialog).getByRole('button', { name: '确认切换智能体' }));
    await waitFor(() => expect(api.switchChatRole).toHaveBeenCalledTimes(1));
    expect(api.switchChatRole.mock.calls[0]![1]).toMatchObject({
      expectedRevision: 1,
      roleId: ROLE_B.roleId
    });
  });

  it('resets history navigation after an ordinary command-style send', async () => {
    const user = userEvent.setup();
    function OrdinaryHistoryHarness() {
      const [value, setValue] = useState('');
      return (
        <ChatComposer
          {...(composerProps({
            value,
            onChange: setValue,
            sentHistory: ['旧历史', '/unknown-history'],
            onSendOrdinary: vi.fn(async () => {
              setValue('');
            })
          }) as Parameters<typeof ChatComposer>[0])}
        />
      );
    }
    render(<OrdinaryHistoryHarness />);
    const textarea = screen.getByRole('textbox', { name: `给 ${ROLE_A.name} 发消息` });
    fireEvent.keyDown(textarea, { key: 'ArrowUp' });
    expect(textarea).toHaveValue('/unknown-history');
    await user.click(screen.getByRole('button', { name: '作为普通消息发送' }));
    await waitFor(() => expect(textarea).toHaveValue(''));
    fireEvent.keyDown(textarea, { key: 'ArrowUp' });
    expect(textarea).toHaveValue('/unknown-history');
  });

  it('copies an uploaded PNG blob into the migrated chat draft after first-send failure', async () => {
    const user = userEvent.setup();
    const bytes = 'migrated-png-bytes';
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const migratedChat: ChatSummary = {
      ...baseChat,
      chatId: 'migrated-png-chat',
      title: '迁移图片'
    };
    api.createChat.mockResolvedValue(migratedChat);
    api.uploadAttachment.mockImplementation(
      async (
        chatId: string,
        input: { clientUploadId: string; blob: Blob }
      ) => ({
        chatId,
        clientUploadId: input.clientUploadId,
        attachmentId: 'migrated-png-attachment',
        sizeBytes: input.blob.size,
        sha256
      })
    );
    api.submitInput.mockRejectedValueOnce(new Error('first send failed'));
    fileStore.get.mockResolvedValue(new Blob([bytes], { type: 'image/png' }));
    const onCreated = vi.fn();
    render(
      <ChatDraftHero
        roles={[ROLE_A]}
        configs={[config]}
        runtimes={[runtime]}
        runtimeStatuses={{ [runtime.runtimeId]: nativeStatus }}
        loading={false}
        error={null}
        onCreated={onCreated}
        onCancel={() => undefined}
      />
    );
    await user.upload(
      screen.getByLabelText('选择附件文件'),
      new File([bytes], 'migrated.png', { type: 'image/png' })
    );
    await waitFor(() =>
      expect(loadChatDraft('__new__').attachments[0]?.status).toBe('ready')
    );
    const uploadId = loadChatDraft('__new__').attachments[0]!.clientUploadId;
    await user.type(
      screen.getByRole('textbox', { name: `给 ${ROLE_A.name} 发消息` }),
      '首句失败'
    );
    fireEvent.keyDown(screen.getByRole('textbox', { name: `给 ${ROLE_A.name} 发消息` }), {
      key: 'Enter',
      code: 'Enter'
    });
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(api.uploadAttachment).toHaveBeenCalledTimes(1);
    expect(fileStore.put).toHaveBeenCalledWith(
      migratedChat.chatId,
      uploadId,
      expect.anything()
    );
    expect(fileStore.delete).toHaveBeenCalledWith('__new__', uploadId);
    const migrated = loadChatDraft(migratedChat.chatId);
    expect(migrated.attachments[0]).toMatchObject({
      clientUploadId: uploadId,
      status: 'ready',
      attachmentId: 'migrated-png-attachment'
    });
  });
});

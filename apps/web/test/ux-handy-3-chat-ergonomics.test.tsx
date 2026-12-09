// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ChatRecord,
  ChatSummary,
  ResourceSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation
} from '../src/features/chat/types.js';
import { ChatComposer } from '../src/features/chat/ChatComposer.js';
import { ChatDraftHero } from '../src/features/chat/ChatDraftHero.js';
import { ChatWorkspace } from '../src/features/chat/ChatWorkspace.js';
import { MermaidBlock } from '../src/features/chat/MermaidBlock.js';
import { CommandPalette } from '../src/shared/ui/CommandPalette.js';
import {
  parseShellCommandInput,
  parseShellCommandRecord,
  placeShellCommands,
  shellCommandEntries
} from '../src/features/chat/chatRecords.js';
import {
  classifySingleTool,
  extractCodeModeSummary
} from '../src/features/chat/activitySummary.js';
import {
  collectWorkspaceMentionTree,
  mergeWorkspaceMentionCandidates
} from '../src/features/chat/atMentions.js';
import type { TraceTool } from '../src/features/chat/trace.js';
import {
  clearChatDraft,
  clearNewChatDraftMeta,
  saveNewChatDraftMeta
} from '../src/features/chat/draft.js';
import { clearRoleSwitchIntents } from '../src/features/chat/roleSwitchIntent.js';
import { clearPendingSubmissions } from '../src/features/chat/pendingSubmissions.js';
import { clearPriorityControls } from '../src/features/chat/priorityControl.js';

const api = vi.hoisted(() => ({
  getResource: vi.fn(),
  getSkillPackage: vi.fn(),
  createChat: vi.fn(),
  runShellCommand: vi.fn(),
  updateSettings: vi.fn(),
  searchChats: vi.fn(),
  submitInput: vi.fn(),
  getExecution: vi.fn(),
  getProjectContext: vi.fn(),
  getDirectorySuggestions: vi.fn(),
  getChatWorkspaceFilePreviewText: vi.fn(),
  openLocalWorkspaceTarget: vi.fn(),
  getChatWorkspace: vi.fn()
}));

const data = vi.hoisted(() => ({
  refresh: vi.fn(async () => undefined),
  applyAuthoritativeChat: vi.fn(),
  inputs: [] as ChatRecord[],
  records: [] as ChatRecord[],
  chat: null as ChatSummary | null
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      ...api
    }
  };
});

vi.mock('../src/features/chat/useChatData.js', () => ({
  useChatData: () => ({
    chat: data.chat ?? baseChat,
    inputs: [],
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

const at = '2026-12-10T00:00:00.000Z';
const runtime: RuntimeInstallation = {
  runtimeId: 'runtime-1',
  kind: 'opencode',
  executablePath: '/usr/local/bin/opencode',
  version: '1.0.0',
  capabilities: {
    resources: {
      status: 'supported',
      constraints: { mcpTransports: ['stdio', 'http'] }
    }
  },
  registeredAt: at
};
const config: RuntimeConfigSummary = {
  runtimeConfigId: 'config-1',
  name: 'OpenCode',
  description: '',
  runtimeId: runtime.runtimeId,
  revision: 1,
  createdAt: at,
  updatedAt: at,
  archived: false,
  credentialIds: [],
  missing: [],
  runnable: true
};
const RESOURCE_ID = '33333333-3333-4333-8333-333333333333';
const role: RoleSummary = {
  roleId: 'role-1',
  name: '开发助手',
  description: '写代码',
  instructions: '',
  revision: 1,
  createdAt: at,
  updatedAt: at,
  archived: false,
  runtimeConfigId: config.runtimeConfigId,
  resources: [{ resourceId: RESOURCE_ID, revision: 2 }],
  missing: [],
  runnable: true
};
const resource: ResourceSummary = {
  resourceId: RESOURCE_ID,
  kind: 'skill',
  name: '代码审查',
  description: '审查代码',
  revision: 2,
  createdAt: at,
  updatedAt: at,
  archived: false,
  ownership: { kind: 'shared' },
  configuration: {},
  missing: [],
  runnable: true
};
const baseChat: ChatSummary = {
  chatId: 'chat-uxh3',
  roleId: role.roleId,
  title: 'UXH3 对话',
  status: 'active',
  queuePaused: false,
  settings: {},
  revision: 1,
  createdAt: at,
  updatedAt: at
};

function shellRecord(overrides: Partial<ChatRecord['data']> = {}): ChatRecord {
  return {
    chatId: baseChat.chatId,
    sequence: 2,
    kind: 'chat.shell_command',
    data: {
      schema: 'sidera.chat-shell-command.v1',
      commandId: '44444444-4444-4444-8444-444444444444',
      command: 'printf hi',
      directory: '/repo',
      exitCode: 0,
      signal: null,
      timedOut: false,
      truncated: false,
      stdout: 'hi',
      stderr: '',
      durationMs: 12,
      ...overrides
    },
    createdAt: at
  };
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  clearChatDraft('__new__');
  clearChatDraft(baseChat.chatId);
  clearNewChatDraftMeta();
  clearRoleSwitchIntents();
  clearPendingSubmissions();
  clearPriorityControls();
  data.inputs = [];
  data.records = [];
  data.chat = baseChat;
  for (const mock of Object.values(api)) mock.mockReset();
  api.getResource.mockResolvedValue(resource);
  api.getSkillPackage.mockResolvedValue({
    resourceId: RESOURCE_ID,
    revision: 2,
    files: [
      {
        path: 'SKILL.md',
        encoding: 'utf8',
        mediaType: 'text/markdown',
        size: 60,
        content: '---\nname: review-skill\ndescription: 审查代码\n---\n\n# Review\n'
      }
    ]
  });
  api.createChat.mockResolvedValue(baseChat);
  api.submitInput.mockResolvedValue({
    inputId: '55555555-5555-4555-8555-555555555555',
    chatId: baseChat.chatId,
    status: 'accepted'
  });
  api.runShellCommand.mockResolvedValue({
    commandId: '44444444-4444-4444-8444-444444444444',
    chatId: baseChat.chatId,
    status: 'accepted',
    record: shellRecord()
  });
  api.searchChats.mockResolvedValue([]);
  api.getProjectContext.mockResolvedValue({ authorized: true });
  api.getDirectorySuggestions.mockResolvedValue({
    chatId: baseChat.chatId,
    scope: 'authorized-roots',
    suggestions: [],
    truncated: false
  });
  api.getExecution.mockRejectedValue(new Error('none'));
  api.getChatWorkspaceFilePreviewText.mockResolvedValue({
    kind: 'text',
    path: 'src/app.ts',
    sizeBytes: 20,
    truncated: false,
    content: 'export const a = 1;\n'
  });
  api.openLocalWorkspaceTarget.mockResolvedValue({
    opened: true,
    appId: 'cursor',
    targetPath: '/repo/src/app.ts',
    command: 'cursor',
    args: []
  });
  api.getChatWorkspace.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('UX-HANDY-3 shell command parsing and placement', () => {
  it('recognizes only a non-empty leading ! command and rejects skill messages', () => {
    expect(parseShellCommandInput('!git status')).toBe('git status');
    expect(parseShellCommandInput('  ! npm test  ')).toBe('npm test');
    expect(parseShellCommandInput('!')).toBeNull();
    expect(parseShellCommandInput('!   ')).toBeNull();
    expect(parseShellCommandInput('!ls') === 'ls').toBe(true);
    expect(parseShellCommandInput('[Skill: review] !ls')).toBeNull();
    expect(parseShellCommandInput('hello')).toBeNull();
  });

  it('parses strict shell records, dedupes by sequence, and anchors them before inputs', () => {
    const record = shellRecord();
    const parsed = parseShellCommandRecord(record);
    expect(parsed).toMatchObject({
      chatId: baseChat.chatId,
      sequence: 2,
      command: 'printf hi',
      stdout: 'hi',
      exitCode: 0
    });
    expect(shellCommandEntries([record, record], baseChat.chatId)).toHaveLength(1);
    expect(parseShellCommandRecord({ ...record, kind: 'local_command' })).toBeNull();
    expect(
      parseShellCommandRecord({ ...record, data: { ...record.data, stdout: 1 } })
    ).toBeNull();
    const placement = placeShellCommands(
      [{ input: { inputId: 'input-1' } } as never],
      [
        record,
        {
          ...record,
          sequence: 3,
          kind: 'input.submitted',
          data: { inputId: 'input-1' }
        }
      ],
      baseChat.chatId
    );
    expect(placement.beforeInput.get('input-1')).toHaveLength(1);
    expect(placement.trailing).toHaveLength(0);
  });
});

describe('UX-HANDY-3 shell command timeline', () => {
  it('renders a terminal receipt card with status, output and copy action', async () => {
    data.records = [shellRecord()];
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText');
    render(
      <ChatWorkspace
        chat={baseChat}
        role={role}
        roles={[role]}
        configs={[config]}
        runtimes={[runtime]}
        onChatChanged={() => undefined}
        onArchive={async () => undefined}
        onStartNewChat={vi.fn()}
      />
    );
    expect(await screen.findByText('$ printf hi')).toBeVisible();
    expect(screen.getByText('退出码 0')).toBeVisible();
    expect(screen.getByText('12 ms')).toBeVisible();
    expect(screen.getByText('hi')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '复制输出' }));
    expect(writeText).toHaveBeenCalledWith('hi');
  });

  it('counts collapsed shell lines without the trailing POSIX newline', async () => {
    data.records = [
      shellRecord({
        stdout: `${Array.from({ length: 20 }, (_, index) => String(index + 1)).join('\n')}\n`
      })
    ];
    render(
      <ChatWorkspace
        chat={baseChat}
        role={role}
        roles={[role]}
        configs={[config]}
        runtimes={[runtime]}
        onChatChanged={() => undefined}
        onArchive={async () => undefined}
        onStartNewChat={vi.fn()}
      />
    );
    expect(
      await screen.findByRole('button', { name: '展开全部（20 行）' })
    ).toBeVisible();
  });

  it('disables workspace file references for an unbound existing chat', async () => {
    const user = userEvent.setup();
    render(
      <ChatWorkspace
        chat={baseChat}
        role={role}
        roles={[role]}
        configs={[config]}
        runtimes={[runtime]}
        onChatChanged={() => undefined}
        onArchive={async () => undefined}
        onStartNewChat={vi.fn()}
      />
    );
    await user.click(await screen.findByRole('button', { name: '添加附件或引用' }));
    const reference = screen.getByRole('menuitem', { name: /引用工作区文件/ });
    expect(reference).toBeDisabled();
    expect(reference).toHaveAttribute('title', '请先选择工作区目录');
  });

  it('keeps the draft and explains the missing workspace before any model send', async () => {
    const user = userEvent.setup();
    render(
      <ChatWorkspace
        chat={baseChat}
        role={role}
        roles={[role]}
        configs={[config]}
        runtimes={[runtime]}
        onChatChanged={() => undefined}
        onArchive={async () => undefined}
        onStartNewChat={vi.fn()}
      />
    );
    const composer = await screen.findByRole('textbox', {
      name: `给 ${role.name} 发消息`
    });
    await user.type(composer, '!git status');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    expect(
      (await screen.findAllByText('请先为对话绑定工作区目录，再使用 `!` 运行本机命令。'))[0]
    ).toBeVisible();
    expect(api.runShellCommand).not.toHaveBeenCalled();
    expect(api.submitInput).not.toHaveBeenCalled();
    expect(composer).toHaveValue('!git status');
  });
});

describe('UX-HANDY-3 draft hero skills and shell guard', () => {
  it('shows verified mounted skills in the first-round slash menu', async () => {
    const user = userEvent.setup();
    render(
      <ChatDraftHero
        roles={[role]}
        resources={[resource]}
        configs={[config]}
        runtimes={[runtime]}
        loading={false}
        error={null}
        onCreated={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    await waitFor(() => expect(api.getSkillPackage).toHaveBeenCalled());
    const composer = screen.getByRole('textbox', { name: `给 ${role.name} 发消息` });
    await user.type(composer, '/');
    expect(await screen.findByRole('option', { name: /review-skill/ })).toBeVisible();
  });

  it('offers mounted skills from the plus menu too', async () => {
    const user = userEvent.setup();
    render(
      <ChatDraftHero
        roles={[role]}
        resources={[resource]}
        configs={[config]}
        runtimes={[runtime]}
        loading={false}
        error={null}
        onCreated={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    await waitFor(() => expect(api.getSkillPackage).toHaveBeenCalled());
    const composer = screen.getByRole('textbox', { name: `给 ${role.name} 发消息` });
    await user.type(composer, '保留这段草稿');
    await user.click(screen.getByRole('button', { name: '添加附件或引用' }));
    expect(screen.getByText('已挂载技能')).toBeVisible();
    await user.click(screen.getByRole('menuitem', { name: /代码审查/ }));
    expect(screen.getByRole('button', { name: /移除技能/ })).toBeVisible();
    expect(composer).toHaveValue('保留这段草稿');
  });

  it('sends a first-round skill message as a structured [Skill:] prompt', async () => {
    const user = userEvent.setup();
    const onCreated = vi.fn();
    render(
      <ChatDraftHero
        roles={[role]}
        resources={[resource]}
        configs={[config]}
        runtimes={[runtime]}
        loading={false}
        error={null}
        onCreated={onCreated}
        onCancel={vi.fn()}
      />
    );
    await waitFor(() => expect(api.getSkillPackage).toHaveBeenCalled());
    const composer = screen.getByRole('textbox', { name: `给 ${role.name} 发消息` });
    await user.type(composer, '/');
    await user.click(await screen.findByRole('option', { name: /review-skill/ }));
    await user.type(composer, '检查迁移');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() =>
      expect(api.submitInput).toHaveBeenCalledWith(
        baseChat.chatId,
        expect.objectContaining({ text: '[Skill: review-skill] 检查迁移' })
      )
    );
    expect(onCreated).toHaveBeenCalled();
  });

  it('runs a first-round ! command in a bound directory without a model input', async () => {
    const user = userEvent.setup();
    const onCreated = vi.fn();
    render(
      <ChatDraftHero
        roles={[role]}
        resources={[resource]}
        configs={[config]}
        runtimes={[runtime]}
        initialDirectory="/repo"
        loading={false}
        error={null}
        onCreated={onCreated}
        onCancel={vi.fn()}
      />
    );
    const composer = screen.getByRole('textbox', { name: `给 ${role.name} 发消息` });
    await user.type(composer, '!printf hi');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() =>
      expect(api.createChat).toHaveBeenCalledWith(
        expect.objectContaining({ directory: '/repo', title: '! printf hi' })
      )
    );
    await waitFor(() =>
      expect(api.runShellCommand).toHaveBeenCalledWith(
        baseChat.chatId,
        expect.objectContaining({ command: 'printf hi' })
      )
    );
    expect(api.submitInput).not.toHaveBeenCalled();
    expect(onCreated).toHaveBeenCalledWith(baseChat);
  });

  it('applies first-round model overrides and navigates into the new chat when ! fails', async () => {
    const user = userEvent.setup();
    saveNewChatDraftMeta({
      model: { providerId: 'fixture', modelId: 'fixture-model' },
      thinking: { variant: 'high' }
    });
    api.updateSettings.mockResolvedValue({ ...baseChat, revision: 2 });
    api.runShellCommand.mockRejectedValue(new Error('boom'));
    const onCreated = vi.fn();
    render(
      <ChatDraftHero
        roles={[role]}
        resources={[resource]}
        configs={[config]}
        runtimes={[runtime]}
        initialDirectory="/repo"
        loading={false}
        error={null}
        onCreated={onCreated}
        onCancel={vi.fn()}
      />
    );
    const composer = screen.getByRole('textbox', { name: `给 ${role.name} 发消息` });
    await user.type(composer, '!git status');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    await waitFor(() =>
      expect(api.updateSettings).toHaveBeenCalledWith(
        baseChat.chatId,
        expect.objectContaining({
          expectedRevision: baseChat.revision,
          model: { providerId: 'fixture', modelId: 'fixture-model' },
          thinking: { variant: 'high' }
        })
      )
    );
    await waitFor(() =>
      expect(onCreated).toHaveBeenCalledWith(
        expect.objectContaining({ chatId: baseChat.chatId }),
        expect.stringContaining('本机命令执行失败')
      )
    );
    expect(screen.getByRole('textbox', { name: `给 ${role.name} 发消息` })).toHaveValue('');
  });

  it('refuses ! without a workspace and never creates an empty chat', async () => {
    const user = userEvent.setup();
    render(
      <ChatDraftHero
        roles={[role]}
        resources={[resource]}
        configs={[config]}
        runtimes={[runtime]}
        loading={false}
        error={null}
        onCreated={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    const composer = screen.getByRole('textbox', { name: `给 ${role.name} 发消息` });
    await user.type(composer, '!git status');
    await user.click(screen.getByRole('button', { name: '发送消息' }));
    expect(
      (await screen.findAllByText('请先为对话绑定工作区目录，再使用 `!` 运行本机命令。'))[0]
    ).toBeVisible();
    expect(api.createChat).not.toHaveBeenCalled();
    expect(api.runShellCommand).not.toHaveBeenCalled();
  });
});

describe('UX-HANDY-3 reference picker', () => {
  it('filters workspace files, fills the path and adds a whole-file reference', async () => {
    const user = userEvent.setup();
    function Harness() {
      const [value, setValue] = useState('');
      const [refs, setRefs] = useState<readonly { relativePath: string }[]>([]);
      return (
        <ChatComposer
          value={value}
          onChange={setValue}
          projectRefs={refs}
          onProjectRefsChange={(next) => setRefs(next)}
          projectContext={{ authorized: true }}
          mentionCandidates={[
            { path: 'src/app.ts', name: 'app.ts', referenceable: true, source: 'git' },
            { path: 'docs/readme.md', name: 'readme.md', referenceable: true, source: 'tree' }
          ]}
          onRequestMentionCandidates={vi.fn()}
          draftUnsaved={false}
          attachments={[]}
          onFiles={vi.fn()}
          onRemoveAttachment={vi.fn()}
          onCheckAttachment={vi.fn()}
          onRetryAttachment={vi.fn()}
          onSend={vi.fn(async () => true)}
          onStop={vi.fn(async () => undefined)}
          sending={false}
          stopping={false}
          running={false}
          disabled={false}
          error={null}
          blockedReason={null}
          roleName={role.name}
        />
      );
    }
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: '添加附件或引用' }));
    await user.click(screen.getByRole('menuitem', { name: /引用工作区文件/ }));
    const path = screen.getByRole('textbox', { name: '项目相对路径' });
    await user.type(path, 'readme');
    const listbox = await screen.findByRole('listbox', { name: '可引用的工作区文件' });
    expect(within(listbox).getByText('docs/readme.md')).toBeVisible();
    await user.click(within(listbox).getByRole('button', { name: '引用整份' }));
    expect(screen.getByText('docs/readme.md')).toBeVisible();
  });
});

describe('UX-HANDY-3 bounded workspace pre-index', () => {
  it('indexes four directory levels within the 30-directory cap', async () => {
    const tree = new Map<string, readonly { path: string; name: string; kind: 'file' | 'directory'; expandable: boolean; ignoredOrHeavy: boolean; referenceable: boolean }[]>([
      ['', [
        { path: 'src', name: 'src', kind: 'directory', expandable: true, ignoredOrHeavy: false, referenceable: false },
        { path: 'README.md', name: 'README.md', kind: 'file', expandable: false, ignoredOrHeavy: false, referenceable: true }
      ]],
      ['src', [
        { path: 'src/utils', name: 'utils', kind: 'directory', expandable: true, ignoredOrHeavy: false, referenceable: false }
      ]],
      ['src/utils', [
        { path: 'src/utils/formatter.ts', name: 'formatter.ts', kind: 'file', expandable: false, ignoredOrHeavy: false, referenceable: true },
        { path: 'src/utils/deep', name: 'deep', kind: 'directory', expandable: true, ignoredOrHeavy: false, referenceable: false }
      ]],
      ['src/utils/deep', [
        { path: 'src/utils/deep/leaf.ts', name: 'leaf.ts', kind: 'file', expandable: false, ignoredOrHeavy: false, referenceable: true }
      ]]
    ]);
    const fetchTree = vi.fn(async (dirPath: string) => tree.get(dirPath) ?? []);
    const map = await collectWorkspaceMentionTree({
      fetchTree,
      signal: new AbortController().signal,
      rootEntries: tree.get('')!
    });
    const candidates = mergeWorkspaceMentionCandidates([], map);
    expect(candidates.map((candidate) => candidate.path)).toEqual(
      expect.arrayContaining(['src/utils/formatter.ts', 'src/utils/deep/leaf.ts'])
    );
    expect(fetchTree.mock.calls.length).toBeLessThanOrEqual(29);
  });
});

describe('UX-HANDY-3 Mermaid syntax expansion', () => {
  it('renders compound Mermaid graphs with no-space edge labels', () => {
    const { container } = render(
      <MermaidBlock
        source={[
          'flowchart LR',
          '  subgraph 核心管线',
          '    A[解析 (UTF-8)] <--> B[缓存]',
          '  end',
          '  B -.命中.-> C[响应]',
          '  C ==强依赖==> D[落盘]'
        ].join('\n')}
      />
    );
    expect(container.querySelector('svg')).not.toBeNull();
    expect(screen.queryByText('已回退源码视图')).toBeNull();
    expect(container.textContent).toContain('命中');
    expect(container.textContent).toContain('强依赖');
    expect(container.textContent).toContain('解析 (UTF-8)');
  });

  it('renders subgraphs, bidirectional, unlabeled and labeled edges without fallback', () => {
    const { container } = render(
      <MermaidBlock
        source={[
          'flowchart TD',
          'subgraph one [Group]',
          'direction LR',
          'A[Read (UTF-8)] --> B',
          'end',
          'B <--> C',
          'C --- D',
          'D -. 文字 .-> E',
          'E == 粗线 ==> F',
          'F --> G --> H'
        ].join('\n')}
      />
    );
    expect(screen.queryByText('已回退源码视图')).toBeNull();
    const edges = container.querySelectorAll('.mermaid-svg__edge');
    expect(edges.length).toBeGreaterThanOrEqual(7);
    expect(container.querySelector('.mermaid-svg__edge[marker-start]')).not.toBeNull();
    expect(
      container.querySelector('marker[orient="auto-start-reverse"]')
    ).not.toBeNull();
    expect(screen.getByText('文字')).toBeVisible();
    expect(screen.getByText('粗线')).toBeVisible();
  });
});

describe('UX-HANDY-3 CodeMode execute summaries', () => {
  it('extracts static MCP, skill and tool-search calls from execute scripts', () => {
    expect(
      extractCodeModeSummary(
        'const r = await tools["qa-echo-mcp"].echo_note({ note: "hi" });'
      )
    ).toMatchObject({
      category: 'mcp',
      headline: '调用 MCP qa-echo-mcp/echo_note',
      detailTarget: 'qa-echo-mcp/echo_note'
    });
    expect(
      extractCodeModeSummary(
        "await tools['sidera-skills']['read_role_skill']({ name: 'review-skill' });"
      )
    ).toMatchObject({
      category: 'skill',
      headline: '调用技能 review-skill',
      detailTarget: 'review-skill'
    });
    expect(
      extractCodeModeSummary(
        'await tools.devnote_mcp.list_devnotes({}); await tools.devnote_mcp.get_devnote({});'
      )
    ).toMatchObject({
      category: 'mcp',
      headline: '调用 MCP devnote_mcp/list_devnotes 等 2 项',
      detailTarget: 'devnote_mcp/list_devnotes, devnote_mcp/get_devnote'
    });
    expect(extractCodeModeSummary('const x = search("qa-echo-mcp");')).toMatchObject({
      category: 'search',
      headline: '检索工具 qa-echo-mcp',
      detailTarget: 'qa-echo-mcp'
    });
    expect(extractCodeModeSummary('const x = search();')).toMatchObject({
      category: 'search',
      headline: '检索可用工具',
      detailTarget: null
    });
  });

  it('parses truncated execute JSON and uses the code summary in the activity row', () => {
    const tool: TraceTool = {
      key: 'tool-code',
      executionId: 'exec-1',
      toolCallId: 'call-code',
      assistantMessageId: null,
      identity: 'exact',
      name: 'execute',
      status: 'completed',
      ok: true,
      input: {
        format: 'json',
        text: '{"code":"await tools[\\"qa-echo-mcp\\"].echo_note({ note: \\"hi\\" });',
        reason: null
      },
      output: { format: 'text', text: null, reason: null },
      error: { format: 'text', text: null, reason: null },
      fragments: [],
      firstSequence: 1,
      lastSequence: 2,
      startMissing: false,
      resultMissing: false
    };
    const step = classifySingleTool(tool);
    expect(step.category).toBe('mcp');
    expect(step.headline).toBe('调用 MCP qa-echo-mcp/echo_note');
    expect(step.detailTarget).toBe('qa-echo-mcp/echo_note');
  });
});

describe('UX-HANDY-3 tool activity names', () => {
  function tool(overrides: Partial<TraceTool>): TraceTool {
    return {
      key: 'tool-1',
      executionId: 'exec-1',
      toolCallId: 'call-1',
      assistantMessageId: null,
      identity: 'exact',
      name: 'execute',
      status: 'completed',
      ok: true,
      input: { format: 'json', text: '{}', reason: null },
      output: { format: 'text', text: null, reason: null },
      error: { format: 'text', text: null, reason: null },
      fragments: [],
      firstSequence: 1,
      lastSequence: 2,
      startMissing: false,
      resultMissing: false,
      ...overrides
    };
  }

  it('uses a concrete server/tool and OpenCode underscore names', () => {
    expect(
      classifySingleTool(
        tool({ name: 'execute', server: 'devnote-mcp', input: { format: 'json', text: '{"toolName":"list_devnotes"}', reason: null } })
      ).headline
    ).toBe('调用 MCP devnote-mcp/list_devnotes');
    expect(
      classifySingleTool(tool({ name: 'devnote-mcp_list_devnotes' })).headline
    ).toBe('调用 MCP devnote-mcp/list_devnotes');
    expect(
      classifySingleTool(
        tool({ name: 'execute', input: { format: 'json', text: '{"command":"npm test"}', reason: null } })
      ).headline
    ).toBe('运行 npm test');
    expect(
      classifySingleTool(tool({ name: 'read_role_skill', server: 'sidera-skills' })).category
    ).toBe('skill');
  });
});

describe('UX-HANDY-3 command palette', () => {
  it('merges debounced message-body hits and navigates to top-level pages', async () => {
    const user = userEvent.setup();
    api.searchChats.mockResolvedValue([
      { chatId: baseChat.chatId, snippet: '历史对话里的独特正文' }
    ]);
    const onNavigate = vi.fn();
    render(
      <CommandPalette
        open
        chats={[baseChat]}
        roles={[role]}
        theme="light"
        onClose={vi.fn()}
        onSelectChat={vi.fn()}
        onNewChatWithRole={vi.fn()}
        onNewChat={vi.fn()}
        onNewChatInDirectory={vi.fn()}
        onOpenArchived={vi.fn()}
        onToggleSidebar={vi.fn()}
        onToggleTheme={vi.fn()}
        onNavigate={onNavigate}
      />
    );
    await user.type(screen.getByRole('textbox', { name: '搜索会话、智能体或动作' }), '独特正文');
    expect(
      await screen.findByRole('option', { name: /匹配内容：历史对话里的独特正文/ })
    ).toBeVisible();
    await user.clear(screen.getByRole('textbox', { name: '搜索会话、智能体或动作' }));
    await user.click(screen.getByRole('option', { name: /前往：运行时/ }));
    expect(onNavigate).toHaveBeenCalledWith('runtimes');
  });

  it('keeps the visual group order and Enter target identical for mixed results', async () => {
    const user = userEvent.setup();
    const chatB: ChatSummary = {
      ...baseChat,
      chatId: 'chat-beta',
      title: 'Beta'
    };
    api.searchChats.mockResolvedValue([
      { chatId: chatB.chatId, snippet: '运行时正文' }
    ]);
    const onSelectChat = vi.fn();
    render(
      <CommandPalette
        open
        chats={[baseChat, chatB]}
        roles={[{ ...role, name: '会话助手' }]}
        theme="light"
        onClose={vi.fn()}
        onSelectChat={onSelectChat}
        onNewChatWithRole={vi.fn()}
        onNewChat={vi.fn()}
        onNewChatInDirectory={vi.fn()}
        onOpenArchived={vi.fn()}
        onToggleSidebar={vi.fn()}
        onToggleTheme={vi.fn()}
        onNavigate={vi.fn()}
      />
    );
    const input = screen.getByRole('textbox', { name: '搜索会话、智能体或动作' });
    await user.type(input, '运行时');
    await waitFor(() =>
      expect(
        screen.getByRole('option', { name: /匹配内容：运行时正文/ })
      ).toBeVisible()
    );
    const options = screen.getAllByRole('option');
    expect(options[0]).toHaveTextContent('Beta');
    await user.keyboard('{Enter}');
    expect(onSelectChat).toHaveBeenCalledWith(chatB);
  });

  it('never flashes stale remote snippets while the next query is debouncing', async () => {
    const user = userEvent.setup();
    api.searchChats
      .mockResolvedValueOnce([{ chatId: baseChat.chatId, snippet: '旧命中' }])
      .mockResolvedValue([]);
    render(
      <CommandPalette
        open
        chats={[baseChat]}
        roles={[role]}
        theme="light"
        onClose={vi.fn()}
        onSelectChat={vi.fn()}
        onNewChatWithRole={vi.fn()}
        onNewChat={vi.fn()}
        onNewChatInDirectory={vi.fn()}
        onOpenArchived={vi.fn()}
        onToggleSidebar={vi.fn()}
        onToggleTheme={vi.fn()}
        onNavigate={vi.fn()}
      />
    );
    const input = screen.getByRole('textbox', { name: '搜索会话、智能体或动作' });
    await user.type(input, '旧词');
    expect(await screen.findByText('匹配内容：旧命中')).toBeVisible();
    await user.clear(input);
    await user.type(input, '新词');
    expect(screen.queryByText('匹配内容：旧命中')).toBeNull();
  });

  it('adds the server snippet when the chat matched only through a hidden first message', async () => {
    const user = userEvent.setup();
    api.searchChats.mockResolvedValue([
      { chatId: baseChat.chatId, snippet: '服务端摘要' }
    ]);
    render(
      <CommandPalette
        open
        chats={[baseChat]}
        roles={[role]}
        firstMessageByChatId={{ [baseChat.chatId]: 'ZEPHYR_DEEP 首条消息' }}
        theme="light"
        onClose={vi.fn()}
        onSelectChat={vi.fn()}
        onNewChatWithRole={vi.fn()}
        onNewChat={vi.fn()}
        onNewChatInDirectory={vi.fn()}
        onOpenArchived={vi.fn()}
        onToggleSidebar={vi.fn()}
        onToggleTheme={vi.fn()}
        onNavigate={vi.fn()}
      />
    );
    const input = screen.getByRole('textbox', { name: '搜索会话、智能体或动作' });
    await user.type(input, 'ZEPHYR_DEEP');
    expect(
      await screen.findByRole('option', { name: /匹配内容：服务端摘要/ })
    ).toBeVisible();
  });
});

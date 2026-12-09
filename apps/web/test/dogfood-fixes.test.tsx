// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ChatSummary,
  CredentialSummary,
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../src/features/chat/types.js';
import { NEW_CHAT_DRAFT_KEY } from '../src/features/chat/ChatDraftHero.js';
import { clearChatDraft, updateChatDraft } from '../src/features/chat/draft.js';
import { clearAllDrafts, writeDraft } from '../src/app/objectDrafts.js';
import { chatPageVisibleTabs, createCoalescedTask } from '../src/App.js';
import { POLL_INTERVAL_MS } from '../src/features/roles/AiBuilderAgentPane.js';
import { planApprovalActionLabel } from '../src/features/chat/PlanApprovalBanner.js';
import {
  reasonLabel,
  welcomeModelLabel
} from '../src/features/chat/ChatWorkspace.js';
import { wrapMermaidNodeLines } from '../src/features/chat/MermaidBlock.js';
import { deriveInitialTitle } from '../src/features/chat/ChatDraftHero.js';

const api = vi.hoisted(() => ({
  getDirectoryWorkspaceTree: vi.fn(),
  createChat: vi.fn()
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

const { ConnectionsPage } = await import('../src/features/connections/ConnectionsPage.js');
const { ChatDraftHero } = await import('../src/features/chat/ChatDraftHero.js');
const { McpServerDialog } = await import('../src/features/roles/McpServerDialog.js');
const { MermaidBlock } = await import('../src/features/chat/MermaidBlock.js');

const ROLE_ID = 'role-dogfood';
const CONFIG_ID = 'cfg-dogfood';
const RUNTIME_ID = 'rt-dogfood';

const ROLE: RoleSummary = {
  roleId: ROLE_ID,
  name: 'M4 助手',
  description: 'dogfood',
  instructions: '',
  revision: 1,
  createdAt: '2026-12-09T00:00:00.000Z',
  updatedAt: '2026-12-09T00:00:00.000Z',
  archived: false,
  runtimeConfigId: CONFIG_ID,
  resources: [],
  missing: [],
  runnable: true,
  model: { providerId: 'openai', modelId: 'gpt-5' },
  thinking: { variant: 'high' }
};

const CONFIG: RuntimeConfigSummary = {
  runtimeConfigId: CONFIG_ID,
  name: 'dogfood config',
  description: '',
  runtimeId: RUNTIME_ID,
  revision: 1,
  createdAt: '2026-12-09T00:00:00.000Z',
  updatedAt: '2026-12-09T00:00:00.000Z',
  archived: false,
  authSource: 'native_current',
  credentialIds: [],
  model: { providerId: 'openai', modelId: 'gpt-5' },
  thinking: { variant: 'high' },
  missing: [],
  runnable: true
};

const RUNTIME: RuntimeInstallation = {
  runtimeId: RUNTIME_ID,
  kind: 'opencode',
  executablePath: '/opt/opencode',
  version: '2.4.6',
  capabilities: {
    execution: { status: 'supported', reasonCode: 'ok', constraints: { images: true } },
    resources: { status: 'supported', reasonCode: 'ok', constraints: {} },
    permissionModes: {
      status: 'supported',
      reasonCode: 'ok',
      constraints: { supportedModes: ['full-access', 'plan'], defaultMode: 'full-access' }
    }
  },
  registeredAt: '2026-12-09T00:00:00.000Z'
};

const STATUS: RuntimeNativeStatus = {
  runtimeId: RUNTIME_ID,
  executablePath: '/opt/opencode',
  executableVersion: '2.4.6',
  checkedAt: '2026-12-09T00:00:00.000Z',
  models: [{ providerId: 'openai', modelId: 'gpt-5', input: ['text'] }]
};

const CHAT: ChatSummary = {
  chatId: '11111111-1111-4111-8111-111111111111',
  roleId: ROLE_ID,
  title: 'Dogfood',
  directory: '/repo/dogfood',
  status: 'active',
  queuePaused: false,
  settings: { model: { providerId: 'openai', modelId: 'gpt-5' }, thinking: { variant: 'high' } },
  revision: 1,
  nativeSessionRef: { runtimeId: RUNTIME_ID, sessionId: 'session-1' },
  createdAt: '2026-12-09T00:00:00.000Z',
  updatedAt: '2026-12-09T00:00:00.000Z'
};

function treeResult(relativePath: string, entries: readonly Record<string, unknown>[]) {
  return {
    relativePath,
    entries,
    totalEntries: entries.length,
    truncated: false
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  clearAllDrafts();
  clearChatDraft(NEW_CHAT_DRAFT_KEY);
  api.getDirectoryWorkspaceTree.mockImplementation(
    async (_directory: string, relativePath = '') => {
      if (relativePath === '') {
        return treeResult('', [
          {
            name: 'src',
            path: 'src',
            kind: 'directory',
            expandable: true,
            ignoredOrHeavy: false,
            referenceable: false
          },
          {
            name: 'README.md',
            path: 'README.md',
            kind: 'file',
            sizeBytes: 10,
            expandable: false,
            ignoredOrHeavy: false,
            referenceable: true
          }
        ]);
      }
      return treeResult(relativePath, [
        {
          name: 'billing.ts',
          path: 'src/billing.ts',
          kind: 'file',
          sizeBytes: 10,
          expandable: false,
          ignoredOrHeavy: false,
          referenceable: true
        }
      ]);
    }
  );
});

afterEach(() => {
  cleanup();
});

describe('DOGFOOD DF-02 draft-page workspace mentions', () => {
  it('loads authorized directory entries and shows @billing candidates', async () => {
    const user = userEvent.setup();
    render(
      <ChatDraftHero
        roles={[ROLE]}
        configs={[CONFIG]}
        runtimes={[RUNTIME]}
        runtimeStatuses={{ [RUNTIME_ID]: STATUS }}
        initialDirectory="/repo/dogfood"
        loading={false}
        error={null}
        onCreated={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    await waitFor(() => expect(api.getDirectoryWorkspaceTree).toHaveBeenCalled());
    const textarea = screen.getByRole('textbox', { name: /给 .* 发消息/ });
    await user.type(textarea, '@billing');
    const listbox = await screen.findByRole('listbox', { name: '工作区文件候选' });
    expect(listbox).toHaveTextContent('billing.ts');
  });
});

describe('DOGFOOD DF-03/04/05/06/07/10 helpers', () => {
  it('labels plan approval by the actual target mode', () => {
    expect(planApprovalActionLabel('auto')).toBe('批准方案并切回智能批准开始实现');
    expect(planApprovalActionLabel('accept-edits')).toContain('自动接受编辑');
    expect(planApprovalActionLabel('full-access')).toContain('全自动');
  });

  it('wraps Mermaid labels without leaking br tags and clamps to four lines', () => {
    const lines = wrapMermaidNodeLines(
      '最小修复<br/>退款边界校验；BigInt 整数计税；输入安全整数断言；以及更多需要折行的超长中文说明文字，继续追加更多内容以超过四行并触发省略号显示。'
    );
    expect(lines.length).toBeLessThanOrEqual(4);
    expect(lines.join('')).not.toMatch(/<br/i);
    expect(lines.at(-1)).toContain('…');
    for (const line of lines) {
      const units = Array.from(line).reduce(
        (total, char) => total + (/[\u2e80-\u9fff]/u.test(char) ? 2 : 1),
        0
      );
      expect(units).toBeLessThanOrEqual(32);
    }
  });

  it('renders a long Mermaid node with wrapped tspans and without literal br tags', () => {
    const rendered = render(
      <MermaidBlock
        source={'flowchart TD\nA[最小修复<br/>退款边界校验；BigInt 整数计税；输入安全整数断言] --> B[完成]'}
      />
    );
    const svg = rendered.container.querySelector('.mermaid-svg') as SVGElement;
    expect(svg.textContent).not.toMatch(/<br/i);
    expect(svg.querySelectorAll('tspan').length).toBeGreaterThan(1);
    const rect = svg.querySelector('rect') as SVGRectElement;
    expect(Number(rect.getAttribute('width'))).toBeGreaterThan(132);
  });

  it('keeps four-line nodes and diamond labels inside the viewBox', () => {
    const fourLine = render(
      <MermaidBlock
        source={
          'flowchart TD\nA[第一行<br/>第二行<br/>第三行<br/>第四行] --> B[完成]'
        }
      />
    );
    const rect = fourLine.container.querySelector(
      '.mermaid-svg rect'
    ) as SVGRectElement;
    expect(Number(rect.getAttribute('y'))).toBeGreaterThanOrEqual(20);
    fourLine.unmount();

    const diamond = render(
      <MermaidBlock
        source={
          'flowchart TD\nA{是否超过可退金额<br/>或非安全整数边界} --> B[完成]'
        }
      />
    );
    const polygon = diamond.container.querySelector(
      '.mermaid-svg polygon'
    ) as SVGPolygonElement;
    const xs = (polygon.getAttribute('points') ?? '')
      .split(' ')
      .map((point) => Number(point.split(',')[0]));
    expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(180);
  });

  it('maps directory/interrupt reason codes to readable Chinese', () => {
    expect(reasonLabel('oar_resume_cwd_unsupported')).toContain('当前运行时不支持');
    expect(reasonLabel('oar_session_open_failed')).toContain('启动底层运行时会话失败');
    expect(reasonLabel('oar_session_prompt_failed')).toContain('提交失败');
    expect(reasonLabel('oar_runtime_failure')).toContain('执行失败');
    expect(reasonLabel('move_directory_unchanged')).toBe('目标目录与当前目录相同');
    expect(reasonLabel('session_move_unverified')).toContain('结果未确认');
    expect(reasonLabel('stopped')).toBe('已按你的操作中断当前轮');
    expect(reasonLabel('priority_interrupt')).toBe('已按你的操作中断当前轮');
  });

  it('filters clean configuration tabs out of the chat page while keeping dirty ones', () => {
    writeDraft('role:role-dirty:settings', { name: 'dirty' });
    const filtered = chatPageVisibleTabs({
      tabs: [
        { kind: 'chat', id: 'chat-1', title: 'Chat' },
        { kind: 'runtime', id: 'rt-1', title: 'OpenCode' },
        { kind: 'role', id: 'role-dirty', title: 'Dirty role' }
      ],
      activeKey: 'runtime:rt-1'
    });
    expect(filtered.tabs.map((tab) => `${tab.kind}:${tab.id}`)).toEqual([
      'chat:chat-1',
      'role:role-dirty'
    ]);
    expect(filtered.activeKey).toBeNull();
  });

  it('derives the first title from typed instructions, not pasted logs', () => {
    expect(
      deriveInitialTitle('> quote\n[Skill: tdd]\nError: refund amount must be\n', [], 'M4')
    ).toBe('Error: refund amount must be');
    expect(deriveInitialTitle('   ', [], 'M4')).toBe('M4');
  });

  it('coalesces concurrent chat refreshes and keeps AI-builder polling at 400ms', async () => {
    const resolvers: Array<() => void> = [];
    const task = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        })
    );
    const run = createCoalescedTask(task);
    const first = run();
    const second = run();
    expect(task).toHaveBeenCalledTimes(1);
    resolvers[0]!();
    await Promise.resolve();
    await Promise.resolve();
    expect(task).toHaveBeenCalledTimes(2);
    expect(resolvers).toHaveLength(2);
    resolvers[1]!();
    await Promise.all([first, second]);
    expect(task).toHaveBeenCalledTimes(2);
    expect(POLL_INTERVAL_MS).toBe(400);
  });

  it('uses a single thinking label in the welcome model summary', () => {
    expect(welcomeModelLabel(CHAT, ROLE, [CONFIG])).toBe('gpt-5');
  });

  it('blocks sending an image attachment when the native model reports text-only input', async () => {
    updateChatDraft(NEW_CHAT_DRAFT_KEY, '请看这张图', [], 0, [
      {
        clientUploadId: 'img-1',
        filename: 'shot.png',
        contentType: 'image/png',
        sizeBytes: 3,
        status: 'ready'
      }
    ]);
    render(
      <ChatDraftHero
        roles={[ROLE]}
        configs={[CONFIG]}
        runtimes={[RUNTIME]}
        runtimeStatuses={{ [RUNTIME_ID]: STATUS }}
        loading={false}
        error={null}
        onCreated={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    expect(
      await screen.findByText(/当前所选运行时或模型不支持图片输入/)
    ).toBeVisible();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
    expect(screen.getByRole('textbox', { name: /给 .* 发消息/ })).not.toBeDisabled();
    expect(api.createChat).not.toHaveBeenCalled();
  });

  it('blocks sending an image when runtime execution omits image support', async () => {
    const runtimeWithoutImages: RuntimeInstallation = {
      ...RUNTIME,
      capabilities: {
        ...RUNTIME.capabilities,
        execution: { status: 'supported', reasonCode: 'ok', constraints: {} }
      }
    };
    updateChatDraft(NEW_CHAT_DRAFT_KEY, '请看这张图', [], 0, [
      {
        clientUploadId: 'img-2',
        filename: 'shot.png',
        contentType: 'image/png',
        sizeBytes: 3,
        status: 'ready'
      }
    ]);
    render(
      <ChatDraftHero
        roles={[ROLE]}
        configs={[CONFIG]}
        runtimes={[runtimeWithoutImages]}
        runtimeStatuses={{
          [RUNTIME_ID]: {
            ...STATUS,
            models: [{ providerId: 'openai', modelId: 'gpt-5' }]
          }
        }}
        loading={false}
        error={null}
        onCreated={vi.fn()}
        onCancel={vi.fn()}
      />
    );
    expect(
      await screen.findByText(/当前所选运行时或模型不支持图片输入/)
    ).toBeVisible();
    expect(screen.getByRole('button', { name: '发送消息' })).toBeDisabled();
    expect(screen.getByRole('textbox', { name: /给 .* 发消息/ })).not.toBeDisabled();
    expect(api.createChat).not.toHaveBeenCalled();
  });

  it('renders the credential version badge in the connections list', async () => {
    const user = userEvent.setup();
    const credential: CredentialSummary = {
      credentialId: 'cred-version-1',
      alias: 'demo-version',
      usage: 'mcp',
      source: 'managed',
      status: 'active',
      version: 2,
      createdAt: '2026-12-09T00:00:00.000Z',
      updatedAt: '2026-12-09T00:00:00.000Z'
    };
    render(
      <ConnectionsPage
        credentials={[credential]}
        configs={[CONFIG]}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        onChanged={vi.fn()}
      />
    );
    await user.click(screen.getByRole('tab', { name: 'API 密钥' }));
    expect(screen.getByText('demo-version')).toBeVisible();
    expect(screen.getByText('V2')).toBeVisible();
  });

  it('inserts a $secret credential reference into the JSON MCP editor', async () => {
    const user = userEvent.setup();
    const credential: CredentialSummary = {
      credentialId: 'cred-secret-1',
      alias: 'demo-secret',
      usage: 'mcp',
      source: 'managed',
      status: 'active',
      version: 2,
      createdAt: '2026-12-09T00:00:00.000Z',
      updatedAt: '2026-12-09T00:00:00.000Z'
    };
    render(
      <McpServerDialog
        credentials={[credential]}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />
    );
    await user.click(screen.getByRole('tab', { name: 'JSON 配置' }));
    const secretButton = document.querySelector<HTMLButtonElement>(
      '.mcp-json-secret-row button'
    );
    expect(secretButton).not.toBeNull();
    await user.click(secretButton!);
    const jsonValue = (
      screen.getByRole('textbox', { name: 'MCP JSON 配置' }) as HTMLTextAreaElement
    ).value;
    expect(jsonValue).toContain('{"$secret": "cred-secret-1"}');
    expect(jsonValue).not.toContain('filesystem');
  });
});

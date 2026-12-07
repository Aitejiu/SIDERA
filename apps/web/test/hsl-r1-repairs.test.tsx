// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  DiscoveredHostSkill,
  ResourceSummary,
  RoleSummary,
  RuntimeInstallation,
  RuntimeNativeStatus,
  RuntimeUsageSummaryWithRoles
} from '../src/features/chat/types.js';
import { missingLabel } from '../src/features/config/format.js';
import { Dialog } from '../src/shared/ui/Dialog.js';

const api = vi.hoisted(() => ({
  archiveResource: vi.fn(),
  updateRole: vi.fn(),
  getRole: vi.fn(),
  getMcpDefinition: vi.fn(),
  formatMcpJson: vi.fn(),
  listHostDiscoveredSkills: vi.fn(),
  importHostSkills: vi.fn(),
  parseMcpJson: vi.fn(),
  runtimeKindUsage: vi.fn(),
  nativeStatus: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, ...api }
  };
});

const { SkillsPage } = await import('../src/features/skills/SkillsPage.js');
const { RuntimesPage } = await import('../src/features/runtimes/RuntimesPage.js');
const { QuickCreateAgentPane } = await import(
  '../src/features/roles/QuickCreateAgentPane.js'
);
const { HostSkillsImportDialog } = await import(
  '../src/features/roles/HostSkillsImportDialog.js'
);
const { McpServerDialog } = await import('../src/features/roles/McpServerDialog.js');
const { ConnectionsMcpPanel } = await import(
  '../src/features/connections/ConnectionsMcpPanel.js'
);
const { NewChat } = await import('../src/features/chat/NewChat.js');
const { WorkbenchSidebar } = await import('../src/app/WorkbenchSidebar.js');
const { EMPTY_AGENT_DRAFT } = await import('../src/features/roles/agentCreateTypes.js');

const now = '2026-12-07T00:00:00.000Z';
const roleId = '11111111-1111-4111-8111-111111111111';
const skillId = '22222222-2222-4222-8222-222222222222';
const mcpId = '77777777-7777-4777-8777-777777777777';

function role(overrides: Partial<RoleSummary> = {}): RoleSummary {
  return {
    roleId,
    name: 'Alpha',
    description: '',
    instructions: '',
    revision: 1,
    createdAt: now,
    updatedAt: now,
    archived: false,
    resources: [],
    missing: [],
    runnable: true,
    ...overrides
  };
}

function skill(
  overrides: Partial<ResourceSummary> & Pick<ResourceSummary, 'resourceId' | 'name'>
): ResourceSummary {
  return {
    kind: 'skill',
    description: '合成技能',
    revision: 1,
    createdAt: now,
    updatedAt: now,
    archived: false,
    configuration: {},
    missing: [],
    runnable: true,
    ...overrides
  };
}

function mcpResource(overrides: Partial<ResourceSummary> = {}): ResourceSummary {
  return {
    resourceId: mcpId,
    kind: 'mcp',
    name: 'demo',
    description: '合成 MCP',
    revision: 3,
    createdAt: now,
    updatedAt: now,
    archived: false,
    ownership: { kind: 'shared' },
    configuration: {},
    package: {
      format: 'workbench-mcp-v1',
      transport: 'stdio',
      enabled: true,
      digest: 'digest-3',
      credentialIds: []
    },
    missing: [],
    runnable: true,
    ...overrides
  };
}

const emptyUsage: RuntimeUsageSummaryWithRoles = {
  contractVersion: 'workbench.v1',
  runtimeId: '33333333-3333-4333-8333-333333333333',
  kind: 'opencode',
  days: 30,
  windowStart: '2026-11-01T00:00:00.000Z',
  windowEnd: '2026-12-01T00:00:00.000Z',
  activeExecutions: 0,
  totals: {
    executions: 0,
    succeeded: 0,
    failed: 0,
    interrupted: 0,
    running: 0,
    successRate: null,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    cacheHitRate: null
  },
  daily: [],
  byScope: [],
  byModel: [],
  linkedRoles: []
};

const nowRuntime = (id: string, kind: string, path: string, version: string): RuntimeInstallation => ({
  runtimeId: id,
  kind,
  executablePath: path,
  version,
  capabilities: {},
  registeredAt: now
});

const opencodeRuntime = nowRuntime(
  '33333333-3333-4333-8333-333333333333',
  'opencode',
  '/usr/local/bin/opencode',
  '2.2.7'
);
const claudeRuntime = nowRuntime(
  '44444444-4444-4444-8444-444444444444',
  'claude',
  '/usr/local/bin/claude',
  '1.0.0'
);

const opencodeStatus: RuntimeNativeStatus = {
  runtimeId: opencodeRuntime.runtimeId,
  executablePath: opencodeRuntime.executablePath,
  executableVersion: opencodeRuntime.version,
  checkedAt: now,
  auth: { providerId: 'opencode-go', status: 'present' },
  models: [
    {
      providerId: 'opencode-go',
      modelId: 'deepseek-v4.1-flash',
      displayName: 'DeepSeek V4.1 Flash'
    }
  ]
};

function NestedHarness() {
  const [outer, setOuter] = useState(true);
  const [inner, setInner] = useState(false);
  return outer ? (
    <Dialog
      title="外层表单"
      onClose={() => setOuter(false)}
      footer={<button type="button">外层保存</button>}
    >
      <input aria-label="智能体名称" defaultValue="Esc保留测试" />
      <button type="button" onClick={() => setInner(true)}>
        打开本机导入
      </button>
      {inner ? (
        <Dialog title="内层导入" onClose={() => setInner(false)} footer={null}>
          <p>内层技能列表</p>
          <button type="button">内层操作</button>
        </Dialog>
      ) : null}
    </Dialog>
  ) : null;
}

beforeEach(() => {
  api.archiveResource.mockReset();
  api.updateRole.mockReset();
  api.getRole.mockReset();
  api.getMcpDefinition.mockReset();
  api.formatMcpJson.mockReset();
  api.listHostDiscoveredSkills.mockReset();
  api.importHostSkills.mockReset();
  api.parseMcpJson.mockReset();
  api.runtimeKindUsage.mockReset();
  api.nativeStatus.mockReset();
  api.listHostDiscoveredSkills.mockResolvedValue([]);
  api.runtimeKindUsage.mockResolvedValue(emptyUsage);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('HSL-R1 shared dialog nesting', () => {
  it('closes only the top nested Dialog on one Escape and preserves the outer form', async () => {
    const user = userEvent.setup();
    render(<NestedHarness />);
    expect(screen.getByRole('dialog', { name: '外层表单' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '打开本机导入' }));
    expect(screen.getAllByRole('dialog')).toHaveLength(2);
    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '内层导入' })).not.toBeInTheDocument()
    );
    expect(screen.getByRole('dialog', { name: '外层表单' })).toBeVisible();
    expect(screen.getByLabelText('智能体名称')).toHaveValue('Esc保留测试');
  });

  it('keeps Tab focus inside the top nested Dialog', async () => {
    const user = userEvent.setup();
    render(<NestedHarness />);
    await user.click(screen.getByRole('button', { name: '打开本机导入' }));
    const inner = screen.getByRole('dialog', { name: '内层导入' });
    expect(within(inner).getByRole('button', { name: '内层操作' })).toHaveFocus();
    await user.tab();
    expect(inner).toContainElement(document.activeElement as HTMLElement);
    await user.tab({ shift: true });
    expect(inner).toContainElement(document.activeElement as HTMLElement);
    expect(screen.getByRole('button', { name: '外层保存' })).not.toHaveFocus();
  });
});

describe('HSL-R1 archive safety and readable missing labels', () => {
  it('archives a mounted skill then removes it from the agent with one update', async () => {
    const mountedSkill = skill({ resourceId: skillId, name: '归档技能' });
    const mountedRole = role({ resources: [{ resourceId: skillId, revision: 1 }] });
    api.archiveResource.mockResolvedValue({ ...mountedSkill, archived: true });
    api.updateRole.mockResolvedValue({ ...mountedRole, resources: [], revision: 2 });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const onChanged = vi.fn();
    const user = userEvent.setup();
    render(
      <SkillsPage
        resources={[mountedSkill]}
        roles={[mountedRole]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenSkill={() => undefined}
        onChanged={onChanged}
      />
    );
    await user.click(screen.getByRole('button', { name: '更多操作 归档技能' }));
    await user.click(screen.getByRole('menuitem', { name: '归档' }));
    await waitFor(() => expect(api.archiveResource).toHaveBeenCalledWith(skillId, 1));
    await waitFor(() =>
      expect(api.updateRole).toHaveBeenCalledWith(roleId, 1, { resources: [] })
    );
    expect(confirm.mock.calls[0]?.[0]).toContain('正被 1 个智能体');
    expect(confirm.mock.calls[0]?.[0]).toContain('Alpha');
    expect(onChanged).toHaveBeenCalled();
  });

  it('distinguishes batch archive failures from unmount-only failures', async () => {
    const first = skill({
      resourceId: '88888888-8888-4888-8888-888888888888',
      name: '批量技能 A'
    });
    const second = skill({
      resourceId: '99999999-9999-4999-8999-999999999999',
      name: '批量技能 B'
    });
    const mountedRole = role({
      resources: [
        { resourceId: first.resourceId, revision: 1 },
        { resourceId: second.resourceId, revision: 1 }
      ]
    });
    api.archiveResource
      .mockResolvedValueOnce({ ...first, archived: true, revision: 2 })
      .mockResolvedValueOnce({ ...second, archived: true, revision: 2 });
    api.updateRole.mockRejectedValue(new Error('role store down'));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const onChanged = vi.fn();
    const user = userEvent.setup();
    render(
      <SkillsPage
        resources={[first, second]}
        roles={[mountedRole]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenSkill={() => undefined}
        onChanged={onChanged}
      />
    );
    await user.click(screen.getByRole('checkbox', { name: '选择 批量技能 A' }));
    await user.click(screen.getByRole('checkbox', { name: '选择 批量技能 B' }));
    await user.click(screen.getByRole('button', { name: '批量归档' }));
    await waitFor(() =>
      expect(
        screen.getByText('技能已归档，但解除智能体挂载未完全成功：role store down')
      ).toBeVisible()
    );
    expect(screen.queryByText(/部分技能归档失败/)).not.toBeInTheDocument();
    expect(onChanged).toHaveBeenCalled();
  });

  it('refreshes roles and resources when one MCP unmount update fails', async () => {
    const alpha = role({
      roleId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      name: 'Alpha',
      resources: [{ resourceId: mcpId, revision: 3 }]
    });
    const beta = role({
      roleId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      name: 'Beta',
      resources: [{ resourceId: mcpId, revision: 3 }]
    });
    api.getMcpDefinition.mockResolvedValue({
      definition: {
        format: 'workbench-mcp-v1',
        transport: 'stdio',
        enabled: true,
        command: ['npx', 'demo']
      }
    });
    api.archiveResource.mockResolvedValue({ ...mcpResource(), archived: true, revision: 4 });
    api.updateRole
      .mockResolvedValueOnce({ ...alpha, resources: [], revision: 2 })
      .mockRejectedValueOnce(new Error('role store down'));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const onReloadResources = vi.fn();
    const onRolesChanged = vi.fn();
    const user = userEvent.setup();
    render(
      <ConnectionsMcpPanel
        resources={[mcpResource()]}
        credentials={[]}
        roles={[alpha, beta]}
        onReloadResources={onReloadResources}
        onRolesChanged={onRolesChanged}
      />
    );
    await waitFor(() => expect(api.getMcpDefinition).toHaveBeenCalled());
    await user.click(screen.getByRole('button', { name: '归档' }));
    await waitFor(() =>
      expect(
        screen.getByText(/MCP 服务已归档，但自动解除智能体挂载失败：role store down/)
      ).toBeVisible()
    );
    expect(onReloadResources).toHaveBeenCalled();
    expect(onRolesChanged).toHaveBeenCalled();
  });

  it('normalizes Array.map callback arguments in missingLabel', () => {
    expect(['resource:res-1:archived', 'runtime'].map(missingLabel)).toEqual([
      '已挂载资源已归档',
      '运行配置缺少 Runtime'
    ]);
  });

  it('resolves archived resource codes to readable names and dedupes them in NewChat', () => {
    expect(
      missingLabel(`resource:${skillId}:archived`, [{ resourceId: skillId, name: '归档技能' }])
    ).toBe('已挂载资源「归档技能」已归档');
    expect(missingLabel(`resource:${skillId}:archived`)).toBe('已挂载资源已归档');

    const blocked = role({
      runnable: false,
      missing: [`resource:${skillId}:archived`, `resource:${skillId}:archived`]
    });
    render(
      <NewChat
        roles={[blocked]}
        resources={[skill({ resourceId: skillId, name: '归档技能', archived: true })]}
        initialRoleId={roleId}
        loading={false}
        error={null}
        busy={false}
        submitError={null}
        onCreate={async () => undefined}
        onCancel={() => undefined}
      />
    );
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('已挂载资源「归档技能」已归档');
    expect(
      (status.textContent ?? '').split('已挂载资源「归档技能」已归档').length - 1
    ).toBe(1);
    expect(status).not.toHaveTextContent('资源不可用、资源不可用');
  });
});

describe('HSL-R1 runtime status cache', () => {
  it('restores the cached model catalog when switching brands and back without re-probing', async () => {
    const user = userEvent.setup();
    render(
      <RuntimesPage
        runtimes={[opencodeRuntime, claudeRuntime]}
        configs={[]}
        runtimeStatuses={{ [opencodeRuntime.runtimeId]: opencodeStatus }}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenRuntime={() => undefined}
        onChanged={() => undefined}
      />
    );
    expect(screen.getByRole('heading', { name: '本机模型目录' })).toBeVisible();
    const rail = screen.getByRole('list', { name: '已安装运行时品牌' });
    await user.click(within(rail).getByRole('button', { name: /Claude Code/ }));
    await waitFor(() =>
      expect(screen.queryByRole('heading', { name: '本机模型目录' })).not.toBeInTheDocument()
    );
    await user.click(within(rail).getByRole('button', { name: /OpenCode/ }));
    expect(await screen.findByRole('heading', { name: '本机模型目录' })).toBeVisible();
    expect(screen.getByText('1 个模型')).toBeVisible();
    expect(api.nativeStatus).not.toHaveBeenCalled();
  });
});

describe('HSL-R1 skill selection and host import', () => {
  const skills = Array.from({ length: 30 }, (_, index) => {
    const number = String(index + 1).padStart(2, '0');
    return skill({
      resourceId: `55555555-5555-4555-8555-5555555555${number}`,
      name: `技能 ${number}`
    });
  });

  it('lists more than 24 skills, searches the 30th, and toggles it', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <QuickCreateAgentPane
        draft={EMPTY_AGENT_DRAFT}
        onChange={onChange}
        runtimes={[]}
        runtimePreferences={{}}
        runtimeStatuses={{}}
        resources={skills}
        discovery={null}
        registeringRuntimeKey={null}
        onSelectRuntime={() => undefined}
        onRefreshStatus={() => undefined}
      />
    );
    expect(screen.getByRole('button', { name: '技能 24' })).toBeVisible();
    expect(screen.getByRole('button', { name: '技能 30' })).toBeVisible();
    await user.type(screen.getByRole('searchbox', { name: '搜索技能' }), '技能 30');
    await user.click(screen.getByRole('button', { name: '技能 30' }));
    expect(onChange).toHaveBeenCalledWith({ skillIds: [skills[29]!.resourceId] });
  });

  it('disables select-all while everything is already imported, then allows an explicit re-import filter', async () => {
    const discovered: DiscoveredHostSkill[] = Array.from({ length: 3 }, (_, index) => ({
      key: `key-${index}`,
      name: `已存在技能 ${index}`,
      skillSlug: `existing-${index}`,
      description: '',
      sources: ['/tmp/skills'],
      fileCount: 1,
      totalBytes: 10,
      importable: true,
      status: 'already_up_to_date',
      existingResourceId: `66666666-6666-4666-8666-66666666666${index}`
    }));
    api.listHostDiscoveredSkills.mockResolvedValue(discovered);
    const user = userEvent.setup();
    render(<HostSkillsImportDialog onClose={() => undefined} onImported={() => undefined} />);
    const defaultSelectAll = await screen.findByRole('checkbox', { name: '全选待导入' });
    expect(defaultSelectAll).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '已导入' }));
    const reimportSelectAll = screen.getByRole('checkbox', { name: '全选已导入' });
    expect(reimportSelectAll).toBeEnabled();
    await user.click(reimportSelectAll);
    expect(screen.getByText('已选 3 个')).toBeVisible();
    expect(screen.getByRole('button', { name: '导入所选技能' })).toBeEnabled();
  });
});

describe('HSL-R1 MCP JSON validation and terminal navigation', () => {
  it('shows a Chinese syntax warning and disables probe/save until the JSON is valid', async () => {
    api.parseMcpJson.mockRejectedValue(new Error('MCP JSON is not valid JSON'));
    const user = userEvent.setup();
    render(
      <McpServerDialog
        credentials={[]}
        onClose={() => undefined}
        onSaved={() => undefined}
      />
    );
    await user.click(screen.getByRole('tab', { name: 'JSON 配置' }));
    const editor = screen.getByRole('textbox', { name: 'MCP JSON 配置' });
    await user.clear(editor);
    expect(screen.getByRole('button', { name: '测试连接' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
    fireEvent.change(editor, { target: { value: '{"mcpServers":' } });
    await waitFor(() =>
      expect(screen.getByText('JSON 语法不正确，请检查括号、引号或末尾逗号。')).toBeVisible()
    );
    expect(screen.getByRole('button', { name: '测试连接' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
  });

  it('maps real empty-container and nested server errors without misreporting the top level', async () => {
    api.parseMcpJson.mockImplementation(async ({ json }: { readonly json: string }) => {
      if (json.includes('"mcpServers": {}')) {
        throw new Error('mcpServers must contain at least one MCP server');
      }
      if (json.includes('"env":"bad"')) {
        throw new Error('environment must be an object');
      }
      if (json.includes('"demo":"bad"')) {
        throw new Error("MCP server 'demo' must be an object");
      }
      if (json.includes('"foo"')) {
        throw new Error("MCP server 'demo' is invalid");
      }
      throw new Error('MCP JSON is not valid JSON');
    });
    const user = userEvent.setup();
    render(
      <McpServerDialog credentials={[]} onClose={() => undefined} onSaved={() => undefined} />
    );
    await user.click(screen.getByRole('tab', { name: 'JSON 配置' }));
    const editor = screen.getByRole('textbox', { name: 'MCP JSON 配置' });
    await waitFor(() =>
      expect(screen.getByText('mcpServers 中至少需要包含一个服务配置。')).toBeVisible()
    );
    expect(screen.getByRole('button', { name: '测试连接' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();

    fireEvent.change(editor, { target: { value: '{"mcpServers":{"demo":"bad"}}' } });
    await waitFor(() =>
      expect(screen.getByText('MCP 服务「demo」的配置必须是对象。')).toBeVisible()
    );
    expect(
      screen.queryByText('JSON 顶层必须是对象，例如 {"mcpServers": {...}}。')
    ).not.toBeInTheDocument();

    fireEvent.change(editor, {
      target: { value: '{"mcpServers":{"demo":{"command":"node","env":"bad"}}}' }
    });
    await waitFor(() =>
      expect(screen.getByText('环境变量或请求头配置必须是键值对象。')).toBeVisible()
    );

    fireEvent.change(editor, { target: { value: '{"mcpServers":{"demo":{"foo":1}}}' } });
    await waitFor(() =>
      expect(
        screen.getByText('MCP 服务「demo」配置不完整，请提供有效的 command 或 http url。')
      ).toBeVisible()
    );
    expect(screen.getByRole('button', { name: '测试连接' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
  });

  it('validates broken and multi-server JSON in editing mode and disables save', async () => {
    const definition = {
      format: 'workbench-mcp-v1' as const,
      transport: 'stdio' as const,
      enabled: true,
      command: ['node', 'server.js']
    };
    api.getMcpDefinition.mockResolvedValue({ definition });
    api.formatMcpJson.mockResolvedValue({
      json: '{"mcpServers":{"demo":{"command":"node","args":["server.js"]}}}'
    });
    api.parseMcpJson.mockImplementation(async ({ json }: { readonly json: string }) => {
      if (json.includes('"second"')) {
        return {
          servers: [
            { name: 'demo', definition, formattedJson: json },
            { name: 'second', definition, formattedJson: json }
          ]
        };
      }
      if (json.includes('"demo"')) {
        return { servers: [{ name: 'demo', definition, formattedJson: json }] };
      }
      throw new Error('MCP JSON is not valid JSON');
    });
    const user = userEvent.setup();
    render(
      <McpServerDialog
        resource={mcpResource()}
        credentials={[]}
        onClose={() => undefined}
        onSaved={() => undefined}
      />
    );
    await waitFor(() => expect(api.getMcpDefinition).toHaveBeenCalled());
    await user.click(screen.getByRole('tab', { name: 'JSON 配置' }));
    const editor = screen.getByRole('textbox', { name: 'MCP JSON 配置' });
    await waitFor(() =>
      expect((editor as HTMLTextAreaElement).value).toContain('"demo"')
    );
    await waitFor(() =>
      expect(screen.queryByText('JSON 语法不正确，请检查括号、引号或末尾逗号。')).not.toBeInTheDocument()
    );

    fireEvent.change(editor, { target: { value: '{"mcpServers":' } });
    await waitFor(() =>
      expect(screen.getByText('JSON 语法不正确，请检查括号、引号或末尾逗号。')).toBeVisible()
    );
    expect(screen.getByRole('button', { name: '测试连接' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();

    fireEvent.change(editor, {
      target: {
        value: '{"mcpServers":{"demo":{"command":"node"},"second":{"command":"node"}}}'
      }
    });
    await waitFor(() =>
      expect(
        screen.getByText('编辑现有 MCP 服务时，JSON 中只能包含一个服务配置。')
      ).toBeVisible()
    );
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
  });

  it('adds a terminal entry and stops highlighting chats on /terminals', async () => {
    const onOpenTerminals = vi.fn();
    const user = userEvent.setup();
    const { rerender } = render(
      <WorkbenchSidebar
        active="chats"
        isDrawer
        showSessionTree={false}
        onOpenChats={() => undefined}
        onOpenRoles={() => undefined}
        onOpenSkills={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenTerminals={onOpenTerminals}
        onOpenConnections={() => undefined}
      />
    );
    const terminal = screen.getByRole('button', { name: '交互终端' });
    await user.click(terminal);
    expect(onOpenTerminals).toHaveBeenCalled();
    rerender(
      <WorkbenchSidebar
        active="terminals"
        isDrawer
        showSessionTree={false}
        onOpenChats={() => undefined}
        onOpenRoles={() => undefined}
        onOpenSkills={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenTerminals={onOpenTerminals}
        onOpenConnections={() => undefined}
      />
    );
    expect(screen.getByRole('button', { name: '交互终端' })).toHaveAttribute(
      'aria-current',
      'page'
    );
    expect(screen.getByRole('button', { name: '对话' })).not.toHaveAttribute('aria-current');
  });
});

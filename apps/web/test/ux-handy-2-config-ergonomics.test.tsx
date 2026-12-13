// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  MemoryConnectionSummary,
  MemoryItemsResult,
  ResourceSummary,
  RoleSummary
} from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  createResource: vi.fn(),
  saveSkillPackage: vi.fn(),
  updateRole: vi.fn(),
  getRole: vi.fn(),
  listHostDiscoveredSkills: vi.fn(),
  pickSystemPath: vi.fn(),
  importSkillDirectory: vi.fn(),
  getMemoryItems: vi.fn(),
  addMemoryItem: vi.fn(),
  deleteMemoryItem: vi.fn(),
  listMemoryConnections: vi.fn(),
  createMemoryConnection: vi.fn(),
  getRuntimeAnalytics: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, ...api }
  };
});

const { SkillCreateDialog } = await import('../src/features/skills/SkillCreateDialog.js');
const { HostSkillsImportDialog } = await import('../src/features/roles/HostSkillsImportDialog.js');
const { McpServerDialog } = await import('../src/features/roles/McpServerDialog.js');
const { MemoryItemsDialog } = await import('../src/features/connections/MemoryItemsDialog.js');
const { mountResourceToRoles } = await import('../src/features/roles/MountToAgentsPicker.js');
const { ApiError } = await import('../src/shared/api/client.js');
const { RuntimeUsageDashboard } = await import('../src/features/runtimes/RuntimeUsageDashboard.js');
const { MemoryConnectionsPanel } = await import('../src/features/connections/MemoryConnectionsPanel.js');
const { SkillsPage } = await import('../src/features/skills/SkillsPage.js');
const { RoleSkillsTab } = await import('../src/features/roles/RoleSkillsTab.js');
const { clearAllDrafts } = await import('../src/app/objectDrafts.js');

const ROLE_ID = '11111111-1111-4111-8111-111111111111';
const ROLE: RoleSummary = {
  roleId: ROLE_ID,
  name: '开发助手',
  description: '',
  instructions: '',
  revision: 3,
  createdAt: '2026-12-10T00:00:00.000Z',
  updatedAt: '2026-12-10T00:00:00.000Z',
  archived: false,
  resources: [],
  missing: [],
  runnable: true
};

const ROLE_B: RoleSummary = {
  ...ROLE,
  roleId: '44444444-4444-4444-8444-444444444444',
  name: '审查助手'
};

const SKILL: ResourceSummary = {
  resourceId: '22222222-2222-4222-8222-222222222222',
  kind: 'skill',
  name: '新建技能',
  description: '',
  revision: 1,
  createdAt: '2026-12-10T00:00:00.000Z',
  updatedAt: '2026-12-10T00:00:00.000Z',
  archived: false,
  ownership: { kind: 'shared' },
  configuration: {},
  missing: [],
  runnable: false
};

const SAVED_SKILL: ResourceSummary = {
  ...SKILL,
  revision: 2,
  missing: [],
  runnable: true
};

const CONNECTION: MemoryConnectionSummary = {
  connectionId: '33333333-3333-4333-8333-333333333333',
  resourceRef: {
    resourceId: '33333333-3333-4333-8333-333333333333',
    revision: 1
  },
  name: '项目记忆',
  description: '',
  ownership: { kind: 'shared' },
  archived: false,
  engine: { name: 'server-memory', version: '2.1.1', transport: 'stdio' },
  location: {
    scope: 'product-data',
    relativeDirectory: 'memory-connections/33333333-3333-4333-8333-333333333333',
    fileName: 'memory.jsonl'
  },
  status: 'ready',
  missing: []
};

const EMPTY_ITEMS: MemoryItemsResult = {
  connectionId: CONNECTION.connectionId,
  archived: false,
  entities: [],
  relations: []
};

beforeEach(() => {
  for (const mock of Object.values(api)) mock.mockReset();
  api.createResource.mockResolvedValue(SKILL);
  api.saveSkillPackage.mockResolvedValue(SAVED_SKILL);
  api.updateRole.mockResolvedValue({ ...ROLE, resources: [{ resourceId: SKILL.resourceId, revision: 2 }] });
  api.getRole.mockResolvedValue({ ...ROLE, resources: [{ resourceId: SKILL.resourceId, revision: 2 }] });
  api.listHostDiscoveredSkills.mockResolvedValue([]);
  api.pickSystemPath.mockResolvedValue({ cancelled: true, path: null, authorized: false });
  api.importSkillDirectory.mockResolvedValue({
    imported: [SAVED_SKILL],
    counts: { created: 1, updated: 0, upToDate: 0 }
  });
  api.getMemoryItems.mockResolvedValue(EMPTY_ITEMS);
  api.addMemoryItem.mockResolvedValue(EMPTY_ITEMS);
  api.deleteMemoryItem.mockResolvedValue(EMPTY_ITEMS);
  api.listMemoryConnections.mockResolvedValue([]);
  api.createMemoryConnection.mockResolvedValue({ ...CONNECTION, status: 'incomplete' });
  api.getRuntimeAnalytics.mockResolvedValue({
    kind: 'opencode',
    days: 30,
    scope: 'all',
    providerFilter: null,
    windowStart: '2026-11-10',
    windowEnd: '2026-12-10',
    computedAt: '2026-12-10T00:00:00.000Z',
    stale: false,
    refreshing: false,
    availableProviders: [],
    scopeTotals: {
      all: { sessions: 0, requests: 0, totalTokens: 0, costUsd: 0 },
      sidera: { sessions: 0, requests: 0, totalTokens: 0, costUsd: 0 },
      local: { sessions: 0, requests: 0, totalTokens: 0, costUsd: 0 }
    },
    totals: {
      sessions: 0,
      requests: 0,
      succeeded: 0,
      failed: 0,
      running: 0,
      inputTokens: 0,
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      cacheHitRate: null,
      costUsd: 0,
      baseCostUsd: 0,
      cacheSavingsUsd: 0,
      pricedRequests: 0,
      unpricedRequests: 0
    },
    series: [],
    byModel: [],
    byProvider: [],
    byRuntimeKind: [],
    byRole: []
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  clearAllDrafts();
});

describe('UX-HANDY-2 skill creation and mount', () => {
  it('builds SKILL.md from clean fields and mounts the created revision to selected roles', async () => {
    const user = userEvent.setup();
    const onCreated = vi.fn();
    const onRolesChanged = vi.fn();
    render(
      <SkillCreateDialog
        roles={[ROLE]}
        defaultMountRoleIds={[ROLE_ID]}
        onRolesChanged={onRolesChanged}
        onClose={vi.fn()}
        onCreated={onCreated}
      />
    );
    await user.type(screen.getByRole('textbox', { name: 'Skill 显示名称' }), '新建技能');
    expect(screen.getByRole('textbox', { name: '技能调用标识' })).toHaveValue('custom-skill');
    await user.type(
      screen.getByRole('textbox', { name: '技能指令正文' }),
      '始终使用中文回复。'
    );
    await user.click(screen.getByRole('button', { name: '创建技能' }));
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(1));
    expect(api.saveSkillPackage.mock.calls[0]?.[2]).toMatchObject({
      package: {
        format: 'sidera-skill-v1',
        files: [
          {
            path: 'SKILL.md',
            encoding: 'utf8',
            content: expect.stringContaining('name: custom-skill')
          }
        ]
      }
    });
    expect(api.saveSkillPackage.mock.calls[0]?.[2].package.files[0].content).toContain(
      '始终使用中文回复。'
    );
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(1));
    expect(api.updateRole).toHaveBeenCalledWith(ROLE_ID, ROLE.revision, {
      resources: [{ resourceId: SKILL.resourceId, revision: 2 }]
    });
    expect(onRolesChanged).toHaveBeenCalled();
    expect(onCreated).toHaveBeenCalledWith(SAVED_SKILL, null);
  });
});

describe('UX-HANDY-2 skill source synchronization', () => {
  it('backfills display name and description from a selected local SKILL.md', async () => {
    const user = userEvent.setup();
    render(
      <SkillCreateDialog roles={[ROLE]} onClose={vi.fn()} onCreated={vi.fn()} />
    );
    await user.click(screen.getByRole('button', { name: '本地目录' }));
    const file = new File(
      ['---\nname: local-skill\ndescription: "来自本地目录"\n---\n\n# 本地技能\n'],
      'SKILL.md',
      { type: 'text/markdown' }
    );
    Object.defineProperty(file, 'webkitRelativePath', {
      value: 'local-skill/SKILL.md'
    });
    fireEvent.change(screen.getByLabelText('选择 Skill 目录'), {
      target: { files: [file] }
    });
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Skill 显示名称' })).toHaveValue(
        'local-skill'
      )
    );
    expect(screen.getByRole('textbox', { name: '技能说明' })).toHaveValue(
      '来自本地目录'
    );
    expect(screen.getByRole('textbox', { name: '技能调用标识' })).toHaveValue(
      'local-skill'
    );
  });

  it('keeps pasted source body when editing the display name', async () => {
    const user = userEvent.setup();
    render(
      <SkillCreateDialog roles={[ROLE]} onClose={vi.fn()} onCreated={vi.fn()} />
    );
    await user.click(
      screen.getByRole('button', { name: '查看 / 编辑完整 SKILL.md 源码' })
    );
    const source = screen.getByLabelText('SKILL.md 草稿');
    fireEvent.change(source, {
      target: {
        value:
          '---\nname: pasted-skill\ndescription: "粘贴说明"\n---\n\n# 保留正文\n\n不要覆盖我\n'
      }
    });
    const name = screen.getByRole('textbox', { name: 'Skill 显示名称' });
    await user.clear(name);
    await user.type(name, '改名后的技能');
    expect(screen.getByRole('textbox', { name: '技能调用标识' })).toHaveValue(
      'pasted-skill'
    );
    await user.click(screen.getByRole('button', { name: '创建技能' }));
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(1));
    const content = api.saveSkillPackage.mock.calls[0]?.[2].package.files[0].content as string;
    expect(content).toContain('不要覆盖我');
    expect(content).not.toContain('在这里写 Skill 指令。');
  });
});

describe('UX-HANDY-2 skill mount warning banner', () => {
  it('shows a page-level warning when a selected role mount fails', async () => {
    const user = userEvent.setup();
    api.updateRole.mockRejectedValue(new Error('role update failed'));
    render(
      <SkillsPage
        resources={[]}
        roles={[ROLE]}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        onOpenSkill={vi.fn()}
        onChanged={vi.fn()}
      />
    );
    await user.click(screen.getByRole('button', { name: '新建技能' }));
    await user.type(screen.getByRole('textbox', { name: 'Skill 显示名称' }), '挂载失败技能');
    await user.click(screen.getByRole('button', { name: /开发助手/ }));
    await user.click(screen.getByRole('button', { name: '创建技能' }));
    expect(
      await screen.findByRole('alert')
    ).toHaveTextContent('资源已创建，但部分智能体未能挂载');
  });
});

describe('UX-HANDY-2 role skill in-place creation', () => {
  it('returns to the switch list without opening a second SKILL.md preview', async () => {
    const user = userEvent.setup();
    render(
      <RoleSkillsTab
        role={ROLE}
        roles={[ROLE]}
        resources={[]}
        resourcesError={null}
        onRoleChanged={vi.fn()}
        onRolesChanged={vi.fn()}
        setResourceEnabled={vi.fn()}
      />
    );
    await user.click(screen.getByRole('button', { name: '新建技能' }));
    await user.type(
      screen.getByRole('textbox', { name: 'Skill 显示名称' }),
      '无预览技能'
    );
    await user.click(screen.getByRole('button', { name: '创建技能' }));
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '无预览技能' })).toBeNull()
    );
  });
});

describe('UX-HANDY-2 role-owned local directory import', () => {
  it('does not remount hidden default roles when the server mounted the selected role', async () => {
    const user = userEvent.setup();
    const onCreated = vi.fn();
    const onRolesChanged = vi.fn();
    api.pickSystemPath.mockResolvedValue({
      cancelled: false,
      path: '/Users/me/role-skill',
      authorized: false
    });
    api.importSkillDirectory.mockResolvedValue({
      imported: [SAVED_SKILL],
      counts: { created: 1, updated: 0, upToDate: 0 }
    });
    render(
      <SkillCreateDialog
        roles={[ROLE, ROLE_B]}
        defaultMountRoleIds={[ROLE.roleId]}
        onRolesChanged={onRolesChanged}
        onClose={vi.fn()}
        onCreated={onCreated}
      />
    );
    await user.click(screen.getByRole('combobox', { name: '技能适用范围' }));
    await user.click(await screen.findByRole('option', { name: /审查助手/ }));
    await user.click(screen.getByRole('button', { name: '本地目录' }));
    await user.click(screen.getByRole('button', { name: '打开访达选择技能目录…' }));
    await waitFor(() => expect(api.importSkillDirectory).toHaveBeenCalledTimes(1));
    expect(api.importSkillDirectory).toHaveBeenCalledWith({
      directory: '/Users/me/role-skill',
      roleId: ROLE_B.roleId
    });
    expect(api.updateRole).not.toHaveBeenCalled();
    expect(onRolesChanged).toHaveBeenCalled();
    expect(onCreated).toHaveBeenCalledWith(SAVED_SKILL, null);
  });
});

describe('UX-HANDY-2 host skill import defaults and local directory', () => {
  it('starts at zero selected and imports a picked local directory', async () => {
    const user = userEvent.setup();
    const onImported = vi.fn();
    api.pickSystemPath.mockResolvedValue({
      cancelled: false,
      path: '/Users/me/skills/local',
      authorized: false
    });
    render(
      <HostSkillsImportDialog roleId={ROLE_ID} onClose={vi.fn()} onImported={onImported} />
    );
    await waitFor(() => expect(api.listHostDiscoveredSkills).toHaveBeenCalled());
    expect(screen.getByText('已选 0 个')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '从本地文件夹导入…' }));
    await waitFor(() => expect(api.importSkillDirectory).toHaveBeenCalledTimes(1));
    expect(api.importSkillDirectory).toHaveBeenCalledWith({
      directory: '/Users/me/skills/local',
      roleId: ROLE_ID
    });
    expect(onImported).toHaveBeenCalledWith(
      expect.objectContaining({ counts: { created: 1, updated: 0, upToDate: 0 } })
    );
  });
});

describe('UX-HANDY-2 mount retry and partial failure', () => {
  it('retries once after a 409 with the latest role revision', async () => {
    const latest = { ...ROLE, revision: 4 };
    api.updateRole
      .mockRejectedValueOnce(new ApiError(409, 'revision_conflict', 'stale'))
      .mockResolvedValueOnce({ ...latest, resources: [{ resourceId: SKILL.resourceId, revision: 2 }] });
    api.getRole.mockResolvedValue(latest);
    const result = await mountResourceToRoles(
      { resourceId: SKILL.resourceId, revision: 2 },
      [ROLE_ID],
      [ROLE]
    );
    expect(result.mounted).toBe(1);
    expect(result.failures).toEqual([]);
    expect(api.getRole).toHaveBeenCalledWith(ROLE_ID);
    expect(api.updateRole).toHaveBeenLastCalledWith(ROLE_ID, 4, {
      resources: [{ resourceId: SKILL.resourceId, revision: 2 }]
    });
  });

  it('returns a partial failure summary without rolling back other mounts', async () => {
    const second = {
      ...ROLE,
      roleId: '55555555-5555-4555-8555-555555555555',
      name: '审查助手'
    };
    api.updateRole
      .mockResolvedValueOnce({ ...ROLE, resources: [{ resourceId: SKILL.resourceId, revision: 2 }] })
      .mockRejectedValueOnce(new ApiError(403, 'forbidden', 'no'));
    const result = await mountResourceToRoles(
      { resourceId: SKILL.resourceId, revision: 2 },
      [ROLE_ID, second.roleId],
      [ROLE, second]
    );
    expect(result.mounted).toBe(1);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.name).toBe('审查助手');
  });
});

describe('UX-HANDY-2 memory create mount gate', () => {
  it('shows the partial-mount warning in the panel after a ready receipt', async () => {
    const user = userEvent.setup();
    api.listMemoryConnections.mockResolvedValue([]);
    api.createMemoryConnection.mockResolvedValue(CONNECTION);
    api.updateRole.mockRejectedValue(new Error('role update failed'));
    render(
      <MemoryConnectionsPanel
        roles={[ROLE]}
        rolesLoading={false}
        rolesError={null}
        onChanged={vi.fn()}
      />
    );
    await user.click(await screen.findByRole('button', { name: '新建记忆连接' }));
    const dialog = await screen.findByRole('dialog', { name: '新建记忆连接' });
    await user.type(within(dialog).getByLabelText('名称'), '挂载失败记忆');
    await user.click(within(dialog).getByRole('button', { name: /开发助手/ }));
    await user.click(within(dialog).getByRole('button', { name: '创建连接' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      '资源已创建，但部分智能体未能挂载'
    );
  });

  it('does not mount roles when the 201 receipt is not ready', async () => {
    const user = userEvent.setup();
    api.listMemoryConnections.mockResolvedValue([]);
    api.createMemoryConnection.mockResolvedValue({
      ...CONNECTION,
      status: 'incomplete'
    });
    render(
      <MemoryConnectionsPanel
        roles={[ROLE]}
        rolesLoading={false}
        rolesError={null}
        onChanged={vi.fn()}
      />
    );
    await user.click(await screen.findByRole('button', { name: '新建记忆连接' }));
    const dialog = await screen.findByRole('dialog', { name: '新建记忆连接' });
    await user.type(within(dialog).getByLabelText('名称'), '未就绪记忆');
    await user.click(within(dialog).getByRole('button', { name: /开发助手/ }));
    await user.click(within(dialog).getByRole('button', { name: '创建连接' }));
    await waitFor(() => expect(api.createMemoryConnection).toHaveBeenCalledTimes(1));
    expect(api.updateRole).not.toHaveBeenCalled();
  });
});

describe('UX-HANDY-2 memory items dialog', () => {
  it('lists graph entities and adds a new observation', async () => {
    const user = userEvent.setup();
    const onChanged = vi.fn();
    api.getMemoryItems.mockResolvedValue({
      ...EMPTY_ITEMS,
      entities: [
        {
          name: '代码与工具偏好',
          entityType: '偏好与记忆',
          observations: ['始终使用中文回复']
        }
      ]
    });
    api.addMemoryItem.mockResolvedValue({
      ...EMPTY_ITEMS,
      entities: [
        {
          name: '代码与工具偏好',
          entityType: '偏好与记忆',
          observations: ['始终使用中文回复', '测试统一使用 vitest']
        }
      ]
    });
    render(
      <MemoryItemsDialog connection={CONNECTION} onClose={vi.fn()} onChanged={onChanged} />
    );
    expect(await screen.findByText('始终使用中文回复')).toBeVisible();
    const dialog = screen.getByRole('dialog', { name: /查看与管理记忆/ });
    await user.clear(within(dialog).getByRole('textbox', { name: '记忆内容' }));
    await user.type(
      within(dialog).getByRole('textbox', { name: '记忆内容' }),
      '测试统一使用 vitest'
    );
    await user.click(within(dialog).getByRole('button', { name: '添加记忆' }));
    await waitFor(() => expect(api.addMemoryItem).toHaveBeenCalledWith(CONNECTION.connectionId, {
      entityName: '代码与工具偏好',
      entityType: '偏好与记忆',
      observation: '测试统一使用 vitest'
    }));
    expect(await screen.findByText('测试统一使用 vitest')).toBeVisible();
    expect(onChanged).toHaveBeenCalled();
  });
});

describe('UX-HANDY-2 MCP templates and mount picker', () => {
  it('fills a one-click template without saving and shows mount targets', async () => {
    const user = userEvent.setup();
    render(
      <McpServerDialog
        credentials={[]}
        roles={[ROLE]}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />
    );
    await user.click(screen.getByRole('button', { name: '网页抓取 Fetch' }));
    expect(screen.getByPlaceholderText('npx -y @modelcontextprotocol/server-filesystem .')).toHaveValue(
      'uvx mcp-server-fetch'
    );
    expect(screen.getByRole('button', { name: /开发助手/ })).toBeVisible();
    expect(screen.queryByRole('button', { name: '创建技能' })).not.toBeInTheDocument();
  });
});


describe('UX-HANDY-2 runtime usage empty KPI', () => {
  it('keeps — / 未报告 on one line with the empty-value modifier', async () => {
    render(<RuntimeUsageDashboard kind="opencode" />);
    const value = await screen.findByText('— / 未报告');
    expect(value).toHaveClass('usage-kpi__value--empty');
  });
});

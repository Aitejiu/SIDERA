// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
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
  runtimeKindUsage: vi.fn()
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
const { RuntimeUsageDashboard } = await import('../src/features/runtimes/RuntimeUsageDashboard.js');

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
  api.runtimeKindUsage.mockResolvedValue({
    contractVersion: 'sidera.v1',
    runtimeId: '44444444-4444-4444-8444-444444444444',
    kind: 'opencode',
    days: 30,
    windowStart: '2026-11-10T00:00:00.000Z',
    windowEnd: '2026-12-10T00:00:00.000Z',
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
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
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
    expect(onCreated).toHaveBeenCalledWith(SAVED_SKILL);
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

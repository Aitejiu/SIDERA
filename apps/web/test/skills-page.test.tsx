// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ResourceSummary,
  RoleSummary,
  SkillPackageManifest
} from '../src/features/chat/types.js';
import { clearAllDrafts, draftKey, readDraft } from '../src/app/objectDrafts.js';
import type { SkillPackageDraft } from '../src/features/skills/packageFiles.js';
import { ApiError } from '../src/shared/api/client.js';

const api = vi.hoisted(() => ({
  createResource: vi.fn(),
  saveSkillPackage: vi.fn(),
  archiveResource: vi.fn(),
  updateRole: vi.fn(),
  listHostDiscoveredSkills: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, ...api }
  };
});

const { SkillsPage } = await import('../src/features/skills/SkillsPage.js');

const now = '2026-11-18T00:00:00.000Z';
const roleId = '11111111-1111-4111-8111-111111111111';
const sharedId = '22222222-2222-4222-8222-222222222222';
const roleSkillId = '33333333-3333-4333-8333-333333333333';
const archivedId = '44444444-4444-4444-8444-444444444444';

const role: RoleSummary = {
  roleId,
  name: '目录角色',
  description: '',
  instructions: '',
  revision: 1,
  createdAt: now,
  updatedAt: now,
  archived: false,
  resources: [],
  missing: [],
  runnable: true
};

const manifest: SkillPackageManifest = {
  format: 'workbench-skill-v1',
  root: 'SKILL.md',
  files: [
    { path: 'SKILL.md', encoding: 'utf8', mediaType: 'text/markdown', size: 12, sha256: 'sha256:one' }
  ],
  totalBytes: 12,
  packageHash: 'sha256:package'
};

function skill(overrides: Partial<ResourceSummary> & Pick<ResourceSummary, 'resourceId' | 'name'>): ResourceSummary {
  return {
    kind: 'skill',
    description: '合成 Skill',
    revision: 1,
    createdAt: now,
    updatedAt: now,
    archived: false,
    ownership: { kind: 'shared' },
    configuration: {},
    missing: [],
    runnable: true,
    ...overrides
  };
}

const shared = skill({
  resourceId: sharedId,
  name: '共享技能',
  revision: 3,
  package: manifest,
  configuration: { sources: ['agents'] }
});
const roleMissing = skill({
  resourceId: roleSkillId,
  name: '角色技能',
  ownership: { kind: 'role', roleId },
  missing: ['body'],
  runnable: false,
  configuration: { sources: ['claude'] }
});
const archived = skill({ resourceId: archivedId, name: '归档技能', archived: true, revision: 2 });
const mcp = skill({
  resourceId: '88888888-8888-4888-8888-888888888888',
  kind: 'mcp',
  name: 'MCP 定义',
  description: '不应出现在 Skills 目录'
});

function renderPage(overrides: Partial<Parameters<typeof SkillsPage>[0]> = {}) {
  const onOpenSkill = vi.fn();
  const onChanged = vi.fn();
  render(
    <SkillsPage
      resources={[shared, roleMissing, archived, mcp]}
      roles={[role]}
      loading={false}
      error={null}
      onRetry={() => undefined}
      onOpenSkill={onOpenSkill}
      onChanged={onChanged}
      {...overrides}
    />
  );
  return { onOpenSkill, onChanged };
}

beforeEach(() => {
  clearAllDrafts();
  api.createResource.mockReset();
  api.saveSkillPackage.mockReset();
  api.archiveResource.mockReset();
  api.updateRole.mockReset();
  api.listHostDiscoveredSkills.mockReset();
  api.listHostDiscoveredSkills.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  clearAllDrafts();
  vi.clearAllMocks();
});

describe('Skills directory', () => {
  it('lists only skill metadata with source, content and archive state', async () => {
    const user = userEvent.setup();
    const { onOpenSkill } = renderPage();
    expect(screen.queryByText('MCP 定义')).not.toBeInTheDocument();
    expect(screen.getByText('共享技能')).toBeVisible();
    expect(screen.getByText('角色技能')).toBeVisible();
    expect(screen.getByText('待补充内容')).toBeVisible();
    expect(screen.getByText('已归档')).toBeVisible();
    expect(screen.getByText('~/.agents')).toBeVisible();
    expect(screen.getByText('~/.claude')).toBeVisible();
    expect(screen.queryByText('缺包')).not.toBeInTheDocument();
    expect(screen.queryByText('共享库')).not.toBeInTheDocument();
    expect(screen.queryByText(/修订/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('listitem', { name: '打开 共享技能' }));
    expect(onOpenSkill).toHaveBeenCalledWith(sharedId);

    await user.type(screen.getByRole('searchbox', { name: '搜索技能' }), '不存在');
    expect(screen.getByText('没有匹配的技能')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '清除搜索' }));
    expect(screen.getByText('共享技能')).toBeVisible();
  });

  it('separates loading, failure and genuinely empty library states', async () => {
    const onRetry = vi.fn();
    const base = {
      resources: [],
      roles: [],
      onRetry,
      onOpenSkill: () => undefined,
      onChanged: () => undefined
    };
    const { rerender } = render(<SkillsPage {...base} loading error={null} />);
    expect(screen.getByText('正在读取技能目录…')).toBeVisible();
    rerender(<SkillsPage {...base} loading={false} error="目录服务不可用" />);
    expect(screen.getByText('目录服务不可用')).toBeVisible();
    expect(screen.getByRole('button', { name: '重试读取' })).toBeVisible();
    rerender(<SkillsPage {...base} loading={false} error={null} />);
    expect(screen.getByText('还没有技能')).toBeVisible();
    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: /已归档/ }));
    expect(screen.getByText('还没有已归档技能')).toBeVisible();
  });

  it('hides the batch bar when refreshed resources remove the selected skill', async () => {
    const user = userEvent.setup();
    const base = {
      roles: [role],
      loading: false,
      error: null,
      onRetry: () => undefined,
      onOpenSkill: () => undefined,
      onChanged: () => undefined
    };
    const { rerender } = render(
      <SkillsPage {...base} resources={[shared, roleMissing]} />
    );
    await user.click(screen.getByRole('checkbox', { name: '选择 共享技能' }));
    expect(screen.getByText('已选 1 项')).toBeVisible();
    rerender(<SkillsPage {...base} resources={[roleMissing]} />);
    expect(screen.queryByText('已选 1 项')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: '批量分配给智能体' })
    ).not.toBeInTheDocument();
  });

  it('shows mounted agents and saves assignments through the shared dialog', async () => {
    const user = userEvent.setup();
    const mountedRole: RoleSummary = {
      ...role,
      name: '挂载角色',
      resources: [{ resourceId: sharedId, revision: 3 }]
    };
    const freeRole: RoleSummary = {
      ...role,
      roleId: '99999999-9999-4999-8999-999999999999',
      name: '空闲角色'
    };
    api.updateRole.mockImplementation(
      async (roleId: string, _revision: number, draft: { resources?: unknown }) => ({
        ...(roleId === mountedRole.roleId ? mountedRole : freeRole),
        resources: draft.resources ?? []
      })
    );
    renderPage({ roles: [mountedRole, freeRole] });
    await user.click(
      screen.getByRole('button', {
        name: '1 个智能体使用「共享技能」，打开分配'
      })
    );
    expect(screen.getByRole('dialog', { name: '分配「共享技能」给智能体' })).toBeVisible();
    const mountedCheckbox = screen.getByRole('checkbox', { name: /挂载角色/ });
    const freeCheckbox = screen.getByRole('checkbox', { name: /空闲角色/ });
    expect(mountedCheckbox).toBeChecked();
    expect(freeCheckbox).not.toBeChecked();
    await user.click(mountedCheckbox);
    await user.click(freeCheckbox);
    await user.click(screen.getByRole('button', { name: '保存分配' }));
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(2));
    expect(api.updateRole).toHaveBeenCalledWith(mountedRole.roleId, mountedRole.revision, {
      resources: []
    });
    expect(api.updateRole).toHaveBeenCalledWith(freeRole.roleId, freeRole.revision, {
      resources: [{ resourceId: sharedId, revision: shared.revision }]
    });
  });

  it('creates the resource once and saves the complete SKILL.md snapshot through the package PUT', async () => {
    const user = userEvent.setup();
    const created = skill({
      resourceId: '55555555-5555-4555-8555-555555555555',
      name: '新建技能',
      revision: 1,
      missing: ['body'],
      runnable: false
    });
    const saved = {
      ...created,
      revision: 2,
      package: manifest,
      missing: [],
      runnable: true
    };
    api.createResource.mockResolvedValue(created);
    api.saveSkillPackage.mockResolvedValue(saved);
    const { onOpenSkill, onChanged } = renderPage();

    await user.click(screen.getByRole('button', { name: '新建技能' }));
    await user.type(screen.getByRole('textbox', { name: 'Skill 显示名称' }), '新建技能');
    await user.click(screen.getByRole('button', { name: '创建并保存包' }));

    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(1));
    expect(api.createResource).toHaveBeenCalledWith({
      kind: 'skill',
      name: '新建技能',
      description: '',
      ownership: { kind: 'shared' }
    });
    expect(api.createResource).toHaveBeenCalledTimes(1);
    const saveCall = api.saveSkillPackage.mock.calls[0]!;
    expect(saveCall[0]).toBe(created.resourceId);
    expect(saveCall[1]).toBe(1);
    expect(saveCall[2]).toMatchObject({
      package: {
        format: 'workbench-skill-v1',
        files: [
          {
            path: 'SKILL.md',
            encoding: 'utf8',
            content: expect.stringContaining('name: custom-skill')
          }
        ]
      }
    });
    expect(saveCall[2]).not.toHaveProperty('roleId');
    await waitFor(() => expect(onOpenSkill).toHaveBeenCalledWith(created.resourceId));
    expect(onChanged).toHaveBeenCalled();
    expect(readDraft(draftKey('skill', created.resourceId, 'package'))).toBeUndefined();
  });

  it('uses the server-returned role ownership for a role-owned package write', async () => {
    const user = userEvent.setup();
    const created = skill({
      resourceId: '77777777-7777-4777-8777-777777777777',
      name: '角色专属',
      ownership: { kind: 'role', roleId },
      missing: ['body'],
      runnable: false
    });
    api.createResource.mockResolvedValue(created);
    api.saveSkillPackage.mockResolvedValue({
      ...created,
      revision: 2,
      package: manifest,
      missing: [],
      runnable: true
    });
    renderPage();
    await user.click(screen.getByRole('button', { name: '新建技能' }));
    await user.type(screen.getByRole('textbox', { name: 'Skill 显示名称' }), '角色专属');
    await user.click(screen.getByRole('combobox', { name: '技能适用范围' }));
    await user.click(screen.getByRole('option', { name: /^目录角色/ }));
    await user.click(screen.getByRole('button', { name: '创建并保存包' }));
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(1));
    expect(api.createResource).toHaveBeenCalledWith({
      kind: 'skill',
      name: '角色专属',
      description: '',
      ownership: { kind: 'role', roleId }
    });
    expect(api.saveSkillPackage.mock.calls[0]?.[2]).toMatchObject({ roleId });
  });

  it('keeps the created id and draft when the second PUT fails, and never re-creates on retry', async () => {
    const user = userEvent.setup();
    const created = skill({
      resourceId: '66666666-6666-4666-8666-666666666666',
      name: '保留草稿',
      revision: 1,
      missing: ['body'],
      runnable: false
    });
    api.createResource.mockResolvedValue(created);
    api.saveSkillPackage.mockRejectedValue(
      new ApiError(503, 'resource_store_unavailable', '资源存储不可用。')
    );
    const { onOpenSkill } = renderPage();

    await user.click(screen.getByRole('button', { name: '新建技能' }));
    await user.type(screen.getByRole('textbox', { name: 'Skill 显示名称' }), '保留草稿');
    await user.click(screen.getByRole('button', { name: '创建并保存包' }));
    await screen.findByRole('dialog', { name: '已创建技能，包尚未保存' });
    expect(api.createResource).toHaveBeenCalledTimes(1);
    expect(api.saveSkillPackage).toHaveBeenCalledTimes(1);
    expect(screen.getByText(`ID ${created.resourceId}`)).toBeVisible();
    const draft = readDraft<SkillPackageDraft>(draftKey('skill', created.resourceId, 'package'));
    expect(draft).toMatchObject({ baseRevision: 1, dirty: true, activePath: 'SKILL.md' });
    expect(draft?.files.map((file) => file.path)).toEqual(['SKILL.md']);

    await user.click(screen.getByRole('button', { name: '重试保存包' }));
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(2));
    expect(api.createResource).toHaveBeenCalledTimes(1);
    expect(api.saveSkillPackage.mock.calls[1]?.[0]).toBe(created.resourceId);
    expect(api.saveSkillPackage.mock.calls[1]?.[1]).toBe(1);

    await user.click(screen.getByRole('button', { name: '打开草稿' }));
    await waitFor(() => expect(onOpenSkill).toHaveBeenCalledWith(created.resourceId));
    expect(readDraft(draftKey('skill', created.resourceId, 'package'))).toBeDefined();
  });
});

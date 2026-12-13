// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  DiscoveredHostSkill,
  ResourceSourceFile,
  ResourceSummary,
  RoleSummary,
  SkillPackageManifest
} from '../src/features/chat/types.js';
import { clearAllDrafts } from '../src/app/objectDrafts.js';

const api = vi.hoisted(() => ({
  listHostDiscoveredSkills: vi.fn(),
  importHostSkills: vi.fn(),
  getResource: vi.fn(),
  getSkillPackage: vi.fn(),
  saveSkillPackage: vi.fn(),
  updateResource: vi.fn(),
  updateRole: vi.fn(),
  getRole: vi.fn(),
  archiveResource: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, ...api }
  };
});

const { HostSkillsImportDialog } = await import(
  '../src/features/roles/HostSkillsImportDialog.js'
);
const { SkillsPage } = await import('../src/features/skills/SkillsPage.js');
const { SkillDetailPage } = await import('../src/features/skills/SkillDetailPage.js');
const { formatSkillSourceLabel } = await import(
  '../src/features/skills/packageFiles.js'
);

const now = '2026-12-07T00:00:00.000Z';
const skillId = '11111111-1111-4111-8111-111111111111';
const roleId = '22222222-2222-4222-8222-222222222222';
const encoder = new TextEncoder();

const manifest: SkillPackageManifest = {
  format: 'sidera-skill-v1',
  root: 'SKILL.md',
  files: [
    {
      path: 'SKILL.md',
      encoding: 'utf8',
      mediaType: 'text/markdown',
      size: 60,
      sha256: 'sha256:root'
    }
  ],
  totalBytes: 60,
  packageHash: 'sha256:package'
};

const skillText = '---\nname: studio-skill\ndescription: Studio\n---\n\n# Studio body\n';

function skill(overrides: Partial<ResourceSummary> = {}): ResourceSummary {
  return {
    resourceId: skillId,
    kind: 'skill',
    name: '工作室技能',
    description: '用于集成测试',
    revision: 3,
    createdAt: now,
    updatedAt: now,
    archived: false,
    ownership: { kind: 'shared' },
    configuration: { sources: ['agents'] },
    package: manifest,
    missing: [],
    runnable: true,
    ...overrides
  };
}

const packageRead = {
  manifest,
  files: [
    { path: 'SKILL.md', encoding: 'utf8' as const, content: skillText }
  ] satisfies readonly ResourceSourceFile[]
};

function role(overrides: Partial<RoleSummary> = {}): RoleSummary {
  return {
    roleId,
    name: '工作室智能体',
    description: '负责工作室技能',
    instructions: '',
    revision: 1,
    createdAt: now,
    updatedAt: now,
    archived: false,
    resources: [{ resourceId: skillId, revision: 2 }],
    missing: [],
    runnable: true,
    ...overrides
  };
}

function discovered(
  index: number,
  overrides: Partial<DiscoveredHostSkill> = {}
): DiscoveredHostSkill {
  return {
    key: `key-${index}`,
    name: `本机技能 ${String(index).padStart(3, '0')}`,
    skillSlug: `host-skill-${index}`,
    description: `来自本机的技能说明 ${index}`,
    sources: [index % 2 === 0 ? 'agents' : 'claude'],
    fileCount: 1,
    totalBytes: 1024,
    importable: true,
    status: 'new',
    ...overrides
  };
}

beforeEach(() => {
  clearAllDrafts();
  window.history.replaceState({}, '', '/');
  for (const mock of Object.values(api)) mock.mockReset();
  api.listHostDiscoveredSkills.mockResolvedValue([]);
  api.importHostSkills.mockResolvedValue({
    imported: [],
    counts: { created: 0, updated: 0, upToDate: 0 }
  });
  api.getResource.mockResolvedValue(skill());
  api.getSkillPackage.mockResolvedValue(packageRead);
  api.updateResource.mockImplementation(
    async (_id: string, expectedRevision: number, draft: { name?: string; description?: string }) =>
      skill({
        revision: expectedRevision + 1,
        name: draft.name ?? '工作室技能',
        description: draft.description ?? '用于集成测试'
      })
  );
  api.saveSkillPackage.mockImplementation(async (_id: string, expectedRevision: number) =>
    skill({ revision: expectedRevision + 1 })
  );
  api.updateRole.mockImplementation(
    async (_roleId: string, _revision: number, draft: { resources?: unknown }) => ({
      ...role(),
      resources: draft.resources ?? []
    })
  );
  api.getRole.mockResolvedValue(role());
  api.archiveResource.mockResolvedValue(skill({ archived: true }));
});

afterEach(() => {
  cleanup();
  clearAllDrafts();
  window.history.replaceState({}, '', '/');
  vi.clearAllMocks();
});

describe('NCS-M1 host skills import dialog', () => {
  it('maps the server short source labels and legacy path forms to one helper output', () => {
    expect(formatSkillSourceLabel('agents')).toBe('~/.agents');
    expect(formatSkillSourceLabel('claude')).toBe('~/.claude');
    expect(formatSkillSourceLabel('codex')).toBe('~/.codex');
    expect(formatSkillSourceLabel('gemini')).toBe('~/.gemini');
    expect(formatSkillSourceLabel('/Users/test/.agents/skills/a')).toBe('~/.agents');
    expect(formatSkillSourceLabel('~/.claude')).toBe('~/.claude');
    expect(formatSkillSourceLabel('source-1')).toBe('source-1');
  });

  it('selects everything new from the library and imports 107 skills in 40-item batches', async () => {
    const user = userEvent.setup();
    const rows = Array.from({ length: 107 }, (_, index) => discovered(index));
    api.listHostDiscoveredSkills.mockResolvedValue(rows);
    let releaseFirst: ((value: {
      imported: readonly ResourceSummary[];
      counts: { created: number; updated: number; upToDate: number };
    }) => void) | undefined;
    api.importHostSkills
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseFirst = resolve;
          })
      )
      .mockImplementation(async (body: { keys: readonly string[] }) => ({
        imported: [],
        counts: { created: body.keys.length, updated: 0, upToDate: 0 }
      }));
    const onImported = vi.fn();
    render(
      <HostSkillsImportDialog
        onClose={() => undefined}
        onImported={onImported}
      />
    );
    await screen.findByText('本机技能 000');
    await user.click(screen.getByRole('checkbox', { name: '全选待导入' }));
    expect(screen.getByText('已选 107 个')).toBeVisible();
    expect(screen.getAllByText('~/.agents').length).toBeGreaterThan(0);
    expect(screen.getAllByText('~/.claude').length).toBeGreaterThan(0);
    await user.click(screen.getByRole('button', { name: '导入所选技能' }));
    expect((await screen.findAllByText('正在导入 0 / 107…')).length).toBeGreaterThan(0);
    expect(screen.getByRole('progressbar', { name: '导入进度' })).toHaveAttribute(
      'aria-valuenow',
      '0'
    );
    await act(async () => {
      releaseFirst?.({
        imported: [],
        counts: { created: 40, updated: 0, upToDate: 0 }
      });
    });
    await waitFor(() => expect(onImported).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(api.importHostSkills).toHaveBeenCalledTimes(3);
    expect(
      api.importHostSkills.mock.calls.map((call) => (call[0] as { keys: string[] }).keys.length)
    ).toEqual([40, 40, 27]);
    expect(onImported.mock.calls[0]?.[0].counts).toEqual({
      created: 107,
      updated: 0,
      upToDate: 0
    });
  });

  it('starts with zero selection when opened from a single agent', async () => {
    api.listHostDiscoveredSkills.mockResolvedValue([
      discovered(1),
      discovered(2, { status: 'update_available' }),
      discovered(3, { status: 'already_up_to_date' })
    ]);
    render(
      <HostSkillsImportDialog
        roleId={roleId}
        onClose={() => undefined}
        onImported={() => undefined}
      />
    );
    await screen.findByText('本机技能 001');
    expect(screen.getByText('已选 0 个')).toBeVisible();
    expect(
      screen.getByText('勾选要导入并直接挂载给当前智能体的技能。默认不勾选，避免一次挂载过多技能。')
    ).toBeVisible();
    expect(screen.getByRole('checkbox', { name: /本机技能 001/ })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: /本机技能 002/ })).not.toBeChecked();
  });

  it('keeps import errors above the long list instead of below the fold', async () => {
    const user = userEvent.setup();
    api.listHostDiscoveredSkills.mockResolvedValue(
      Array.from({ length: 50 }, (_, index) => discovered(index))
    );
    api.importHostSkills.mockRejectedValue(new Error('导入服务暂不可用'));
    render(
      <HostSkillsImportDialog onClose={() => undefined} onImported={() => undefined} />
    );
    await screen.findByText('本机技能 000');
    await user.click(screen.getByRole('checkbox', { name: '全选待导入' }));
    await user.click(screen.getByRole('button', { name: '导入所选技能' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('导入服务暂不可用');
    const list = document.querySelector('.host-skills-list');
    expect(list).not.toBeNull();
    expect(
      alert.compareDocumentPosition(list!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it('filters by status and source, highlights search matches and unclamps descriptions', async () => {
    const user = userEvent.setup();
    api.listHostDiscoveredSkills.mockResolvedValue([
      discovered(1, { status: 'new', description: '独特关键词甲乙' }),
      discovered(2, { status: 'update_available' }),
      discovered(3, { status: 'already_up_to_date' })
    ]);
    render(
      <HostSkillsImportDialog onClose={() => undefined} onImported={() => undefined} />
    );
    await screen.findByText('本机技能 001');
    expect(screen.getByText('已选 0 个')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '可更新' }));
    expect(screen.getByText('本机技能 002')).toBeVisible();
    expect(screen.queryByText('本机技能 001')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '全部' }));
    await user.click(screen.getByRole('button', { name: '~/.claude' }));
    expect(screen.getByText('本机技能 001')).toBeVisible();
    expect(screen.queryByText('本机技能 002')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '全部来源' }));
    const search = screen.getByRole('searchbox', { name: '搜索本机技能' });
    await user.type(search, '~/.agents');
    expect(screen.getByText('本机技能 002')).toBeVisible();
    expect(screen.queryByText('本机技能 001')).not.toBeInTheDocument();
    await user.clear(search);
    await user.type(search, '关键词');
    expect(screen.getByText('本机技能 001')).toBeVisible();
    expect(document.querySelector('mark')?.textContent).toBe('关键词');
    const desc = [...document.querySelectorAll('.host-skills-row__desc')].find((element) =>
      element.textContent?.includes('关键词')
    );
    expect(desc).not.toHaveClass('is-clamped');
  });
});

describe('NCS-M1 skills directory and detail studio', () => {
  it('supports multi-select batch archive without internal jargon', async () => {
    const user = userEvent.setup();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const first = skill({
      resourceId: '33333333-3333-4333-8333-333333333333',
      name: '技能一'
    });
    const second = skill({
      resourceId: '44444444-4444-4444-8444-444444444444',
      name: '技能二',
      configuration: {}
    });
    const onChanged = vi.fn();
    render(
      <SkillsPage
        resources={[first, second]}
        roles={[role()]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenSkill={() => undefined}
        onChanged={onChanged}
      />
    );
    expect(screen.queryByText('缺包')).not.toBeInTheDocument();
    expect(screen.queryByText('共享库')).not.toBeInTheDocument();
    expect(screen.queryByText(/修订/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: '选择 技能一' }));
    await user.click(screen.getByRole('checkbox', { name: '选择 技能二' }));
    expect(screen.getByText('已选 2 项')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '批量归档' }));
    await waitFor(() => expect(api.archiveResource).toHaveBeenCalledTimes(2));
    expect(api.archiveResource).toHaveBeenCalledWith(first.resourceId, first.revision);
    expect(api.archiveResource).toHaveBeenCalledWith(second.resourceId, second.revision);
    expect(onChanged).toHaveBeenCalled();
    confirm.mockRestore();
  });

  it('switches detail tabs, toggles preview/source, validates inline paths and syncs the mounted revision', async () => {
    const user = userEvent.setup();
    const onChanged = vi.fn();
    const mounted = role();
    render(
      <SkillDetailPage
        skillId={skillId}
        roles={[mounted]}
        onBack={() => undefined}
        onChanged={onChanged}
        onObjectTitle={() => undefined}
      />
    );
    await screen.findByRole('heading', { name: '工作室技能' });
    expect(screen.getByRole('tab', { name: '概览与指令' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(screen.getByRole('heading', { name: 'Studio body' })).toBeVisible();
    expect(screen.getByText('studio-skill')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '源码编辑' }));
    expect(screen.getByRole('textbox', { name: 'SKILL.md 内容' })).toBeVisible();
    expect(screen.queryByRole('button', { name: '保存完整快照' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: /文件包/ }));
    expect(screen.getByRole('button', { name: '预览' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '新建文件' }));
    const path = screen.getByRole('textbox', { name: '新文件路径' });
    await user.type(path, 'a:b.md');
    await user.click(screen.getByRole('button', { name: '添加' }));
    expect(screen.getByRole('alert')).toHaveTextContent('路径不能包含 :');
    await user.clear(path);
    await user.type(path, 'references/guide.md{Enter}');
    expect(screen.getByRole('button', { name: 'guide.md' })).toBeVisible();

    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(1), {
      timeout: 3000
    });
    const files = api.saveSkillPackage.mock.calls[0]?.[2].package.files as readonly ResourceSourceFile[];
    expect(files.map((file) => file.path)).toContain('references/guide.md');
    await waitFor(() =>
      expect(api.updateRole).toHaveBeenCalledWith(roleId, mounted.revision, {
        resources: [{ resourceId: skillId, revision: 4 }]
      })
    );
    expect(onChanged).toHaveBeenCalled();
    expect(screen.getByText('✓ 已保存')).toBeVisible();
  });

  it('only offers agents that can own a role-scoped skill', async () => {
    const user = userEvent.setup();
    const owner = role({ roleId: '77777777-7777-4777-8777-777777777777', name: '归属智能体' });
    const other = role({
      roleId: '88888888-8888-4888-8888-888888888888',
      name: '其他智能体',
      resources: []
    });
    const owned = skill({ ownership: { kind: 'role', roleId: owner.roleId } });
    render(
      <SkillsPage
        resources={[owned]}
        roles={[owner, other]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenSkill={() => undefined}
        onChanged={() => undefined}
      />
    );
    await user.click(
      screen.getByRole('button', {
        name: '1 个智能体使用「工作室技能」，打开分配'
      })
    );
    expect(screen.getByRole('checkbox', { name: /归属智能体/ })).toBeVisible();
    expect(screen.queryByRole('checkbox', { name: /其他智能体/ })).not.toBeInTheDocument();
  });

  it('keeps archived skills read-only and clears selection after a single archive', async () => {
    const user = userEvent.setup();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const active = skill({ name: '可归档技能' });
    const archived = skill({
      resourceId: '99999999-9999-4999-8999-999999999999',
      name: '已归档技能',
      archived: true,
      configuration: {}
    });
    const onChanged = vi.fn();
    render(
      <SkillsPage
        resources={[active, archived]}
        roles={[role()]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenSkill={() => undefined}
        onChanged={onChanged}
      />
    );
    await user.click(screen.getByRole('checkbox', { name: '选择 可归档技能' }));
    expect(screen.getByText('已选 1 项')).toBeVisible();
    fireEvent.contextMenu(screen.getByRole('listitem', { name: '打开 可归档技能' }));
    await user.click(screen.getByRole('menuitem', { name: '归档' }));
    await waitFor(() => expect(api.archiveResource).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('已选 1 项')).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: '选择 可归档技能' })).not.toBeChecked();

    await user.click(screen.getByRole('tab', { name: /已归档/ }));
    expect(screen.getByText('已归档技能')).toBeVisible();
    expect(screen.queryByRole('button', { name: '+ 分配智能体' })).not.toBeInTheDocument();
    fireEvent.contextMenu(screen.getByRole('listitem', { name: '打开 已归档技能' }));
    expect(screen.queryByRole('menuitem', { name: /挂载到智能体|分配给智能体/ })).not.toBeInTheDocument();
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('checkbox', { name: '选择 已归档技能' }));
    expect(screen.getByText('已选 1 项')).toBeVisible();
    expect(screen.queryByRole('button', { name: '批量分配给智能体' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '批量归档' })).not.toBeInTheDocument();
    confirm.mockRestore();
  });

  it('refreshes the directory after a partial assignment write failure', async () => {
    const user = userEvent.setup();
    const mounted = role({ name: '已挂载智能体' });
    const free = role({
      roleId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      name: '新智能体',
      resources: []
    });
    api.updateRole
      .mockResolvedValueOnce({ ...mounted, revision: 2 })
      .mockRejectedValueOnce(new Error('第二个智能体保存失败'));
    const onChanged = vi.fn();
    render(
      <SkillsPage
        resources={[skill()]}
        roles={[mounted, free]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenSkill={() => undefined}
        onChanged={onChanged}
      />
    );
    await user.click(
      screen.getByRole('button', {
        name: '1 个智能体使用「工作室技能」，打开分配'
      })
    );
    await user.click(screen.getByRole('checkbox', { name: /新智能体/ }));
    await user.click(screen.getByRole('button', { name: '保存分配' }));
    expect(await screen.findByText('第二个智能体保存失败')).toBeVisible();
    expect(onChanged).toHaveBeenCalled();
    expect(api.updateRole).toHaveBeenCalledTimes(2);
  });

  it('assigns a skill to a second agent from the directory pill', async () => {
    const user = userEvent.setup();
    const mounted = role({ roleId: '55555555-5555-4555-8555-555555555555', name: '已挂载' });
    const free = role({ roleId: '66666666-6666-4666-8666-666666666666', name: '新智能体', resources: [] });
    api.listHostDiscoveredSkills.mockResolvedValue([]);
    api.updateRole.mockImplementation(
      async (id: string, _revision: number, draft: { resources?: unknown }) => ({
        ...(id === mounted.roleId ? mounted : free),
        resources: draft.resources ?? []
      })
    );
    render(
      <SkillsPage
        resources={[skill()]}
        roles={[mounted, free]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenSkill={() => undefined}
        onChanged={() => undefined}
      />
    );
    await screen.findByRole('button', {
      name: '1 个智能体使用「工作室技能」，打开分配'
    });
    await user.click(
      screen.getByRole('button', { name: '1 个智能体使用「工作室技能」，打开分配' })
    );
    expect(screen.getByRole('dialog', { name: '分配「工作室技能」给智能体' })).toBeVisible();
    await user.click(screen.getByRole('checkbox', { name: /新智能体/ }));
    await user.click(screen.getByRole('button', { name: '保存分配' }));
    await waitFor(() =>
      expect(api.updateRole).toHaveBeenCalledWith(free.roleId, free.revision, {
        resources: [{ resourceId: skillId, revision: 3 }]
      })
    );
    expect(api.updateRole).toHaveBeenCalledWith(mounted.roleId, mounted.revision, {
      resources: [{ resourceId: skillId, revision: 3 }]
    });
    expect(api.updateRole).toHaveBeenCalledTimes(2);
  });
});

// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ResourceSourceFile,
  ResourceSummary,
  RoleSummary,
  SkillPackageManifest
} from '../src/features/chat/types.js';
import { clearAllDrafts } from '../src/app/objectDrafts.js';
import { ApiError } from '../src/shared/api/client.js';

const api = vi.hoisted(() => ({
  getResource: vi.fn(),
  getSkillPackage: vi.fn(),
  saveSkillPackage: vi.fn(),
  updateResource: vi.fn(),
  archiveResource: vi.fn(),
  updateRole: vi.fn(),
  getRole: vi.fn(),
  listHostDiscoveredSkills: vi.fn(),
  importHostSkills: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, ...api }
  };
});

const { SkillDetailPage } = await import('../src/features/skills/SkillDetailPage.js');

const now = '2026-11-18T00:00:00.000Z';
const skillId = '11111111-1111-4111-8111-111111111111';
const roleId = '22222222-2222-4222-8222-222222222222';
const encoder = new TextEncoder();
const skillText = '---\nname: demo-skill\ndescription: Demo\nallowed-tools:\n  - Read\n---\n\n# Demo\n';
const runText = '#!/bin/sh\necho ok\n';
const binaryBytes = new Uint8Array([0xff, 0x00, 0xfe, 0x01]);
const binaryBase64 = Buffer.from(binaryBytes).toString('base64');

const manifest: SkillPackageManifest = {
  format: 'workbench-skill-v1',
  root: 'SKILL.md',
  files: [
    {
      path: 'SKILL.md',
      encoding: 'utf8',
      mediaType: 'text/markdown',
      size: encoder.encode(skillText).length,
      sha256: 'sha256:root'
    },
    {
      path: 'scripts/run.sh',
      encoding: 'utf8',
      mediaType: 'text/x-shellscript',
      size: encoder.encode(runText).length,
      sha256: 'sha256:run'
    },
    {
      path: 'assets/logo.bin',
      encoding: 'base64',
      mediaType: 'application/octet-stream',
      size: binaryBytes.length,
      sha256: 'sha256:logo'
    }
  ],
  totalBytes: encoder.encode(skillText).length + encoder.encode(runText).length + binaryBytes.length,
  packageHash: 'sha256:package'
};

const role: RoleSummary = {
  roleId,
  name: '包归属角色',
  description: '',
  instructions: '',
  revision: 1,
  createdAt: now,
  updatedAt: now,
  archived: false,
  resources: [{ resourceId: skillId, revision: 2 }],
  missing: [],
  runnable: true
};

function summary(overrides: Partial<ResourceSummary> = {}): ResourceSummary {
  return {
    resourceId: skillId,
    kind: 'skill',
    name: '合成技能',
    description: '用于文件树与保存',
    revision: 3,
    createdAt: now,
    updatedAt: now,
    archived: false,
    ownership: { kind: 'role', roleId },
    configuration: {},
    package: manifest,
    missing: [],
    runnable: true,
    ...overrides
  };
}

const packageRead = {
  manifest,
  files: [
    { path: 'SKILL.md', encoding: 'utf8' as const, content: skillText },
    { path: 'scripts/run.sh', encoding: 'utf8' as const, content: runText },
    { path: 'assets/logo.bin', encoding: 'base64' as const, content: binaryBase64 }
  ] satisfies readonly ResourceSourceFile[]
};

function renderPage(overrides: Partial<Parameters<typeof SkillDetailPage>[0]> = {}) {
  const onBack = vi.fn();
  const onChanged = vi.fn();
  const onObjectTitle = vi.fn();
  render(
    <SkillDetailPage
      skillId={skillId}
      roles={[role]}
      onBack={onBack}
      onChanged={onChanged}
      onObjectTitle={onObjectTitle}
      {...overrides}
    />
  );
  return { onBack, onChanged, onObjectTitle };
}

beforeEach(() => {
  clearAllDrafts();
  window.history.replaceState({}, '', `/skills/${skillId}`);
  for (const mock of Object.values(api)) mock.mockReset();
  api.getResource.mockResolvedValue(summary());
  api.getSkillPackage.mockResolvedValue(packageRead);
  api.updateResource.mockImplementation(
    async (
      _resourceId: string,
      expectedRevision: number,
      draft: { readonly name?: string; readonly description?: string }
    ) =>
      summary({
        revision: expectedRevision + 1,
        name: draft.name ?? '合成技能',
        description: draft.description ?? '用于文件树与保存'
      })
  );
  api.saveSkillPackage.mockImplementation(async (_id: string, expectedRevision: number) =>
    summary({ revision: expectedRevision + 1 })
  );
  api.archiveResource.mockResolvedValue(summary({ archived: true }));
  api.updateRole.mockImplementation(
    async (_roleId: string, _expectedRevision: number, draft: { resources?: unknown }) => ({
      ...role,
      resources: draft.resources ?? role.resources
    })
  );
  api.getRole.mockResolvedValue(role);
  api.listHostDiscoveredSkills.mockResolvedValue([]);
  api.importHostSkills.mockResolvedValue({ imported: [], counts: { created: 0, updated: 0, upToDate: 0 } });
});

afterEach(() => {
  cleanup();
  clearAllDrafts();
  window.history.replaceState({}, '', '/');
  vi.clearAllMocks();
});

describe('Skill detail studio', () => {
  it('previews SKILL.md without frontmatter and autosaves metadata plus instructions', async () => {
    const user = userEvent.setup();
    const { onChanged, onObjectTitle } = renderPage();
    await screen.findByRole('heading', { name: '合成技能' });
    expect(screen.getByText('✓ 已保存')).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Demo' })).toBeVisible();
    expect(screen.getByText('demo-skill')).toBeVisible();
    expect(screen.getByText('Read', { selector: 'code' })).toBeVisible();
    expect(screen.queryByRole('button', { name: '保存完整快照' })).not.toBeInTheDocument();
    expect(screen.queryByText(/修订 \d/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '源码编辑' }));
    fireEvent.change(screen.getByRole('textbox', { name: '技能名称' }), {
      target: { value: '合成技能 2' }
    });
    fireEvent.change(screen.getByRole('textbox', { name: 'SKILL.md 内容' }), {
      target: { value: skillText.replace('# Demo', '# Demo edited') }
    });

    await waitFor(() => expect(api.updateResource).toHaveBeenCalledTimes(1), { timeout: 3000 });
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(1), {
      timeout: 3000
    });
    expect(api.updateResource.mock.calls[0]?.[1]).toBe(3);
    expect(api.updateResource.mock.calls[0]?.[2]).toMatchObject({ name: '合成技能 2' });
    expect(api.saveSkillPackage.mock.calls[0]?.[1]).toBe(4);
    expect(api.saveSkillPackage.mock.calls[0]?.[2]).toMatchObject({ roleId });
    const files = api.saveSkillPackage.mock.calls[0]?.[2].package.files as readonly ResourceSourceFile[];
    expect(files.find((file) => file.path === 'SKILL.md')?.content).toContain('# Demo edited');
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(onObjectTitle).toHaveBeenCalledWith('合成技能 2');
    await waitFor(() =>
      expect(api.updateRole).toHaveBeenCalledWith(roleId, role.revision, {
        resources: [{ resourceId: skillId, revision: 5 }]
      })
    );
    expect(screen.getByText('✓ 已保存')).toBeVisible();
  });

  it('saves immediately with Command/Ctrl+S instead of waiting for the debounce', async () => {
    userEvent.setup();
    renderPage({ roles: [] });
    await screen.findByRole('heading', { name: '合成技能' });
    fireEvent.change(screen.getByRole('textbox', { name: '技能名称' }), {
      target: { value: '立即保存' }
    });
    fireEvent.keyDown(window, { key: 's', metaKey: true });
    await waitFor(() => expect(api.updateResource).toHaveBeenCalledTimes(1), {
      timeout: 1000
    });
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(api.updateResource).toHaveBeenCalledTimes(1);
    expect(screen.getByText('✓ 已保存')).toBeVisible();
  });

  it('retries a package save once after a 409 revision conflict', async () => {
    userEvent.setup();
    renderPage({ roles: [] });
    await screen.findByRole('heading', { name: '合成技能' });
    await userEvent.setup().click(screen.getByRole('tab', { name: /文件包/ }));
    api.saveSkillPackage.mockRejectedValueOnce(
      new ApiError(409, 'revision_conflict', '修订冲突', { currentRevision: 4 })
    );
    api.getResource.mockResolvedValue(summary({ revision: 4 }));
    await userEvent.setup().click(screen.getByRole('button', { name: '源码编辑' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'SKILL.md 内容' }), {
      target: { value: `${skillText}Conflict edit\n` }
    });
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(2), {
      timeout: 3000
    });
    expect(api.saveSkillPackage.mock.calls[0]?.[1]).toBe(3);
    expect(api.saveSkillPackage.mock.calls[1]?.[1]).toBe(4);
    await waitFor(() => expect(screen.getByText('✓ 已保存')).toBeVisible());
  });

  it('validates and creates an inline file path in the package tab', async () => {
    const user = userEvent.setup();
    renderPage({ roles: [] });
    await screen.findByRole('heading', { name: '合成技能' });
    await user.click(screen.getByRole('tab', { name: /文件包/ }));
    expect(screen.getByRole('tree', { name: '技能包文件树' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '新建文件' }));
    const pathInput = screen.getByRole('textbox', { name: '新文件路径' });
    await user.type(pathInput, '../secret.md');
    await user.click(screen.getByRole('button', { name: '添加' }));
    expect(screen.getByRole('alert')).toHaveTextContent('路径不能包含 ..');
    await user.clear(pathInput);
    await user.type(pathInput, 'references/guide.md{Enter}');
    expect(screen.getByRole('button', { name: 'guide.md' })).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'references/guide.md 内容' })).toBeVisible();
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(1), {
      timeout: 3000
    });
    const files = api.saveSkillPackage.mock.calls[0]?.[2].package.files as readonly ResourceSourceFile[];
    expect(files.map((file) => file.path)).toContain('references/guide.md');
    await user.click(screen.getByRole('button', { name: '删除文件 references/guide.md' }));
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(2), {
      timeout: 3000
    });
    expect(screen.queryByRole('button', { name: 'guide.md' })).not.toBeInTheDocument();
  });

  it('waits for an explicit retry after a save failure instead of looping automatically', async () => {
    const user = userEvent.setup();
    renderPage({ roles: [] });
    await screen.findByRole('heading', { name: '合成技能' });
    await user.click(screen.getByRole('tab', { name: /文件包/ }));
    await user.click(screen.getByRole('button', { name: '源码编辑' }));
    api.saveSkillPackage.mockRejectedValue(new Error('资源存储不可用。'));
    fireEvent.change(screen.getByRole('textbox', { name: 'SKILL.md 内容' }), {
      target: { value: `${skillText}Failed once\n` }
    });
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(1), {
      timeout: 3000
    });
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(api.saveSkillPackage).toHaveBeenCalledTimes(1);
    const retry = screen.getByRole('button', { name: '保存失败 · 重试' });
    expect(retry).toBeVisible();
    api.saveSkillPackage.mockResolvedValueOnce(summary({ revision: 4 }));
    await user.click(retry);
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByText('✓ 已保存')).toBeVisible());
  });

  it('shows a missing package without an editor and explains the empty file set', async () => {
    const user = userEvent.setup();
    api.getResource.mockResolvedValue(
      summary({ revision: 2, package: undefined, missing: ['body'], runnable: false })
    );
    renderPage({ roles: [] });
    await screen.findByRole('heading', { name: '合成技能' });
    expect(screen.getByText(/缺少 SKILL\.md 入口文件/)).toBeVisible();
    await user.click(screen.getByRole('tab', { name: /文件包/ }));
    expect(screen.getByText('这个技能还没有文件')).toBeVisible();
    expect(screen.getAllByRole('button', { name: '上传目录' }).length).toBeGreaterThan(0);
    expect(screen.queryByRole('textbox', { name: 'SKILL.md 内容' })).not.toBeInTheDocument();
    expect(api.getSkillPackage).not.toHaveBeenCalled();
  });

  it('syncs an imported skill from the host and refreshes its files', async () => {
    const user = userEvent.setup();
    api.getResource.mockResolvedValue(
      summary({ configuration: { importedFromHost: true, skillSlug: 'demo-skill' } })
    );
    api.listHostDiscoveredSkills.mockResolvedValue([
      {
        key: 'host-key',
        name: '合成技能',
        skillSlug: 'demo-skill',
        description: '用于文件树与保存',
        sources: ['/Users/test/.agents/skills/demo'],
        fileCount: 1,
        totalBytes: 12,
        importable: true,
        status: 'update_available',
        existingResourceId: skillId
      }
    ]);
    api.importHostSkills.mockResolvedValue({
      imported: [summary({ name: '合成技能 新', revision: 4 })],
      counts: { created: 0, updated: 1, upToDate: 0 }
    });
    const { onChanged } = renderPage({ roles: [] });
    await screen.findByRole('heading', { name: '合成技能' });
    await user.click(screen.getByRole('button', { name: '从本机同步' }));
    await waitFor(() =>
      expect(api.importHostSkills).toHaveBeenCalledWith({ keys: ['host-key'] })
    );
    expect(await screen.findByRole('heading', { name: '合成技能 新' })).toBeVisible();
    expect(screen.getByText('已从本机同步最新内容。')).toBeVisible();
    expect(onChanged).toHaveBeenCalled();
  });

  it('reports an up-to-date host source without writing a new revision', async () => {
    const user = userEvent.setup();
    api.getResource.mockResolvedValue(
      summary({ configuration: { importedFromHost: true, skillSlug: 'demo-skill' } })
    );
    api.listHostDiscoveredSkills.mockResolvedValue([
      {
        key: 'host-key',
        name: '合成技能',
        skillSlug: 'demo-skill',
        description: '',
        sources: ['/Users/test/.agents/skills/demo'],
        fileCount: 1,
        totalBytes: 12,
        importable: true,
        status: 'already_up_to_date',
        existingResourceId: skillId
      }
    ]);
    renderPage({ roles: [] });
    await screen.findByRole('heading', { name: '合成技能' });
    await user.click(screen.getByRole('button', { name: '从本机同步' }));
    expect(await screen.findByText('已是最新内容。')).toBeVisible();
    expect(api.importHostSkills).not.toHaveBeenCalled();
  });
});

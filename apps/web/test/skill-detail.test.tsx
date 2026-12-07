// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ResourceSourceFile,
  ResourceSummary,
  RoleSummary,
  SkillPackageManifest
} from '../src/features/chat/types.js';
import { clearAllDrafts, draftKey, readDraft, writeDraft } from '../src/app/objectDrafts.js';
import { ApiError } from '../src/shared/api/client.js';
import type { SkillPackageDraft } from '../src/features/skills/packageFiles.js';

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
        sources: ['agents'],
        fileCount: 1,
        totalBytes: 12,
        importable: true,
        status: 'update_available',
        existingResourceId: skillId
      }
    ]);
    api.importHostSkills.mockResolvedValue({
      imported: [
        summary({
          name: '合成技能 新',
          description: '本机新简介',
          revision: 4,
          configuration: { importedFromHost: true, skillSlug: 'demo-skill' }
        })
      ],
      counts: { created: 0, updated: 1, upToDate: 0 }
    });
    const { onChanged } = renderPage({ roles: [] });
    await screen.findByRole('heading', { name: '合成技能' });
    await user.click(screen.getByRole('button', { name: '从本机同步' }));
    await waitFor(() =>
      expect(api.importHostSkills).toHaveBeenCalledWith({ keys: ['host-key'] })
    );
    expect(await screen.findByRole('heading', { name: '合成技能 新' })).toBeVisible();
    expect(screen.getByRole('textbox', { name: '技能名称' })).toHaveValue('合成技能 新');
    expect(screen.getByRole('textbox', { name: '技能简介' })).toHaveValue('本机新简介');
    expect(screen.getByText('✓ 已保存')).toBeVisible();
    expect(screen.getByText('已从本机同步最新内容。')).toBeVisible();
    expect(onChanged).toHaveBeenCalled();
  });

  it('keeps sync failures local without turning the autosave pill into a retry button', async () => {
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
        sources: ['agents'],
        fileCount: 1,
        totalBytes: 12,
        importable: true,
        status: 'update_available',
        existingResourceId: skillId
      }
    ]);
    api.importHostSkills.mockRejectedValue(new ApiError(400, 'invalid_request', '本机技能含软链接。'));
    renderPage({ roles: [] });
    await screen.findByRole('heading', { name: '合成技能' });
    expect(screen.getByText('✓ 已保存')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '从本机同步' }));
    expect(await screen.findByText('本机技能含软链接。')).toBeVisible();
    expect(screen.getByText('✓ 已保存')).toBeVisible();
    expect(screen.queryByRole('button', { name: '保存失败 · 重试' })).not.toBeInTheDocument();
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
        sources: ['agents'],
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

  it('blocks package writes after a non-missing package read failure', async () => {
    const user = userEvent.setup();
    api.getSkillPackage.mockRejectedValue(
      new ApiError(503, 'resource_store_unavailable', '资源存储不可用。')
    );
    const { onChanged } = renderPage({ roles: [] });
    await screen.findByRole('heading', { name: '合成技能' });
    expect(screen.getAllByText('资源存储不可用。').length).toBeGreaterThan(0);
    expect(screen.queryByRole('textbox', { name: 'SKILL.md 内容' })).not.toBeInTheDocument();
    expect(screen.queryByText(/还没有指令正文/)).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole('textbox', { name: '技能名称' }), {
      target: { value: '只改名称' }
    });
    await waitFor(() => expect(api.updateResource).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(api.saveSkillPackage).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalled();
    expect(screen.getAllByText('资源存储不可用。').length).toBeGreaterThan(0);
    await user.click(screen.getByRole('tab', { name: /文件包/ }));
    expect(screen.getAllByText('资源存储不可用。').length).toBeGreaterThan(0);
  });

  it('does not restore or auto-save an object draft when the package read is blocked', async () => {
    const draftFiles = [
      {
        path: 'SKILL.md',
        encoding: 'utf8' as const,
        content: `${skillText}Blocked draft\n`,
        size: encoder.encode(`${skillText}Blocked draft\n`).length,
        editable: true
      }
    ];
    writeDraft(draftKey('skill', skillId, 'package'), {
      files: draftFiles,
      activePath: 'SKILL.md',
      baseRevision: 3,
      dirty: true
    } satisfies SkillPackageDraft);
    api.getSkillPackage.mockRejectedValue(
      new ApiError(503, 'resource_store_unavailable', '资源存储不可用。')
    );
    renderPage({ roles: [] });
    await screen.findByRole('heading', { name: '合成技能' });
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(api.saveSkillPackage).not.toHaveBeenCalled();
    expect(readDraft<SkillPackageDraft>(draftKey('skill', skillId, 'package'))).toBeDefined();
    expect(screen.queryByRole('textbox', { name: 'SKILL.md 内容' })).not.toBeInTheDocument();
  });

  it('keeps the draft while frontmatter is invalid and clears it only after a real save', async () => {
    const user = userEvent.setup();
    const { onChanged } = renderPage({ roles: [] });
    await screen.findByRole('heading', { name: '合成技能' });
    await user.click(screen.getByRole('button', { name: '源码编辑' }));
    const editor = screen.getByRole('textbox', { name: 'SKILL.md 内容' });
    fireEvent.change(editor, {
      target: { value: '---\nname: invalid name\ndescription: Demo\n---\n\n# Broken\n' }
    });
    await waitFor(
      () =>
        expect(
          readDraft<SkillPackageDraft>(draftKey('skill', skillId, 'package'))
        ).toBeDefined(),
      { timeout: 1000 }
    );
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(api.saveSkillPackage).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
    expect(screen.getAllByText(/frontmatter name 需为 kebab-case/).length).toBeGreaterThan(0);
    expect(
      readDraft<SkillPackageDraft>(draftKey('skill', skillId, 'package'))?.files[0]?.content
    ).toContain('invalid name');

    fireEvent.change(editor, {
      target: { value: `${skillText}Fixed\n` }
    });
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(1), {
      timeout: 3000
    });
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    await waitFor(() =>
      expect(
        readDraft<SkillPackageDraft>(draftKey('skill', skillId, 'package'))
      ).toBeUndefined()
    );
  });

  it('keeps a newer edit as a draft when it lands during an in-flight save', async () => {
    const user = userEvent.setup();
    let releaseFirst: ((value: ResourceSummary) => void) | undefined;
    let releaseSecond: ((value: ResourceSummary) => void) | undefined;
    api.saveSkillPackage
      .mockImplementationOnce(
        () =>
          new Promise<ResourceSummary>((resolve) => {
            releaseFirst = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<ResourceSummary>((resolve) => {
            releaseSecond = resolve;
          })
      );
    renderPage({ roles: [] });
    await screen.findByRole('heading', { name: '合成技能' });
    await user.click(screen.getByRole('tab', { name: /文件包/ }));
    await user.click(screen.getByRole('button', { name: '源码编辑' }));
    const editor = screen.getByRole('textbox', { name: 'SKILL.md 内容' });
    fireEvent.change(editor, { target: { value: `${skillText}First\n` } });
    fireEvent.keyDown(window, { key: 's', metaKey: true });
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(1));
    fireEvent.change(editor, { target: { value: `${skillText}Second\n` } });
    await act(async () => {
      releaseFirst?.(summary({ revision: 4 }));
    });
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(2));
    const draft = readDraft<SkillPackageDraft>(draftKey('skill', skillId, 'package'));
    expect(draft?.baseRevision).toBe(4);
    expect(draft?.files[0]?.content).toBe(`${skillText}Second\n`);
    await act(async () => {
      releaseSecond?.(summary({ revision: 5 }));
    });
    await waitFor(() => expect(screen.getByText('✓ 已保存')).toBeVisible());
  });

  it('flushes pending name edits on blur instead of waiting for the debounce', async () => {
    renderPage({ roles: [] });
    await screen.findByRole('heading', { name: '合成技能' });
    const input = screen.getByRole('textbox', { name: '技能名称' });
    fireEvent.change(input, { target: { value: '失焦保存' } });
    fireEvent.blur(input);
    expect(api.updateResource).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByText('✓ 已保存')).toBeVisible());
  });

  it('flushes pending edits on back and on unmount', async () => {
    const first = renderPage({ roles: [] });
    await screen.findByRole('heading', { name: '合成技能' });
    fireEvent.change(screen.getByRole('textbox', { name: '技能名称' }), {
      target: { value: '返回前保存' }
    });
    await userEvent.setup().click(screen.getByRole('button', { name: '技能库' }));
    expect(first.onBack).toHaveBeenCalled();
    expect(api.updateResource).toHaveBeenCalledTimes(1);

    cleanup();
    api.updateResource.mockClear();
    const second = render(
      <SkillDetailPage
        skillId={skillId}
        roles={[]}
        onBack={() => undefined}
        onChanged={() => undefined}
        onObjectTitle={() => undefined}
      />
    );
    await screen.findByRole('heading', { name: '合成技能' });
    fireEvent.change(screen.getByRole('textbox', { name: '技能名称' }), {
      target: { value: '卸载前保存' }
    });
    second.unmount();
    await waitFor(() => expect(api.updateResource).toHaveBeenCalledTimes(1));
    expect(api.updateResource.mock.calls[0]?.[2]).toMatchObject({ name: '卸载前保存' });
  });

  it('shows archived usage as read-only without an assign entry point', async () => {
    api.getResource.mockResolvedValue(summary({ archived: true }));
    renderPage({ roles: [role] });
    await screen.findByRole('heading', { name: '合成技能' });
    expect(screen.getByText('1 个智能体')).toBeVisible();
    expect(
      screen.queryByRole('button', { name: /使用「合成技能」/ })
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '归档' })).not.toBeInTheDocument();
  });

  it('restores the real multi-file package after a blocked read and failed metadata save', async () => {
    const user = userEvent.setup();
    api.getSkillPackage
      .mockRejectedValueOnce(
        new ApiError(503, 'resource_store_unavailable', '资源存储不可用。')
      )
      .mockResolvedValue(packageRead);
    api.updateResource.mockRejectedValueOnce(
      new ApiError(503, 'resource_store_unavailable', '资源存储不可用。')
    );
    renderPage({ roles: [] });
    await screen.findByRole('heading', { name: '合成技能' });
    expect(screen.getAllByText('资源存储不可用。').length).toBeGreaterThan(0);
    fireEvent.change(screen.getByRole('textbox', { name: '技能名称' }), {
      target: { value: '改名失败' }
    });
    await waitFor(() => expect(api.updateResource).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(readDraft(draftKey('skill', skillId, 'package'))).toBeUndefined();

    await user.click(screen.getByRole('button', { name: '重新读取' }));
    await waitFor(() => expect(api.getSkillPackage).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByRole('tab', { name: /文件包/ })).toHaveTextContent('3')
    );
    expect(api.saveSkillPackage).not.toHaveBeenCalled();
    expect(readDraft(draftKey('skill', skillId, 'package'))).toBeUndefined();
    await user.click(screen.getByRole('tab', { name: /文件包/ }));
    expect(screen.getByRole('button', { name: 'run.sh' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'logo.bin' })).toBeVisible();
  });

  it('preserves an existing file draft when a blocked read allows a metadata save', async () => {
    const user = userEvent.setup();
    const draftContent = `${skillText}Preserved draft\n`;
    writeDraft(draftKey('skill', skillId, 'package'), {
      files: [
        {
          path: 'SKILL.md',
          encoding: 'utf8',
          content: draftContent,
          size: encoder.encode(draftContent).length,
          editable: true
        }
      ],
      activePath: 'SKILL.md',
      baseRevision: 3,
      dirty: true
    } satisfies SkillPackageDraft);
    api.getSkillPackage.mockRejectedValue(
      new ApiError(503, 'resource_store_unavailable', '资源存储不可用。')
    );
    renderPage({ roles: [] });
    await screen.findByRole('heading', { name: '合成技能' });
    fireEvent.change(screen.getByRole('textbox', { name: '技能名称' }), {
      target: { value: '只改名称' }
    });
    await waitFor(() => expect(api.updateResource).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText('✓ 已保存')).toBeVisible());
    const draft = readDraft<SkillPackageDraft>(draftKey('skill', skillId, 'package'));
    expect(draft?.baseRevision).toBe(3);
    expect(draft?.files[0]?.content).toBe(draftContent);
    expect(api.saveSkillPackage).not.toHaveBeenCalled();
  });

  it('renders only the selected overview or files panel', async () => {
    const user = userEvent.setup();
    window.history.replaceState({}, '', `/skills/${skillId}?view=files`);
    renderPage({ roles: [] });
    await screen.findByRole('tab', { name: /文件包/ });
    expect(screen.getByRole('tab', { name: /文件包/ })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(screen.getByRole('tree', { name: '技能包文件树' })).toBeVisible();
    expect(screen.queryByRole('textbox', { name: '技能名称' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: '概览与指令' }));
    expect(screen.getByRole('textbox', { name: '技能名称' })).toBeVisible();
    expect(screen.queryByRole('tree', { name: '技能包文件树' })).not.toBeInTheDocument();
  });
});

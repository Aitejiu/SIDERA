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
import { clearAllDrafts, draftKey, readDraft, writeDraft } from '../src/app/objectDrafts.js';
import { ApiError } from '../src/shared/api/client.js';
import type { SkillPackageDraft } from '../src/features/skills/packageFiles.js';
import { clearSkillSaveAck } from '../src/features/skills/saveAcks.js';

const api = vi.hoisted(() => ({
  getResource: vi.fn(),
  getSkillPackage: vi.fn(),
  saveSkillPackage: vi.fn(),
  archiveResource: vi.fn()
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
const skillText = '---\nname: demo-skill\ndescription: Demo\n---\n\n# Demo\n';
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
  resources: [],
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
  clearSkillSaveAck(skillId);
  window.history.replaceState({}, '', `/skills/${skillId}`);
  api.getResource.mockReset();
  api.getSkillPackage.mockReset();
  api.saveSkillPackage.mockReset();
  api.archiveResource.mockReset();
  api.getResource.mockResolvedValue(summary());
  api.getSkillPackage.mockResolvedValue(packageRead);
  api.saveSkillPackage.mockResolvedValue(summary({ revision: 4 }));
});

afterEach(() => {
  cleanup();
  clearAllDrafts();
  clearSkillSaveAck(skillId);
  window.history.replaceState({}, '', '/');
  vi.clearAllMocks();
});

describe('Skill detail package editor', () => {
  it('loads the original revision, edits UTF-8, and saves the complete snapshot including binary bytes', async () => {
    const user = userEvent.setup();
    const { onChanged, onObjectTitle } = renderPage();
    await screen.findByRole('heading', { name: '合成技能' });
    expect(api.getSkillPackage).toHaveBeenCalledWith(skillId, 3, roleId);
    await user.click(screen.getByRole('button', { name: /^文件/ }));
    await screen.findByRole('tree', { name: 'Skill 包文件树' });
    expect(screen.getByRole('button', { name: /SKILL\.md/ })).toBeVisible();
    expect(screen.getByRole('button', { name: 'run.sh' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'logo.bin' }));
    expect(screen.getByText(/二进制文件/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: /SKILL\.md/ }));
    fireEvent.change(screen.getByRole('textbox', { name: 'SKILL.md 内容' }), {
      target: { value: `${skillText}Edited\n` }
    });
    await user.click(screen.getByRole('button', { name: '保存完整快照' }));

    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(1));
    const [id, revision, input] = api.saveSkillPackage.mock.calls[0]!;
    expect(id).toBe(skillId);
    expect(revision).toBe(3);
    expect(input.roleId).toBe(roleId);
    const files = input.package.files as readonly ResourceSourceFile[];
    expect(files.find((file) => file.path === 'SKILL.md')?.content).toBe(`${skillText}Edited\n`);
    expect(files.find((file) => file.path === 'scripts/run.sh')).toMatchObject({
      encoding: 'utf8',
      content: runText
    });
    expect(files.find((file) => file.path === 'assets/logo.bin')).toMatchObject({
      encoding: 'base64',
      content: binaryBase64
    });
    expect(files).toHaveLength(3);
    expect(onChanged).toHaveBeenCalled();
    expect(onObjectTitle).toHaveBeenCalledWith('合成技能');
    expect(screen.getByText('已保存完整包，修订 4。')).toBeVisible();
  });

  it('restores a missing-package draft and saves it against the known revision', async () => {
    const user = userEvent.setup();
    const missing = summary({ revision: 2, package: undefined, missing: ['body'], runnable: false });
    api.getResource.mockResolvedValue(missing);
    const draftFiles = [
      {
        path: 'SKILL.md',
        encoding: 'utf8' as const,
        content: `${skillText}Draft\n`,
        size: encoder.encode(`${skillText}Draft\n`).length,
        editable: true
      }
    ];
    writeDraft(draftKey('skill', skillId, 'package'), {
      files: draftFiles,
      activePath: 'SKILL.md',
      baseRevision: 2,
      dirty: true,
      lastError: '上次包保存失败'
    } satisfies SkillPackageDraft);

    renderPage();
    await screen.findByRole('heading', { name: '合成技能' });
    expect(api.getSkillPackage).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: /^文件/ }));
    expect(screen.getByRole('textbox', { name: 'SKILL.md 内容' })).toHaveValue(`${skillText}Draft\n`);
    await user.click(screen.getByRole('button', { name: '保存完整快照' }));
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(1));
    expect(api.saveSkillPackage.mock.calls[0]?.[1]).toBe(2);
    expect(api.saveSkillPackage.mock.calls[0]?.[2].package.files[0].content).toBe(`${skillText}Draft\n`);
    expect(readDraft(draftKey('skill', skillId, 'package'))).toBeUndefined();
  });

  it('keeps the draft and known revision on 409, then saves after an explicit latest-revision check', async () => {
    const user = userEvent.setup();
    api.saveSkillPackage.mockRejectedValueOnce(
      new ApiError(409, 'revision_conflict', '修订冲突', { currentRevision: 4 })
    );
    api.getResource.mockResolvedValueOnce(summary()).mockResolvedValueOnce(summary({ revision: 4 }));
    api.getSkillPackage.mockResolvedValueOnce(packageRead).mockResolvedValueOnce({
      manifest,
      files: packageRead.files
    });
    api.saveSkillPackage.mockResolvedValueOnce(summary({ revision: 5 }));
    renderPage();
    await screen.findByRole('heading', { name: '合成技能' });
    await user.click(screen.getByRole('button', { name: /^文件/ }));
    fireEvent.change(screen.getByRole('textbox', { name: 'SKILL.md 内容' }), {
      target: { value: `${skillText}Conflict edit\n` }
    });
    await user.click(screen.getByRole('button', { name: '保存完整快照' }));
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(1));
    expect(screen.getByText('修订冲突')).toBeVisible();
    expect(readDraft<SkillPackageDraft>(draftKey('skill', skillId, 'package'))?.files[0]?.content).toContain(
      'Conflict edit'
    );
    expect(screen.getByRole('button', { name: '读取最新修订' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '读取最新修订' }));
    await screen.findByText('已核对最新修订 4；草稿保留，保存会写入新快照。');
    expect(screen.getByText('未保存草稿 · 基于修订 4')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '保存完整快照' }));
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(2));
    expect(api.saveSkillPackage.mock.calls[1]?.[1]).toBe(4);
  });

  it('shows the missing-package state without an editor when no draft exists', async () => {
    const user = userEvent.setup();
    api.getResource.mockResolvedValue(
      summary({ revision: 2, package: undefined, missing: ['body'], runnable: false })
    );
    renderPage();
    await screen.findByRole('heading', { name: '合成技能' });
    await user.click(screen.getByRole('button', { name: /^文件/ }));
    expect(screen.getByText('这个修订还没有完整包')).toBeVisible();
    expect(screen.getByRole('button', { name: '导入完整包' })).toBeVisible();
    expect(screen.queryByRole('textbox', { name: 'SKILL.md 内容' })).not.toBeInTheDocument();
    expect(api.getSkillPackage).not.toHaveBeenCalled();
  });

  it('keeps edits made while a save is in flight instead of overwriting them on ACK', async () => {
    const user = userEvent.setup();
    let releaseSave: ((value: ResourceSummary) => void) | undefined;
    api.saveSkillPackage.mockImplementationOnce(
      () =>
        new Promise<ResourceSummary>((resolve) => {
          releaseSave = resolve;
        })
    );
    renderPage();
    await screen.findByRole('heading', { name: '合成技能' });
    await user.click(screen.getByRole('button', { name: /^文件/ }));
    const editor = screen.getByRole('textbox', { name: 'SKILL.md 内容' });
    fireEvent.change(editor, { target: { value: `${skillText}First submit
` } });
    await user.click(screen.getByRole('button', { name: '保存完整快照' }));
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(1));
    fireEvent.change(editor, { target: { value: `${skillText}Later edit
` } });
    releaseSave?.(summary({ revision: 4 }));
    await screen.findByText('已保存提交时的完整包（修订 4）；之后的编辑仍保留，未提交。');
    expect(screen.getByRole('textbox', { name: 'SKILL.md 内容' })).toHaveValue(`${skillText}Later edit
`);
    const draft = readDraft<SkillPackageDraft>(draftKey('skill', skillId, 'package'));
    expect(draft?.baseRevision).toBe(4);
    expect(draft?.files[0]?.content).toBe(`${skillText}Later edit
`);

    api.saveSkillPackage.mockResolvedValueOnce(summary({ revision: 5 }));
    await user.click(screen.getByRole('button', { name: '保存完整快照' }));
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(2));
    expect(api.saveSkillPackage.mock.calls[1]?.[1]).toBe(4);
    expect(api.saveSkillPackage.mock.calls[1]?.[2].package.files[0].content).toBe(
      `${skillText}Later edit
`
    );
  });

  it('distinguishes missing, damaged and forbidden package reads', async () => {
    api.getSkillPackage.mockRejectedValueOnce(
      new ApiError(409, 'resource_package_damaged', '包损坏')
    );
    const first = renderPage();
    await screen.findByRole('heading', { name: '合成技能' });
    await userEvent.setup().click(screen.getByRole('button', { name: /^文件/ }));
    expect(screen.getByText('这个 Skill 包已损坏，不能按部分内容读取。')).toBeVisible();
    expect(screen.queryByRole('textbox', { name: 'SKILL.md 内容' })).not.toBeInTheDocument();
    cleanup();
    clearAllDrafts();
    first.onChanged.mockClear();

    api.getResource.mockResolvedValue(summary());
    api.getSkillPackage.mockRejectedValueOnce(
      new ApiError(403, 'forbidden', '没有权限')
    );
    renderPage();
    await screen.findByRole('heading', { name: '合成技能' });
    await userEvent.setup().click(screen.getByRole('button', { name: /^文件/ }));
    expect(screen.getByText('没有权限读取这个 Skill 包。')).toBeVisible();
  });

  it('delivers an accepted ACK to the remounted editor as a clean saved baseline when there is no later edit', async () => {
    const user = userEvent.setup();
    let releaseSave: ((value: ResourceSummary) => void) | undefined;
    api.saveSkillPackage.mockImplementationOnce(
      () =>
        new Promise<ResourceSummary>((resolve) => {
          releaseSave = resolve;
        })
    );
    const stable = () => undefined;
    const first = render(
      <SkillDetailPage skillId={skillId} roles={[role]} onBack={stable} onChanged={stable} onObjectTitle={stable} />
    );
    await screen.findByRole('heading', { name: '合成技能' });
    await user.click(screen.getByRole('button', { name: /^文件/ }));
    fireEvent.change(screen.getByRole('textbox', { name: 'SKILL.md 内容' }), {
      target: { value: `${skillText}Accepted without later edit
` }
    });
    await user.click(screen.getByRole('button', { name: '保存完整快照' }));
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(1));
    first.unmount();

    render(
      <SkillDetailPage skillId={skillId} roles={[role]} onBack={stable} onChanged={stable} onObjectTitle={stable} />
    );
    await screen.findByRole('heading', { name: '合成技能' });
    await user.click(screen.getByRole('button', { name: /^文件/ }));
    expect(screen.getByRole('textbox', { name: 'SKILL.md 内容' })).toHaveValue(
      `${skillText}Accepted without later edit
`
    );

    releaseSave?.(summary({ revision: 4 }));
    expect(screen.getByRole('textbox', { name: 'SKILL.md 内容' })).toHaveValue(
      `${skillText}Accepted without later edit
`
    );
    await waitFor(() => expect(screen.getByText('没有未保存修改')).toBeVisible());
    expect(api.saveSkillPackage).toHaveBeenCalledTimes(1);
    expect(readDraft(draftKey('skill', skillId, 'package'))).toBeUndefined();
    expect(screen.getByText('已保存完整包，修订 4。')).toBeVisible();
  });

  it('rebases a later edit onto the accepted snapshot and resets to the actual saved files', async () => {
    const user = userEvent.setup();
    let releaseSave: ((value: ResourceSummary) => void) | undefined;
    api.saveSkillPackage.mockImplementationOnce(
      () =>
        new Promise<ResourceSummary>((resolve) => {
          releaseSave = resolve;
        })
    );
    const stable = () => undefined;
    const first = render(
      <SkillDetailPage skillId={skillId} roles={[role]} onBack={stable} onChanged={stable} onObjectTitle={stable} />
    );
    await screen.findByRole('heading', { name: '合成技能' });
    await user.click(screen.getByRole('button', { name: /^文件/ }));
    fireEvent.change(screen.getByRole('textbox', { name: 'SKILL.md 内容' }), {
      target: { value: `${skillText}Saved root
` }
    });
    await user.click(screen.getByRole('button', { name: '保存完整快照' }));
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(1));
    first.unmount();

    const second = render(
      <SkillDetailPage skillId={skillId} roles={[role]} onBack={stable} onChanged={stable} onObjectTitle={stable} />
    );
    await screen.findByRole('heading', { name: '合成技能' });
    await user.click(screen.getByRole('button', { name: /^文件/ }));
    await user.click(screen.getByRole('button', { name: 'run.sh' }));
    const laterRun = '#!/bin/sh\necho later edit\n';
    fireEvent.change(screen.getByRole('textbox', { name: 'scripts/run.sh 内容' }), {
      target: { value: laterRun }
    });

    releaseSave?.(summary({ revision: 4 }));
    await waitFor(() => {
      expect(readDraft<SkillPackageDraft>(draftKey('skill', skillId, 'package'))?.baseRevision).toBe(4);
    });
    const draft = readDraft<SkillPackageDraft>(draftKey('skill', skillId, 'package'));
    expect(draft?.baseRevision).toBe(4);
    expect(draft?.files.find((file) => file.path === 'SKILL.md')?.content).toBe(`${skillText}Saved root
`);
    expect(draft?.files.find((file) => file.path === 'scripts/run.sh')?.content).toBe(laterRun);
    expect(draft?.files.find((file) => file.path === 'assets/logo.bin')?.content).toBe(binaryBase64);
    expect(api.saveSkillPackage).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: '还原未保存修改' }));
    await waitFor(() => expect(screen.getByText('没有未保存修改')).toBeVisible());
    expect(readDraft(draftKey('skill', skillId, 'package'))).toBeUndefined();
    await user.click(screen.getByRole('button', { name: 'run.sh' }));
    expect(screen.getByRole('textbox', { name: 'scripts/run.sh 内容' })).toHaveValue(runText);
    await user.click(screen.getByRole('button', { name: /SKILL\.md/ }));
    expect(screen.getByRole('textbox', { name: 'SKILL.md 内容' })).toHaveValue(`${skillText}Saved root
`);

    await user.click(screen.getByRole('button', { name: 'run.sh' }));
    const afterResetRun = '#!/bin/sh\necho after reset\n';
    fireEvent.change(screen.getByRole('textbox', { name: 'scripts/run.sh 内容' }), {
      target: { value: afterResetRun }
    });
    api.saveSkillPackage.mockResolvedValueOnce(summary({ revision: 5 }));
    await user.click(screen.getByRole('button', { name: '保存完整快照' }));
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(2));
    expect(api.saveSkillPackage.mock.calls[1]?.[1]).toBe(4);
    const files = api.saveSkillPackage.mock.calls[1]?.[2].package.files as readonly ResourceSourceFile[];
    expect(files.find((file) => file.path === 'SKILL.md')?.content).toBe(`${skillText}Saved root
`);
    expect(files.find((file) => file.path === 'scripts/run.sh')?.content).toBe(afterResetRun);
    expect(files.find((file) => file.path === 'assets/logo.bin')).toMatchObject({
      encoding: 'base64',
      content: binaryBase64
    });
    second.unmount();
  });

  it('ignores a delayed pre-ACK revision load after the saved ACK is applied', async () => {
    const user = userEvent.setup();
    let releaseSave: ((value: ResourceSummary) => void) | undefined;
    api.saveSkillPackage.mockImplementationOnce(
      () =>
        new Promise<ResourceSummary>((resolve) => {
          releaseSave = resolve;
        })
    );
    const stable = () => undefined;
    const first = render(
      <SkillDetailPage skillId={skillId} roles={[role]} onBack={stable} onChanged={stable} onObjectTitle={stable} />
    );
    await screen.findByRole('heading', { name: '合成技能' });
    await user.click(screen.getByRole('button', { name: /^文件/ }));
    fireEvent.change(screen.getByRole('textbox', { name: 'SKILL.md 内容' }), {
      target: { value: `${skillText}Saved before stale load
` }
    });
    await user.click(screen.getByRole('button', { name: '保存完整快照' }));
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(1));
    first.unmount();
    render(
      <SkillDetailPage skillId={skillId} roles={[role]} onBack={stable} onChanged={stable} onObjectTitle={stable} />
    );
    await screen.findByRole('heading', { name: '合成技能' });
    releaseSave?.(summary({ revision: 4 }));
    await screen.findByText('已保存完整包，修订 4。');
    const before = api.getSkillPackage.mock.calls.length;
    api.getResource.mockResolvedValueOnce(summary({ revision: 3 }));
    await user.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(screen.getByText('修订 4')).toBeVisible());
    expect(screen.getByRole('textbox', { name: 'SKILL.md 内容' })).toHaveValue(
      `${skillText}Saved before stale load\n`
    );
    expect(screen.getByText('没有未保存修改')).toBeVisible();
    expect(api.getSkillPackage.mock.calls.length).toBe(before);
  });

  it('does not let a previous mount ACK overwrite a newer remounted draft and advances its revision', async () => {
    const user = userEvent.setup();
    let releaseSave: ((value: ResourceSummary) => void) | undefined;
    api.saveSkillPackage.mockImplementationOnce(
      () =>
        new Promise<ResourceSummary>((resolve) => {
          releaseSave = resolve;
        })
    );
    const stable = () => undefined;
    const first = render(
      <SkillDetailPage
        skillId={skillId}
        roles={[role]}
        onBack={stable}
        onChanged={stable}
        onObjectTitle={stable}
      />
    );
    await screen.findByRole('heading', { name: '合成技能' });
    await user.click(screen.getByRole('button', { name: /^文件/ }));
    fireEvent.change(screen.getByRole('textbox', { name: 'SKILL.md 内容' }), {
      target: { value: `${skillText}First mount
` }
    });
    await user.click(screen.getByRole('button', { name: '保存完整快照' }));
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(1));
    first.unmount();

    render(
      <SkillDetailPage
        skillId={skillId}
        roles={[role]}
        onBack={stable}
        onChanged={stable}
        onObjectTitle={stable}
      />
    );
    await screen.findByRole('heading', { name: '合成技能' });
    await user.click(screen.getByRole('button', { name: /^文件/ }));
    const editor = screen.getByRole('textbox', { name: 'SKILL.md 内容' });
    expect(editor).toHaveValue(`${skillText}First mount
`);
    fireEvent.change(editor, { target: { value: `${skillText}Remounted later
` } });

    releaseSave?.(summary({ revision: 4 }));
    await waitFor(() => {
      expect(readDraft<SkillPackageDraft>(draftKey('skill', skillId, 'package'))?.baseRevision).toBe(4);
    });
    const draft = readDraft<SkillPackageDraft>(draftKey('skill', skillId, 'package'));
    expect(draft?.files[0]?.content).toBe(`${skillText}Remounted later
`);
    expect(screen.getByRole('textbox', { name: 'SKILL.md 内容' })).toHaveValue(
      `${skillText}Remounted later
`
    );
    await screen.findByText('未保存草稿 · 基于修订 4');

    api.saveSkillPackage.mockResolvedValueOnce(summary({ revision: 5 }));
    await user.click(screen.getByRole('button', { name: '保存完整快照' }));
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(2));
    expect(api.saveSkillPackage.mock.calls[1]?.[1]).toBe(4);
    expect(api.saveSkillPackage.mock.calls[1]?.[2].package.files[0].content).toBe(
      `${skillText}Remounted later
`
    );
    expect(readDraft(draftKey('skill', skillId, 'package'))).toBeUndefined();
  });

  it('does not write a previous mount failure over a newer remounted draft', async () => {
    const user = userEvent.setup();
    let rejectSave: ((error: unknown) => void) | undefined;
    api.saveSkillPackage.mockImplementationOnce(
      () =>
        new Promise<ResourceSummary>((_resolve, reject) => {
          rejectSave = reject;
        })
    );
    const stable = () => undefined;
    const first = render(
      <SkillDetailPage
        skillId={skillId}
        roles={[role]}
        onBack={stable}
        onChanged={stable}
        onObjectTitle={stable}
      />
    );
    await screen.findByRole('heading', { name: '合成技能' });
    await user.click(screen.getByRole('button', { name: /^文件/ }));
    fireEvent.change(screen.getByRole('textbox', { name: 'SKILL.md 内容' }), {
      target: { value: `${skillText}First failed
` }
    });
    await user.click(screen.getByRole('button', { name: '保存完整快照' }));
    await waitFor(() => expect(api.saveSkillPackage).toHaveBeenCalledTimes(1));
    first.unmount();

    render(
      <SkillDetailPage
        skillId={skillId}
        roles={[role]}
        onBack={stable}
        onChanged={stable}
        onObjectTitle={stable}
      />
    );
    await screen.findByRole('heading', { name: '合成技能' });
    await user.click(screen.getByRole('button', { name: /^文件/ }));
    fireEvent.change(screen.getByRole('textbox', { name: 'SKILL.md 内容' }), {
      target: { value: `${skillText}Remounted failed later
` }
    });

    rejectSave?.(new ApiError(503, 'resource_store_unavailable', '资源存储不可用。'));
    await waitFor(() => {
      expect(
        readDraft<SkillPackageDraft>(draftKey('skill', skillId, 'package'))?.lastError
      ).toBe('资源存储不可用。');
    });
    const draft = readDraft<SkillPackageDraft>(draftKey('skill', skillId, 'package'));
    expect(draft?.files[0]?.content).toBe(`${skillText}Remounted failed later
`);
    expect(draft?.baseRevision).toBe(3);
    expect(screen.getByRole('textbox', { name: 'SKILL.md 内容' })).toHaveValue(
      `${skillText}Remounted failed later
`
    );
  });

  it('does not let a late read for skill A overwrite skill B', async () => {
    const otherId = '33333333-3333-4333-8333-333333333333';
    const deferredA: { resolve?: (value: ResourceSummary) => void } = {};
    api.getResource.mockImplementation((id: string) => {
      if (id === skillId) {
        return new Promise<ResourceSummary>((resolve) => {
          deferredA.resolve = resolve;
        });
      }
      return Promise.resolve(summary({ resourceId: otherId, name: '另一个技能' }));
    });
    api.getSkillPackage.mockImplementation(async (id: string) =>
      id === skillId ? packageRead : packageRead
    );
    const stable = () => undefined;
    const { rerender } = render(
      <SkillDetailPage
        skillId={skillId}
        roles={[role]}
        onBack={stable}
        onChanged={stable}
        onObjectTitle={stable}
      />
    );
    rerender(
      <SkillDetailPage
        skillId={otherId}
        roles={[role]}
        onBack={stable}
        onChanged={stable}
        onObjectTitle={stable}
      />
    );
    await screen.findByRole('heading', { name: '另一个技能' });
    deferredA.resolve?.(summary());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByRole('heading', { name: '另一个技能' })).toBeVisible();
    expect(screen.queryByRole('heading', { name: '合成技能' })).not.toBeInTheDocument();
  });
});

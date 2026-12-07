// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ResourceSummary, RoleSummary, SkillPackageManifest } from '../src/features/chat/types.js';
import { clearAllDrafts, draftKey, readDraft, writeDraft } from '../src/app/objectDrafts.js';
import { ApiError } from '../src/shared/api/client.js';

const api = vi.hoisted(() => ({
  updateRole: vi.fn(),
  getResource: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, ...api }
  };
});

const { RoleResourcesPanel } = await import('../src/features/roles/resources/RoleResourcesPanel.js');

const now = '2026-11-18T00:00:00.000Z';
const roleId = '11111111-1111-4111-8111-111111111111';
const otherRoleId = '99999999-9999-4999-8999-999999999999';
const skillId = '22222222-2222-4222-8222-222222222222';
const integrationId = '33333333-3333-4333-8333-333333333333';
const latestSkillId = '44444444-4444-4444-8444-444444444444';
const roleSkillId = '55555555-5555-4555-8555-555555555555';
const otherSkillId = '66666666-6666-4666-8666-666666666666';
const archivedId = '77777777-7777-4777-8777-777777777777';
const missingId = '88888888-8888-4888-8888-888888888888';

const manifest: SkillPackageManifest = {
  format: 'workbench-skill-v1',
  root: 'SKILL.md',
  files: [{ path: 'SKILL.md', encoding: 'utf8', mediaType: 'text/markdown', size: 3, sha256: 'sha256:x' }],
  totalBytes: 3,
  packageHash: 'sha256:package'
};

function resource(
  resourceId: string,
  name: string,
  overrides: Partial<ResourceSummary> = {}
): ResourceSummary {
  return {
    resourceId,
    kind: 'skill',
    name,
    description: `${name} 说明`,
    revision: 1,
    createdAt: now,
    updatedAt: now,
    archived: false,
    ownership: { kind: 'shared' },
    configuration: {},
    package: manifest,
    missing: [],
    runnable: true,
    ...overrides
  };
}

const historical = resource(skillId, '已绑定历史 Skill', { revision: 1 });
const latest = resource(skillId, '目录最新 Skill', { revision: 2 });
const integration = resource(integrationId, '集成引用', {
  kind: 'integration',
  revision: 3,
  package: undefined,
  ownership: { kind: 'shared' }
});
const role = {
  roleId,
  name: '资源角色',
  description: '',
  instructions: '',
  revision: 4,
  createdAt: now,
  updatedAt: now,
  archived: false,
  resources: [
    { resourceId: skillId, revision: 1 },
    { resourceId: integrationId, revision: 3 }
  ],
  missing: [],
  runnable: true
} satisfies RoleSummary;

const candidates = [
  latest,
  resource(latestSkillId, '共享候选', { revision: 1 }),
  resource(roleSkillId, '当前角色候选', { revision: 1, ownership: { kind: 'role', roleId } }),
  resource(otherSkillId, '其它角色候选', { revision: 1, ownership: { kind: 'role', roleId: otherRoleId } }),
  resource(archivedId, '归档候选', { archived: true }),
  resource(missingId, '缺包候选', { package: undefined, missing: ['body'], runnable: false })
];

const credentials = [];

function renderPanel(overrides: Partial<Parameters<typeof RoleResourcesPanel>[0]> = {}) {
  const onRoleChanged = vi.fn();
  const onReloadRole = vi.fn();
  render(
    <RoleResourcesPanel
      view="skills"
      role={role}
      resources={[historical, integration, ...candidates]}
      resourcesError={null}
      onReloadResources={() => undefined}
      credentials={credentials}
      onRoleChanged={onRoleChanged}
      onReloadRole={onReloadRole}
      {...overrides}
    />
  );
  return { onRoleChanged, onReloadRole };
}

beforeEach(() => {
  clearAllDrafts();
  api.updateRole.mockReset();
  api.getResource.mockReset();
  api.getResource.mockImplementation(async (resourceId: string, revision: number) => {
    if (resourceId === skillId) {
      if (revision === 1) return historical;
      if (revision === 2) return latest;
      return resource(skillId, '并发 Skill R3', { revision: 3 });
    }
    if (resourceId === integrationId) return integration;
    if (resourceId === latestSkillId) return resource(latestSkillId, '共享候选', { revision: 1 });
    throw new ApiError(404, 'resource_not_found', '找不到这个修订。');
  });
  api.updateRole.mockImplementation(async (_roleId: string, _revision: number, draft: { resources: RoleSummary['resources'] }) => ({
    ...role,
    revision: role.revision + 1,
    resources: draft.resources
  }));
});

afterEach(() => {
  cleanup();
  clearAllDrafts();
  vi.clearAllMocks();
});

describe('role resource bindings', () => {
  it('reads bound refs by exact revision and filters candidates by ownership/archive/missing package', async () => {
    renderPanel();
    expect(await screen.findByText('已绑定历史 Skill')).toBeVisible();
    expect(api.getResource).toHaveBeenCalledWith(skillId, 1);
    expect(api.getResource).toHaveBeenCalledWith(integrationId, 3);
    expect(screen.getByText('升级到 R2')).toBeVisible();
    const user = userEvent.setup();
    await user.click(screen.getByRole('combobox', { name: '添加Skill候选' }));
    const candidates = await screen.findByRole('listbox', { name: '添加Skill候选' });
    expect(candidates).not.toHaveTextContent('目录最新 Skill');
    expect(candidates).toHaveTextContent('共享候选');
    expect(candidates).toHaveTextContent('当前角色候选');
    expect(candidates).not.toHaveTextContent('其它角色候选');
    expect(candidates).not.toHaveTextContent('归档候选');
    expect(candidates).not.toHaveTextContent('缺包候选');
    expect(api.updateRole).not.toHaveBeenCalled();
  });

  it('explains explicit role-resource saving without transport jargon', async () => {
    renderPanel();
    await screen.findByText('已绑定历史 Skill');
    expect(screen.getByText(/只在你保存时写入/)).toBeVisible();
    expect(screen.queryByText(/PATCH/)).not.toBeInTheDocument();
  });

  it('keeps a resolved other-kind ref read-only in the Skills view', async () => {
    renderPanel();
    await screen.findByText('集成引用');
    expect(screen.queryByRole('button', { name: '移除 集成引用' })).not.toBeInTheDocument();
  });

  it('keeps a resolved other-kind ref read-only in the MCP view', async () => {
    renderPanel({ view: 'mcp' });
    await screen.findByText('集成引用');
    expect(screen.queryByRole('button', { name: '移除 集成引用' })).not.toBeInTheDocument();
  });

  it('saves the selected refs only through the role PATCH and preserves the other-kind ref', async () => {
    const user = userEvent.setup();
    const { onRoleChanged } = renderPanel();
    await screen.findByText('已绑定历史 Skill');
    await user.click(screen.getByRole('button', { name: '升级到 R2' }));
    await user.click(screen.getByRole('button', { name: '保存资源绑定' }));
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(1));
    const [calledRole, revision, draft] = api.updateRole.mock.calls[0]!;
    expect(calledRole).toBe(roleId);
    expect(revision).toBe(4);
    expect(draft).toEqual({
      resources: [
        { resourceId: skillId, revision: 2 },
        { resourceId: integrationId, revision: 3 }
      ]
    });
    expect(onRoleChanged).toHaveBeenCalledWith(
      expect.objectContaining({ resources: draft.resources, revision: 5 })
    );
    expect(readDraft(draftKey('role', roleId, 'resources'))).toBeUndefined();
  });

  it('keeps the draft and selection when the role PATCH conflicts, then asks for an explicit reload', async () => {
    const user = userEvent.setup();
    api.updateRole.mockRejectedValueOnce(
      new ApiError(409, 'revision_conflict', '角色修订冲突', { currentRevision: 5 })
    );
    const { onReloadRole } = renderPanel();
    await screen.findByText('已绑定历史 Skill');
    await user.click(screen.getByRole('button', { name: '升级到 R2' }));
    await user.click(screen.getByRole('button', { name: '保存资源绑定' }));
    expect(await screen.findByText('角色修订冲突')).toBeVisible();
    expect(screen.getByRole('button', { name: '读取最新角色' })).toBeVisible();
    expect(readDraft<{ refs: RoleSummary['resources']; dirty: boolean }>(draftKey('role', roleId, 'resources'))).toMatchObject({
      refs: [
        { resourceId: skillId, revision: 2 },
        { resourceId: integrationId, revision: 3 }
      ],
      dirty: true
    });
    await user.click(screen.getByRole('button', { name: '读取最新角色' }));
    expect(onReloadRole).toHaveBeenCalled();
  });

  it('merges an explicit latest read into a 409 draft and preserves new unrelated bindings', async () => {
    const user = userEvent.setup();
    api.updateRole.mockRejectedValueOnce(
      new ApiError(409, 'revision_conflict', '角色修订冲突', { currentRevision: 5 })
    );
    const latestRole = {
      ...role,
      revision: 5,
      resources: [
        { resourceId: skillId, revision: 1 },
        { resourceId: integrationId, revision: 3 },
        { resourceId: latestSkillId, revision: 1 }
      ]
    };
    const onReloadRole = vi.fn(async () => latestRole);
    renderPanel({ onReloadRole });
    await screen.findByText('已绑定历史 Skill');
    await user.click(screen.getByRole('button', { name: '升级到 R2' }));
    await user.click(screen.getByRole('button', { name: '保存资源绑定' }));
    expect(await screen.findByText('角色修订冲突')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '读取最新角色' }));
    await screen.findByText('已核对最新角色修订 5；未触碰的绑定保留最新事实。');
    expect(api.updateRole).toHaveBeenCalledTimes(1);
    const draft = readDraft<{ refs: RoleSummary['resources']; baseRefs: RoleSummary['resources']; baseRevision: number }>(
      draftKey('role', roleId, 'resources')
    );
    expect(draft?.baseRevision).toBe(5);
    expect(draft?.refs).toEqual([
      { resourceId: skillId, revision: 2 },
      { resourceId: integrationId, revision: 3 },
      { resourceId: latestSkillId, revision: 1 }
    ]);
    expect(draft?.baseRefs).toEqual(latestRole.resources);
    await user.click(screen.getByRole('button', { name: '保存资源绑定' }));
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(2));
    expect(api.updateRole.mock.calls[1]?.[1]).toBe(5);
    expect(api.updateRole.mock.calls[1]?.[2]).toEqual({
      resources: [
        { resourceId: skillId, revision: 2 },
        { resourceId: integrationId, revision: 3 },
        { resourceId: latestSkillId, revision: 1 }
      ]
    });
  });

  it('keeps a same-id conflict visible, pauses save, and adopts latest only on explicit action', async () => {
    const user = userEvent.setup();
    api.updateRole.mockRejectedValueOnce(
      new ApiError(409, 'revision_conflict', '角色修订冲突', { currentRevision: 5 })
    );
    const latestRole = {
      ...role,
      revision: 5,
      resources: [
        { resourceId: skillId, revision: 3 },
        { resourceId: integrationId, revision: 3 },
        { resourceId: latestSkillId, revision: 1 }
      ]
    };
    const onReloadRole = vi.fn(async () => latestRole);
    renderPanel({ onReloadRole });
    await screen.findByText('已绑定历史 Skill');
    await user.click(screen.getByRole('button', { name: '升级到 R2' }));
    await user.click(screen.getByRole('button', { name: '保存资源绑定' }));
    await screen.findByText('角色修订冲突');
    await user.click(screen.getByRole('button', { name: '读取最新角色' }));
    expect(await screen.findByText(/资源冲突：/)).toBeVisible();
    expect(screen.getByRole('button', { name: '保存资源绑定' })).toBeDisabled();
    expect(api.updateRole).toHaveBeenCalledTimes(1);
    const draft = readDraft<{ refs: RoleSummary['resources']; conflicts: readonly unknown[]; baseRevision: number }>(
      draftKey('role', roleId, 'resources')
    );
    expect(draft?.baseRevision).toBe(5);
    expect(draft?.conflicts.length).toBeGreaterThan(0);
    expect(draft?.refs.find((ref) => ref.resourceId === skillId)?.revision).toBe(2);
    await user.click(screen.getByRole('button', { name: '放弃冲突项并采用最新' }));
    expect(screen.getByRole('button', { name: '保存资源绑定' })).toBeDisabled();
    expect(api.updateRole).toHaveBeenCalledTimes(1);
  });

  it('keeps a stored draft base revision when the role summary is newer without an explicit check', async () => {
    const user = userEvent.setup();
    writeDraft(draftKey('role', roleId, 'resources'), {
      refs: [
        { resourceId: skillId, revision: 2 },
        { resourceId: integrationId, revision: 3 }
      ],
      dirty: true,
      baseRefs: [
        { resourceId: skillId, revision: 1 },
        { resourceId: integrationId, revision: 3 }
      ],
      baseRevision: 4,
      conflicts: []
    });
    api.updateRole.mockResolvedValueOnce({
      ...role,
      revision: 5,
      resources: [
        { resourceId: skillId, revision: 2 },
        { resourceId: integrationId, revision: 3 }
      ]
    });
    renderPanel({
      role: { ...role, revision: 5, resources: [{ resourceId: skillId, revision: 2 }, { resourceId: integrationId, revision: 3 }, { resourceId: latestSkillId, revision: 1 }] }
    });
    await screen.findByText('目录最新 Skill');
    await user.click(screen.getByRole('button', { name: '保存资源绑定' }));
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(1));
    expect(api.updateRole.mock.calls[0]?.[1]).toBe(4);
  });

  it('does not let a remounted prior ACK overwrite a newer resource selection draft', async () => {
    const user = userEvent.setup();
    let resolveUpdate: ((value: RoleSummary) => void) | undefined;
    api.updateRole.mockImplementationOnce(
      () =>
        new Promise<RoleSummary>((resolve) => {
          resolveUpdate = resolve;
        })
    );
    const first = render(
      <RoleResourcesPanel
        view="skills"
        role={role}
        resources={[historical, integration, ...candidates]}
        resourcesError={null}
        credentials={[]}
        onRoleChanged={() => undefined}
        onReloadRole={() => undefined}
      />
    );
    await screen.findByText('已绑定历史 Skill');
    await user.click(screen.getByRole('button', { name: '升级到 R2' }));
    await user.click(screen.getByRole('button', { name: '保存资源绑定' }));
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(1));
    first.unmount();

    render(
      <RoleResourcesPanel
        view="skills"
        role={role}
        resources={[historical, integration, ...candidates]}
        resourcesError={null}
        credentials={[]}
        onRoleChanged={() => undefined}
        onReloadRole={() => undefined}
      />
    );
    await screen.findByText('目录最新 Skill');
    await user.click(screen.getByRole('combobox', { name: '添加Skill候选' }));
    await user.click(screen.getByRole('option', { name: /^共享候选/ }));
    await user.click(screen.getByRole('button', { name: '添加绑定' }));
    await waitFor(() => {
      expect(readDraft<{ refs: RoleSummary['resources'] }>(draftKey('role', roleId, 'resources'))?.refs).toEqual([
        { resourceId: skillId, revision: 2 },
        { resourceId: integrationId, revision: 3 },
        { resourceId: latestSkillId, revision: 1 }
      ]);
    });
    resolveUpdate?.({
      ...role,
      revision: 5,
      resources: [
        { resourceId: skillId, revision: 2 },
        { resourceId: integrationId, revision: 3 }
      ]
    });
    await waitFor(() => {
      expect(readDraft<{ refs: RoleSummary['resources'] }>(draftKey('role', roleId, 'resources'))?.refs).toEqual([
        { resourceId: skillId, revision: 2 },
        { resourceId: integrationId, revision: 3 },
        { resourceId: latestSkillId, revision: 1 }
      ]);
    });
  });

  it('does not let a late bound-resource read from another role overwrite the current role', async () => {
    const otherRole = {
      ...role,
      roleId: otherRoleId,
      name: '另一角色',
      resources: [{ resourceId: latestSkillId, revision: 1 }]
    };
    const otherBound = resource(latestSkillId, 'B 角色绑定', { revision: 1 });
    let release!: (value: ResourceSummary) => void;
    api.getResource.mockImplementation((id: string) => {
      if (id === skillId) {
        return new Promise<ResourceSummary>((resolve) => {
          release = resolve;
        });
      }
      if (id === latestSkillId) return Promise.resolve(otherBound);
      return Promise.resolve(integration);
    });
    const { rerender } = render(
      <RoleResourcesPanel
        view="skills"
        role={role}
        resources={[historical, integration]}
        resourcesError={null}
        credentials={[]}
        onRoleChanged={() => undefined}
        onReloadRole={() => undefined}
      />
    );
    expect(api.getResource).toHaveBeenCalledWith(skillId, 1);
    rerender(
      <RoleResourcesPanel
        view="skills"
        role={otherRole}
        resources={[historical, otherBound, integration]}
        resourcesError={null}
        credentials={[]}
        onRoleChanged={() => undefined}
        onReloadRole={() => undefined}
      />
    );
    expect(await screen.findByText('B 角色绑定')).toBeVisible();
    release(historical);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText('已绑定历史 Skill')).not.toBeInTheDocument();
  });
});

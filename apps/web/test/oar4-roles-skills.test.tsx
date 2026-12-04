// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ResourceSummary,
  RoleSummary,
  SkillPackageRead
} from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  getRole: vi.fn(),
  listInputs: vi.fn(),
  getResource: vi.fn(),
  getSkillPackage: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      getRole: api.getRole,
      listInputs: api.listInputs,
      getResource: api.getResource,
      getSkillPackage: api.getSkillPackage
    }
  };
});

const { RoleDetailPage } = await import('../src/features/roles/RoleDetailPage.js');
const { SkillDetailPage } = await import('../src/features/skills/SkillDetailPage.js');

const role: RoleSummary = {
  roleId: 'role-oar4-r2',
  name: '工作队列测试角色',
  description: '用于核验工作队列与审批入口切换',
  instructions: '保持最小改动。',
  revision: 1,
  createdAt: '2026-12-04T00:00:00.000Z',
  updatedAt: '2026-12-04T00:00:00.000Z',
  archived: false,
  resources: [],
  missing: [],
  runnable: true
};

const skillResource: ResourceSummary = {
  resourceId: 'skill-oar4-r2',
  kind: 'skill',
  name: 'long-prefix-skill',
  description: '验证技能包文件树长同前缀目录与文件名无截断',
  revision: 2,
  createdAt: '2026-12-04T00:00:00.000Z',
  updatedAt: '2026-12-04T00:00:00.000Z',
  archived: false,
  ownership: { kind: 'shared' },
  configuration: {},
  package: {
    format: 'workbench-skill-v1',
    root: 'SKILL.md',
    files: [
      {
        path: 'SKILL.md',
        encoding: 'utf8',
        mediaType: 'text/markdown',
        size: 64,
        sha256: 'a'.repeat(64)
      },
      {
        path: 'references/shared-enterprise-architecture-guidelines-v2-alpha/checklist-detail-alpha.md',
        encoding: 'utf8',
        mediaType: 'text/markdown',
        size: 40,
        sha256: 'b'.repeat(64)
      },
      {
        path: 'references/shared-enterprise-architecture-guidelines-v2-beta/checklist-detail-beta.md',
        encoding: 'utf8',
        mediaType: 'text/markdown',
        size: 40,
        sha256: 'c'.repeat(64)
      }
    ],
    totalBytes: 144,
    packageHash: 'd'.repeat(64)
  },
  missing: [],
  runnable: true
};

const skillPackage: SkillPackageRead = {
  manifest: skillResource.package as SkillPackageRead['manifest'],
  files: [
    { path: 'SKILL.md', encoding: 'utf8', content: '---\nname: long-prefix-skill\ndescription: test\n---\n' },
    {
      path: 'references/shared-enterprise-architecture-guidelines-v2-alpha/checklist-detail-alpha.md',
      encoding: 'utf8',
      content: '# Alpha\n'
    },
    {
      path: 'references/shared-enterprise-architecture-guidelines-v2-beta/checklist-detail-beta.md',
      encoding: 'utf8',
      content: '# Beta\n'
    }
  ]
};

beforeEach(() => {
  api.getRole.mockResolvedValue(role);
  api.listInputs.mockResolvedValue([]);
  api.getResource.mockResolvedValue(skillResource);
  api.getSkillPackage.mockResolvedValue(skillPackage);
  window.history.replaceState({}, '', `/roles/${role.roleId}`);
});

afterEach(() => {
  cleanup();
  window.history.replaceState({}, '', '/');
  vi.clearAllMocks();
});

describe('OAR-4 R2 RoleDetailPage work toggle & SkillDetailPage directory path titles', () => {
  it('provides flat 概览 / 工作队列 tabs in RoleDetailPage and syncs ?view=work (OAR4-R1-07)', async () => {
    const user = userEvent.setup();
    render(
      <RoleDetailPage
        roleId={role.roleId}
        configs={[]}
        roles={[role]}
        runtimes={[]}
        credentials={[]}
        resources={[]}
        resourcesError={null}
        chats={[]}
        onBack={() => undefined}
        onOpenChat={() => undefined}
        onChatWithRole={() => undefined}
        onRoleChanged={() => undefined}
        onObjectTitle={() => undefined}
      />
    );

    expect(await screen.findByRole('heading', { name: '最近对话' })).toBeVisible();
    const overviewBtn = screen.getByRole('button', { name: '概览' });
    const workBtn = screen.getByRole('button', { name: '工作队列' });
    expect(overviewBtn).toHaveAttribute('aria-current', 'page');
    expect(workBtn).not.toHaveAttribute('aria-current');

    await user.click(workBtn);
    await waitFor(() => expect(screen.getByLabelText('搜索角色工作')).toBeVisible());
    expect(window.location.search).toBe('?view=work');
    expect(workBtn).toHaveAttribute('aria-current', 'page');

    await user.click(overviewBtn);
    await waitFor(() => expect(screen.getByRole('heading', { name: '最近对话' })).toBeVisible());
    expect(window.location.search).toBe('');
  });

  it('sets full relative path title on directory nodes in SkillDetailPage package tree (OAR4-R1-09)', async () => {
    const user = userEvent.setup();
    window.history.replaceState({}, '', `/skills/${skillResource.resourceId}`);
    render(
      <SkillDetailPage
        skillId={skillResource.resourceId}
        roles={[role]}
        onBack={() => undefined}
        onChanged={() => undefined}
        onObjectTitle={() => undefined}
      />
    );

    const filesTab = await screen.findByRole('button', { name: /^文件/ });
    await user.click(filesTab);

    const alphaDirButton = await screen.findByRole('button', {
      name: 'shared-enterprise-architecture-guidelines-v2-alpha'
    });
    const betaDirButton = screen.getByRole('button', {
      name: 'shared-enterprise-architecture-guidelines-v2-beta'
    });
    expect(alphaDirButton).toHaveAttribute(
      'title',
      'references/shared-enterprise-architecture-guidelines-v2-alpha'
    );
    expect(betaDirButton).toHaveAttribute(
      'title',
      'references/shared-enterprise-architecture-guidelines-v2-beta'
    );
  });
});

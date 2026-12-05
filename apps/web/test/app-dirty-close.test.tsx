// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RoleSummary } from '../src/features/chat/types.js';
import { serializeObjectTabs } from '../src/app/workspaceObjectTabs.js';
import { clearAllDrafts, hasObjectDrafts, writeDraft } from '../src/app/objectDrafts.js';

const api = vi.hoisted(() => ({
  listChats: vi.fn(),
  listRoles: vi.fn(),
  listRuntimeConfigs: vi.fn(),
  listRuntimes: vi.fn(),
  listCredentials: vi.fn(),
  listResources: vi.fn(),
  getRole: vi.fn(),
  resolveRole: vi.fn(),
  getResource: vi.fn(),
  getSkillPackage: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, ...api }
  };
});

const { App } = await import('../src/App.js');

const role: RoleSummary = {
  roleId: '11111111-1111-4111-8111-111111111111',
  name: '样例角色',
  description: '用于关闭确认',
  instructions: '',
  revision: 1,
  createdAt: '2026-11-18T00:00:00.000Z',
  updatedAt: '2026-11-18T00:00:00.000Z',
  archived: false,
  resources: [],
  missing: [],
  runnable: true
};

beforeEach(() => {
  clearAllDrafts();
  window.sessionStorage.clear();
  window.history.replaceState({}, '', `/roles/${role.roleId}`);
  window.sessionStorage.setItem(
    'workbench.workspace-tabs.v2',
    serializeObjectTabs({
      tabs: [{ kind: 'role', id: role.roleId, title: '样例角色' }],
      activeKey: `role:${role.roleId}`
    })
  );
  writeDraft(`role:${role.roleId}:settings`, {
    name: '未保存草稿',
    description: '',
    configSelection: '',
    modelOverride: false,
    providerId: '',
    modelId: '',
    variant: '',
    thinkingOverride: false,
    thinkingVariant: '',
    dirty: ['name']
  });
  api.listChats.mockResolvedValue([]);
  api.listRoles.mockResolvedValue([role]);
  api.listRuntimeConfigs.mockResolvedValue([]);
  api.listRuntimes.mockResolvedValue([]);
  api.listCredentials.mockResolvedValue([]);
  api.listResources.mockResolvedValue([]);
  api.getResource.mockReset();
  api.getSkillPackage.mockReset();
  api.getRole.mockResolvedValue(role);
  api.resolveRole.mockResolvedValue({
    role: { roleId: role.roleId, revision: 1 },
    scopeId: role.roleId,
    settings: {},
    fieldSources: {},
    runnable: false,
    missing: ['model']
  });
});

afterEach(() => {
  cleanup();
  clearAllDrafts();
  window.sessionStorage.clear();
  window.history.replaceState({}, '', '/');
  vi.clearAllMocks();
});

describe('dirty object tab close', () => {
  it('offers keep/discard/cancel and only discards the draft on the explicit discard action', async () => {
    const user = userEvent.setup();
    window.history.replaceState({}, '', '/chats');
    render(<App />);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '关闭 样例角色' })).toBeInTheDocument()
    );
    await user.click(screen.getByRole('button', { name: '关闭 样例角色' }));
    const dialog = await screen.findByRole('dialog', { name: '有未保存修改' });
    expect(dialog).toBeVisible();
    await user.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(hasObjectDrafts('role', role.roleId)).toBe(true);

    await user.click(screen.getByRole('button', { name: '关闭 样例角色' }));
    await user.click(await screen.findByRole('button', { name: '放弃并关闭' }));
    expect(hasObjectDrafts('role', role.roleId)).toBe(false);
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: '关闭 样例角色' })).not.toBeInTheDocument()
    );
    expect(window.location.pathname).toBe('/chats');
  });

  it('offers keep/discard for a Skill package draft and returns to the Skills directory', async () => {
    const user = userEvent.setup();
    const skillId = '99999999-9999-4999-8999-999999999999';
    const skill = {
      resourceId: skillId,
      kind: 'skill' as const,
      name: '合成技能',
      description: '关闭确认用',
      revision: 1,
      createdAt: '2026-11-18T00:00:00.000Z',
      updatedAt: '2026-11-18T00:00:00.000Z',
      archived: false,
      ownership: { kind: 'shared' as const },
      configuration: {},
      package: {
        format: 'workbench-skill-v1' as const,
        root: 'SKILL.md' as const,
        files: [
          {
            path: 'SKILL.md',
            encoding: 'utf8' as const,
            mediaType: 'text/markdown',
            size: 5,
            sha256: 'sha256:root'
          }
        ],
        totalBytes: 5,
        packageHash: 'sha256:package'
      },
      missing: [],
      runnable: true
    };
    window.history.replaceState({}, '', '/chats');
    window.sessionStorage.setItem(
      'workbench.workspace-tabs.v2',
      serializeObjectTabs({
        tabs: [{ kind: 'skill', id: skillId, title: '合成技能' }],
        activeKey: `skill:${skillId}`
      })
    );
    api.listResources.mockResolvedValue([skill]);
    api.getResource.mockResolvedValue(skill);
    api.getSkillPackage.mockResolvedValue({
      manifest: skill.package,
      files: [{ path: 'SKILL.md', encoding: 'utf8', content: 'draft' }]
    });
    writeDraft(`skill:${skillId}:package`, {
      files: [
        {
          path: 'SKILL.md',
          encoding: 'utf8',
          content: 'draft',
          size: 5,
          editable: true
        }
      ],
      activePath: 'SKILL.md',
      baseRevision: 1,
      dirty: true
    });

    render(<App />);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '关闭 合成技能' })).toBeInTheDocument()
    );
    await user.click(screen.getByRole('button', { name: '关闭 合成技能' }));
    await screen.findByRole('dialog', { name: '有未保存修改' });
    await user.click(screen.getByRole('button', { name: '取消' }));
    expect(hasObjectDrafts('skill', skillId)).toBe(true);

    await user.click(screen.getByRole('button', { name: '关闭 合成技能' }));
    await user.click(await screen.findByRole('button', { name: '放弃并关闭' }));
    expect(hasObjectDrafts('skill', skillId)).toBe(false);
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: '关闭 合成技能' })).not.toBeInTheDocument()
    );
    expect(window.location.pathname).toBe('/chats');
  });

});

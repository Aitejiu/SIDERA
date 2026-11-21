// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RoleSummary } from '../src/features/chat/types.js';
import { clearAllDrafts, draftKey, readDraft } from '../src/app/objectDrafts.js';
import { clearAllObjectSaves } from '../src/app/objectSave.js';

const api = vi.hoisted(() => ({
  updateRole: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, updateRole: api.updateRole }
  };
});

const { RoleCapabilities } = await import('../src/features/roles/RoleCapabilities.js');

const role: RoleSummary = {
  roleId: '11111111-1111-4111-8111-111111111111',
  name: '指令角色',
  description: '',
  instructions: '# 原始指令\n\n第一段',
  revision: 1,
  createdAt: '2026-11-18T00:00:00.000Z',
  updatedAt: '2026-11-18T00:00:00.000Z',
  archived: false,
  resources: [],
  missing: [],
  runnable: true
};

afterEach(() => {
  cleanup();
  clearAllDrafts();
  clearAllObjectSaves();
  vi.clearAllMocks();
});

beforeEach(() => {
  api.updateRole.mockResolvedValue({ ...role, instructions: '# 新指令\n\n第二段', revision: 2 });
});

describe('role instructions', () => {
  it('renders the single instructions field and preview, then saves only instructions explicitly', async () => {
    const user = userEvent.setup();
    const onChanged = vi.fn();
    render(
      <RoleCapabilities
        role={role}
        resources={[]}
        resourcesError={null}
        onChanged={onChanged}
        onReload={() => undefined}
      />
    );
    await user.click(screen.getByRole('button', { name: '预览' }));
    expect(screen.getByRole('heading', { name: '原始指令' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '编辑' }));
    const editor = screen.getByLabelText('角色指令');
    await user.clear(editor);
    await user.type(editor, '# 新指令\n\n第二段');
    expect(screen.getByText(/10 \/ 100,000 字符/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: '预览' }));
    expect(screen.getByRole('heading', { name: '新指令' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '保存指令' }));
    await waitFor(() =>
      expect(api.updateRole).toHaveBeenCalledWith(role.roleId, 1, {
        instructions: '# 新指令\n\n第二段'
      })
    );
    expect(onChanged).toHaveBeenCalledWith(
      expect.objectContaining({ revision: 2, instructions: '# 新指令\n\n第二段' })
    );
    expect(screen.getByText('已保存修订 2。')).toBeVisible();
  });

  it('preserves a later edit and its draft when an older instance settles after remount', async () => {
    const user = userEvent.setup();
    let resolveUpdate: (value: RoleSummary) => void = () => undefined;
    api.updateRole.mockImplementation(() => new Promise<RoleSummary>((resolve) => {
      resolveUpdate = resolve;
    }));
    const first = render(
      <RoleCapabilities
        role={role}
        resources={[]}
        resourcesError={null}
        onChanged={() => undefined}
        onReload={() => undefined}
      />
    );
    const editor = screen.getByLabelText('角色指令');
    await user.clear(editor);
    await user.type(editor, '提交稿');
    await user.click(screen.getByRole('button', { name: '保存指令' }));
    expect(screen.getByRole('button', { name: '正在保存…' })).toBeDisabled();
    first.unmount();

    render(
      <RoleCapabilities
        role={role}
        resources={[]}
        resourcesError={null}
        onChanged={() => undefined}
        onReload={() => undefined}
      />
    );
    const remounted = screen.getByLabelText('角色指令');
    expect(remounted).toHaveValue('提交稿');
    await user.clear(remounted);
    await user.type(remounted, '之后的编辑');
    await act(async () => {
      resolveUpdate({ ...role, instructions: '提交稿', revision: 2 });
    });
    expect(screen.getByLabelText('角色指令')).toHaveValue('之后的编辑');
    expect(readDraft<{ instructions: string; dirty: boolean }>(draftKey('role', role.roleId, 'capabilities'))).toMatchObject({
      instructions: '之后的编辑',
      dirty: true
    });
    expect(screen.getByRole('button', { name: '保存指令' })).toBeEnabled();
  });

  it('keeps an edit back to the original value when the earlier save settles', async () => {
    const user = userEvent.setup();
    let resolveUpdate: (value: RoleSummary) => void = () => undefined;
    api.updateRole.mockImplementation(() => new Promise<RoleSummary>((resolve) => {
      resolveUpdate = resolve;
    }));
    render(
      <RoleCapabilities
        role={role}
        resources={[]}
        resourcesError={null}
        onChanged={() => undefined}
        onReload={() => undefined}
      />
    );
    const editor = screen.getByLabelText('角色指令');
    await user.clear(editor);
    await user.type(editor, '提交稿');
    await user.click(screen.getByRole('button', { name: '保存指令' }));
    await user.clear(editor);
    await user.type(editor, '# 原始指令\n\n第一段');
    await act(async () => {
      resolveUpdate({ ...role, instructions: '提交稿', revision: 2 });
    });
    expect(screen.getByLabelText('角色指令')).toHaveValue('# 原始指令\n\n第一段');
    expect(readDraft<{ instructions: string; dirty: boolean }>(draftKey('role', role.roleId, 'capabilities'))).toMatchObject({
      instructions: '# 原始指令\n\n第一段',
      dirty: true
    });
    expect(screen.getByRole('button', { name: '保存指令' })).toBeEnabled();
  });

  it('keeps existing bindings removable while explaining unsupported adapter resources', async () => {
    const user = userEvent.setup();
    render(
      <RoleCapabilities
        role={{ ...role, resources: [{ resourceId: '22222222-2222-4222-8222-222222222222', revision: 1 }] }}
        resources={[]}
        resourcesError={null}
        onChanged={() => undefined}
        onReload={() => undefined}
        resourcesUnavailableReason="codex 适配器未实现 Skill、MCP 或记忆资源绑定。"
      />
    );
    await user.click(screen.getByRole('button', { name: /Skills/ }));
    expect(screen.getByText(/codex 适配器未实现/)).toBeVisible();
    expect(screen.queryByRole('combobox', { name: '添加Skill候选' })).not.toBeInTheDocument();
    expect(screen.getByText(/保留其它\/未解析引用/)).toBeVisible();
  });

  it('offers B2 Skill binding controls instead of the old read-only W08 note', async () => {
    const user = userEvent.setup();
    render(
      <RoleCapabilities
        role={role}
        resources={[]}
        resourcesError={null}
        onChanged={() => undefined}
        onReload={() => undefined}
      />
    );
    await user.click(screen.getByRole('button', { name: /Skills/ }));
    expect(screen.getByText('还没有绑定 Skill。')).toBeVisible();
    expect(screen.getByRole('combobox', { name: '添加Skill候选' })).toBeVisible();
    expect(screen.getByRole('button', { name: '保存资源绑定' })).toBeDisabled();
    expect(screen.queryByText(/编辑、安装与交付留在 W08/)).not.toBeInTheDocument();
  });
});

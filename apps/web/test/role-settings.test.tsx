// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RoleSummary, RuntimeConfigSummary } from '../src/features/chat/types.js';
import { ApiError } from '../src/shared/api/client.js';
import { clearAllDrafts, draftKey, readDraft } from '../src/app/objectDrafts.js';
import { clearAllObjectSaves } from '../src/app/objectSave.js';

const api = vi.hoisted(() => ({
  resolveRole: vi.fn(),
  updateRole: vi.fn(),
  getRole: vi.fn(),
  inspectModel: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      resolveRole: api.resolveRole,
      updateRole: api.updateRole,
      getRole: api.getRole,
      inspectModel: api.inspectModel
    }
  };
});

const { RoleSettings } = await import('../src/features/roles/RoleSettings.js');

const model = { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', variant: 'max' };

function role(overrides: Partial<RoleSummary> = {}): RoleSummary {
  return {
    roleId: '11111111-1111-4111-8111-111111111111',
    name: '样例角色',
    description: '角色说明',
    instructions: '原始指令',
    revision: 1,
    createdAt: '2026-11-18T00:00:00.000Z',
    updatedAt: '2026-11-18T00:00:00.000Z',
    archived: false,
    resources: [],
    missing: [],
    runnable: true,
    ...overrides
  };
}

function config(id: string, name: string): RuntimeConfigSummary {
  return {
    runtimeConfigId: id,
    name,
    description: '',
    revision: 1,
    createdAt: '2026-11-18T00:00:00.000Z',
    updatedAt: '2026-11-18T00:00:00.000Z',
    archived: false,
    credentialIds: [],
    missing: [],
    runnable: true
  };
}

const configs = [
  config('22222222-2222-4222-8222-222222222222', '配置一'),
  config('33333333-3333-4333-8333-333333333333', '配置二')
];

afterEach(() => {
  cleanup();
  clearAllDrafts();
  clearAllObjectSaves();
  vi.clearAllMocks();
});

beforeEach(() => {
  api.resolveRole.mockResolvedValue({
    role: { roleId: '11111111-1111-4111-8111-111111111111', revision: 1 },
    scopeId: '11111111-1111-4111-8111-111111111111',
    settings: { model },
    fieldSources: { model: 'role', thinking: 'runtime-config' },
    runnable: true,
    missing: []
  });
});

describe('role settings field independence', () => {
  it('submits only the changed runtimeConfigId so other fields are preserved by omission', async () => {
    const user = userEvent.setup();
    const current = role();
    api.updateRole.mockResolvedValue({
      ...current,
      runtimeConfigId: configs[1]!.runtimeConfigId,
      revision: 2
    });
    render(
      <RoleSettings
        role={current}
        configs={configs}
        runtimes={[]}
        credentials={[]}
        onChanged={() => undefined}
      />
    );
    await waitFor(() => expect(api.resolveRole).toHaveBeenCalled());
    await user.click(screen.getByLabelText('角色运行配置'));
    await user.click(screen.getByRole('option', { name: /^配置二/ }));
    expect(screen.getByText(/未保存字段：运行配置/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));
    await waitFor(() =>
      expect(api.updateRole).toHaveBeenCalledWith(current.roleId, 1, {
        runtimeConfigId: configs[1]!.runtimeConfigId
      })
    );
    const patch = api.updateRole.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(patch).not.toHaveProperty('name');
    expect(patch).not.toHaveProperty('model');
    expect(screen.getByText('已保存修订 2。')).toBeVisible();
  });

  it('clears an existing model override with an explicit null instead of sending a replacement model', async () => {
    const user = userEvent.setup();
    const current = role({ model });
    api.updateRole.mockResolvedValue({ ...current, model: undefined, revision: 2 });
    render(
      <RoleSettings
        role={current}
        configs={configs}
        runtimes={[]}
        credentials={[]}
        onChanged={() => undefined}
      />
    );
    await waitFor(() => expect(api.resolveRole).toHaveBeenCalled());
    await user.click(screen.getByRole('checkbox', { name: /显式覆盖模型/ }));
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));
    await waitFor(() =>
      expect(api.updateRole).toHaveBeenCalledWith(current.roleId, 1, { model: null })
    );
  });

  it('keeps non-secret draft inputs after a 409 and can re-read the current revision without discarding them', async () => {
    const user = userEvent.setup();
    const current = role();
    api.updateRole.mockRejectedValue(
      new ApiError(409, 'revision_conflict', '角色已被另一个操作修改。', {
        kind: 'Role',
        id: current.roleId,
        expectedRevision: 1,
        currentRevision: 3
      })
    );
    api.getRole.mockResolvedValue(role({ name: '服务端当前名称', revision: 3 }));
    render(
      <RoleSettings
        role={current}
        configs={configs}
        runtimes={[]}
        credentials={[]}
        onChanged={() => undefined}
      />
    );
    await waitFor(() => expect(api.resolveRole).toHaveBeenCalled());
    const name = screen.getByDisplayValue('样例角色');
    await user.clear(name);
    await user.type(name, '未保存的新名称');
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('角色已被另一个操作修改');
    expect(screen.getByDisplayValue('未保存的新名称')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '重新读取当前修订' }));
    await waitFor(() => expect(api.getRole).toHaveBeenCalledWith(current.roleId));
    expect(await screen.findByText(/你的未保存输入仍保留/)).toBeVisible();
    expect(screen.getByDisplayValue('未保存的新名称')).toBeVisible();
  });

  it('preserves the remounted instance draft and busy ownership after the old instance settles', async () => {
    const user = userEvent.setup();
    const current = role();
    let resolveUpdate: (value: RoleSummary) => void = () => undefined;
    api.updateRole.mockImplementation(() => new Promise<RoleSummary>((resolve) => {
      resolveUpdate = resolve;
    }));
    const first = render(
      <RoleSettings
        role={current}
        configs={configs}
        runtimes={[]}
        credentials={[]}
        onChanged={() => undefined}
      />
    );
    await waitFor(() => expect(api.resolveRole).toHaveBeenCalled());
    const name = screen.getByLabelText('名称');
    await user.clear(name);
    await user.type(name, '提交时的名称');
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));
    expect(screen.getByRole('button', { name: '正在保存…' })).toBeDisabled();
    first.unmount();

    const second = render(
      <RoleSettings
        role={current}
        configs={configs}
        runtimes={[]}
        credentials={[]}
        onChanged={() => undefined}
      />
    );
    expect(screen.getByLabelText('名称')).toHaveValue('提交时的名称');
    expect(screen.getByRole('button', { name: '正在保存…' })).toBeDisabled();
    const description = screen.getByLabelText('说明');
    await user.clear(description);
    await user.type(description, '后来编辑的说明');
    await act(async () => {
      resolveUpdate({ ...current, name: '提交时的名称', revision: 2 });
    });
    expect(screen.getByLabelText('名称')).toHaveValue('提交时的名称');
    expect(screen.getByLabelText('说明')).toHaveValue('后来编辑的说明');
    expect(screen.getByText(/未保存字段：.*说明/)).toBeVisible();
    expect(screen.getByRole('button', { name: '保存角色设置' })).toBeEnabled();
    const draft = readDraft<{ dirty: string[]; description: string }>(
      draftKey('role', current.roleId, 'settings')
    );
    expect(draft?.description).toBe('后来编辑的说明');
    expect(draft?.dirty).toContain('description');

    second.rerender(
      <RoleSettings
        role={{ ...current, name: '提交时的名称', revision: 2 }}
        configs={configs}
        runtimes={[]}
        credentials={[]}
        onChanged={() => undefined}
      />
    );
    api.updateRole.mockResolvedValue({
      ...current,
      name: '提交时的名称',
      description: '后来编辑的说明',
      revision: 3
    });
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));
    await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(2));
    expect(api.updateRole.mock.calls[1]?.[1]).toBe(2);
  });

  it('does not let a late submit ACK overwrite an edit made after the submission snapshot', async () => {
    const user = userEvent.setup();
    const current = role();
    let resolveUpdate: (value: RoleSummary) => void = () => undefined;
    api.updateRole.mockImplementation(
      () => new Promise<RoleSummary>((resolve) => {
        resolveUpdate = resolve;
      })
    );
    render(
      <RoleSettings
        role={current}
        configs={configs}
        runtimes={[]}
        credentials={[]}
        onChanged={() => undefined}
      />
    );
    await waitFor(() => expect(api.resolveRole).toHaveBeenCalled());
    const name = screen.getByDisplayValue('样例角色');
    await user.clear(name);
    await user.type(name, '提交时的名称');
    const description = screen.getByDisplayValue('角色说明');
    await user.click(screen.getByRole('button', { name: '保存角色设置' }));
    await user.clear(description);
    await user.type(description, '提交之后的说明编辑');
    await act(async () => {
      resolveUpdate({ ...current, name: '提交时的名称', revision: 2 });
    });
    expect(await screen.findByText(/你之后的编辑仍保留/)).toBeVisible();
    expect(screen.getByDisplayValue('提交之后的说明编辑')).toBeVisible();
    expect(screen.getByText(/未保存字段：说明/)).toBeVisible();
  });
});

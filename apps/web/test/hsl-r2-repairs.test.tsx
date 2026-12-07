// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ResourceSummary, RoleSummary } from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  getMcpDefinition: vi.fn(),
  formatMcpJson: vi.fn(),
  parseMcpJson: vi.fn(),
  listHostDiscoveredSkills: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, ...api }
  };
});

const { McpServerDialog } = await import('../src/features/roles/McpServerDialog.js');
const { SkillsPage } = await import('../src/features/skills/SkillsPage.js');
const {
  ActorAvatar,
  AvatarPickerPopover,
  resolveActorAvatar
} = await import('../src/features/roles/ActorAvatar.js');

const now = '2026-12-07T00:00:00.000Z';
const roleId = '11111111-1111-4111-8111-111111111111';
const mcpId = '22222222-2222-4222-8222-222222222222';

function role(overrides: Partial<RoleSummary> = {}): RoleSummary {
  return {
    roleId,
    name: 'Alpha',
    description: '',
    instructions: '',
    revision: 1,
    createdAt: now,
    updatedAt: now,
    archived: false,
    resources: [],
    missing: [],
    runnable: true,
    ...overrides
  };
}

function skill(
  overrides: Partial<ResourceSummary> & Pick<ResourceSummary, 'resourceId' | 'name'>
): ResourceSummary {
  return {
    kind: 'skill',
    description: '合成技能',
    revision: 1,
    createdAt: now,
    updatedAt: now,
    archived: false,
    configuration: {},
    missing: [],
    runnable: true,
    ...overrides
  };
}

function mcpResource(): ResourceSummary {
  return {
    resourceId: mcpId,
    kind: 'mcp',
    name: 'demo',
    description: '合成 MCP',
    revision: 3,
    createdAt: now,
    updatedAt: now,
    archived: false,
    ownership: { kind: 'shared' },
    configuration: {},
    package: {
      format: 'workbench-mcp-v1',
      transport: 'stdio',
      enabled: true,
      digest: 'digest-3',
      credentialIds: []
    },
    missing: [],
    runnable: true
  };
}

beforeEach(() => {
  window.history.replaceState({}, '', '/');
  api.getMcpDefinition.mockReset();
  api.formatMcpJson.mockReset();
  api.parseMcpJson.mockReset();
  api.listHostDiscoveredSkills.mockReset();
  api.listHostDiscoveredSkills.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('HSL-R2 MCP JSON error lifecycle', () => {
  it('keeps a single JSON error after switching tabs and clears it once valid again', async () => {
    const definition = {
      format: 'workbench-mcp-v1' as const,
      transport: 'stdio' as const,
      enabled: true,
      command: ['node', 'server.js']
    };
    api.getMcpDefinition.mockResolvedValue({ definition });
    api.formatMcpJson.mockResolvedValue({
      json: '{"mcpServers":{"demo":{"command":"node","args":["server.js"]}}}'
    });
    api.parseMcpJson.mockImplementation(async ({ json }: { readonly json: string }) => {
      if (json.includes('"second"')) {
        return {
          servers: [
            { name: 'demo', definition, formattedJson: json },
            { name: 'second', definition, formattedJson: json }
          ]
        };
      }
      if (json.includes('"demo"')) {
        return { servers: [{ name: 'demo', definition, formattedJson: json }] };
      }
      throw new Error('MCP JSON is not valid JSON');
    });
    const user = userEvent.setup();
    render(
      <McpServerDialog
        resource={mcpResource()}
        credentials={[]}
        onClose={() => undefined}
        onSaved={() => undefined}
      />
    );
    await waitFor(() => expect(api.getMcpDefinition).toHaveBeenCalled());
    await user.click(screen.getByRole('tab', { name: 'JSON 配置' }));
    const editor = screen.getByRole('textbox', { name: 'MCP JSON 配置' });
    await waitFor(() => expect((editor as HTMLTextAreaElement).value).toContain('"demo"'));

    fireEvent.change(editor, { target: { value: '{"mcpServers":' } });
    await waitFor(() =>
      expect(screen.getByText('JSON 语法不正确，请检查括号、引号或末尾逗号。')).toBeVisible()
    );
    await user.click(screen.getByRole('tab', { name: '表单配置' }));
    await waitFor(() =>
      expect(screen.getAllByText('JSON 语法不正确，请检查括号、引号或末尾逗号。')).toHaveLength(1)
    );

    fireEvent.change(editor, {
      target: {
        value: '{"mcpServers":{"demo":{"command":"node"},"second":{"command":"node"}}}'
      }
    });
    await waitFor(() =>
      expect(
        screen.getByText('编辑现有 MCP 服务时，JSON 中只能包含一个服务配置。')
      ).toBeVisible()
    );
    expect(
      screen.queryByText('JSON 语法不正确，请检查括号、引号或末尾逗号。')
    ).not.toBeInTheDocument();

    fireEvent.change(editor, {
      target: { value: '{"mcpServers":{"demo":{"command":"node"}}}' }
    });
    await waitFor(() =>
      expect(
        screen.queryByText('编辑现有 MCP 服务时，JSON 中只能包含一个服务配置。')
      ).not.toBeInTheDocument()
    );
    expect(screen.getByRole('button', { name: '测试连接' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '保存' })).toBeEnabled();
  });
});

describe('HSL-R2 skills URL state', () => {
  it('restores archived scope and query from the URL and uses replaceState without growing history', async () => {
    const currentSkill = skill({ resourceId: '33333333-3333-4333-8333-333333333333', name: '当前技能' });
    const archivedSkill = skill({
      resourceId: '44444444-4444-4444-8444-444444444444',
      name: 'r2 归档技能',
      archived: true
    });
    window.history.replaceState({}, '', '/skills?scope=archived&q=r2');
    const user = userEvent.setup();
    render(
      <SkillsPage
        resources={[currentSkill, archivedSkill]}
        roles={[role()]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenSkill={() => undefined}
        onChanged={() => undefined}
      />
    );
    expect(screen.getByRole('tab', { name: /已归档/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('searchbox', { name: '搜索技能' })).toHaveValue('r2');

    const historyLength = window.history.length;
    await user.click(screen.getByRole('tab', { name: /当前/ }));
    await waitFor(() => expect(window.location.search).toBe('?q=r2'));
    expect(window.history.length).toBe(historyLength);

    await user.click(screen.getByRole('button', { name: '清除搜索' }));
    await waitFor(() => expect(window.location.pathname + window.location.search).toBe('/skills'));
    expect(window.history.length).toBe(historyLength);

    window.history.replaceState({}, '', '/skills?scope=archived&q=r2');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await waitFor(() =>
      expect(screen.getByRole('tab', { name: /已归档/ })).toHaveAttribute('aria-selected', 'true')
    );
    expect(screen.getByRole('searchbox', { name: '搜索技能' })).toHaveValue('r2');
  });

  it('accepts a trailing-slash skills URL, restores scope/query and normalizes it', async () => {
    const archivedSkill = skill({
      resourceId: '55555555-5555-4555-8555-555555555555',
      name: 'r2 尾斜杠技能',
      archived: true
    });
    window.history.replaceState({}, '', '/skills/?scope=archived&q=r2');
    render(
      <SkillsPage
        resources={[archivedSkill]}
        roles={[role()]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onOpenSkill={() => undefined}
        onChanged={() => undefined}
      />
    );
    expect(screen.getByRole('tab', { name: /已归档/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('searchbox', { name: '搜索技能' })).toHaveValue('r2');
    await waitFor(() =>
      expect(window.location.pathname + window.location.search).toBe(
        '/skills?scope=archived&q=r2'
      )
    );

    window.history.replaceState({}, '', '/skills/?scope=current&q=r3');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await waitFor(() =>
      expect(screen.getByRole('tab', { name: /当前/ })).toHaveAttribute('aria-selected', 'true')
    );
    expect(screen.getByRole('searchbox', { name: '搜索技能' })).toHaveValue('r3');
    await waitFor(() =>
      expect(window.location.pathname + window.location.search).toBe('/skills?q=r3')
    );
  });
});

describe('HSL-R2 avatar tone without a fixed emoji', () => {
  it('stores emoji::tone and follows the current name initial', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    const view = render(
      <AvatarPickerPopover name="新智能体" onChange={onChange} />
    );
    await user.click(screen.getByRole('button', { name: '选择头像' }));
    await user.click(screen.getByRole('button', { name: '底色 暖沙' }));
    expect(onChange).toHaveBeenCalledWith('emoji::amber');
    expect(resolveActorAvatar('emoji::amber', '新智能体')).toMatchObject({
      emoji: null,
      tone: 'amber'
    });
    view.unmount();

    const { container, rerender } = render(
      <ActorAvatar name="新智能体" avatar="emoji::amber" />
    );
    expect(container.textContent).toBe('新');
    rerender(<ActorAvatar name="HSL 连招先锋" avatar="emoji::amber" />);
    expect(container.textContent).toBe('H');
    expect(container.querySelector('.actor-avatar--amber')).not.toBeNull();
  });
});

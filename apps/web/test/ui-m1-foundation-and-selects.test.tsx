// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Dialog } from '../src/shared/ui/Dialog.js';
import { StudioSelect } from '../src/shared/ui/StudioSelect.js';
import { Sidebar } from '../src/app/Sidebar.js';
import { hydrateObjectTabs } from '../src/app/workspaceObjectTabs.js';
import { WorkbenchAppearancePopover } from '../src/app/WorkbenchAppearancePopover.js';
import {
  DEFAULT_WORKBENCH_LAYOUT_PREFS,
  type WorkbenchLayoutPrefs
} from '../src/app/workbenchLayoutPrefs.js';
import { ChatWorkspaceDrawer } from '../src/features/chat/ChatWorkspaceDrawer.js';
import type { TurnDiffReviewRequest } from '../src/features/chat/TurnChangesCard.js';
import { SkillCreateDialog } from '../src/features/skills/SkillCreateDialog.js';
import { RoleGeneralTab } from '../src/features/roles/RoleGeneralTab.js';
import type {
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../src/features/chat/types.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const now = '2026-12-07T00:00:00.000Z';

const selectOptions = [
  { value: 'alpha', label: 'Alpha', description: '第一项' },
  { value: 'beta', label: 'Beta' },
  { value: 'gamma', label: 'Gamma', disabled: true },
  { value: 'delta', label: 'Delta' },
  { value: 'epsilon', label: 'Epsilon' }
] as const;

function SelectHarness({ searchable = false }: { readonly searchable?: boolean }) {
  const [value, setValue] = useState('beta');
  return (
    <StudioSelect
      ariaLabel="测试选择"
      value={value}
      searchable={searchable}
      options={[...selectOptions]}
      onChange={(next) => setValue(next)}
    />
  );
}

describe('StudioSelect keyboard, search and focus behaviour', () => {
  it('opens from the trigger, skips disabled options, selects with Enter and returns focus', async () => {
    const user = userEvent.setup();
    render(<SelectHarness />);
    const trigger = screen.getByRole('combobox', { name: '测试选择' });
    trigger.focus();

    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('listbox', { name: '测试选择' })).toBeVisible();
    // Opening highlights the selected Beta. One ArrowDown crosses disabled Gamma
    // and lands on Delta; disabled options are never selectable.
    await user.keyboard('{ArrowDown}{Enter}');

    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(trigger).toHaveTextContent('Delta');
    expect(document.activeElement).toBe(trigger);
  });

  it('filters options through the search field and confirms with Enter', async () => {
    const user = userEvent.setup();
    render(<SelectHarness searchable />);
    const trigger = screen.getByRole('combobox', { name: '测试选择' });

    await user.click(trigger);
    const search = screen.getByRole('searchbox', { name: '搜索选项' });
    expect(document.activeElement).toBe(search);
    await user.type(search, 'ep');
    expect(screen.getByRole('option', { name: /^Epsilon/ })).toBeVisible();
    expect(screen.queryByRole('option', { name: /^Alpha/ })).not.toBeInTheDocument();
    await user.keyboard('{Enter}');

    expect(trigger).toHaveTextContent('Epsilon');
    expect(document.activeElement).toBe(trigger);
  });

  it('closes only the popup on Escape and returns focus to the trigger', async () => {
    const user = userEvent.setup();
    render(<SelectHarness searchable />);
    const trigger = screen.getByRole('combobox', { name: '测试选择' });
    await user.click(trigger);
    expect(screen.getByRole('listbox', { name: '测试选择' })).toBeVisible();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  it('anchors an upward-flipped popup to the trigger bottom edge instead of a guessed top', async () => {
    const user = userEvent.setup();
    render(<SelectHarness />);
    const trigger = screen.getByRole('combobox', { name: '测试选择' });
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      x: 20,
      y: 700,
      top: 700,
      left: 20,
      right: 220,
      bottom: 730,
      width: 200,
      height: 30,
      toJSON: () => ({})
    } as DOMRect);

    await user.click(trigger);
    const listbox = screen.getByRole('listbox', { name: '测试选择' });
    const popup = listbox.parentElement as HTMLElement;
    expect(popup.style.top).toBe('');
    expect(popup.style.bottom).toBe(`${window.innerHeight - 700 + 4}px`);
  });
});

describe('Dialog and StudioSelect overlay layering', () => {
  function Harness() {
    const [open, setOpen] = useState(true);
    if (!open) return <p>弹窗已关闭</p>;
    return (
      <Dialog
        title="分层测试"
        onClose={() => setOpen(false)}
        footer={
          <button type="button" onClick={() => setOpen(false)}>
            关闭弹窗
          </button>
        }
      >
        <input aria-label="其它字段" />
        <SelectHarness />
      </Dialog>
    );
  }

  it('keeps the Dialog open on the first Escape and closes it on the second', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const dialog = screen.getByRole('dialog', { name: '分层测试' });
    const trigger = screen.getByRole('combobox', { name: '测试选择' });
    await user.click(trigger);
    expect(screen.getByRole('listbox', { name: '测试选择' })).toBeVisible();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(dialog).toBeVisible();
    expect(document.activeElement).toBe(trigger);

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByText('弹窗已关闭')).toBeVisible();
  });

  it('still closes the popup on Escape after focus moved outside the option list', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const dialog = screen.getByRole('dialog', { name: '分层测试' });
    await user.click(screen.getByRole('combobox', { name: '测试选择' }));
    expect(screen.getByRole('listbox', { name: '测试选择' })).toBeVisible();

    const otherField = screen.getByRole('textbox', { name: '其它字段' });
    otherField.focus();
    expect(document.activeElement).toBe(otherField);

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(dialog).toBeVisible();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('closes an open popup and releases the overlay stack when disabled becomes true', async () => {
    const user = userEvent.setup();
    function DisabledHarness({ disabled }: { readonly disabled: boolean }) {
      const [open, setOpen] = useState(true);
      if (!open) return <p>弹窗已关闭</p>;
      return (
        <Dialog title="禁用测试" onClose={() => setOpen(false)} footer={null}>
          <StudioSelect
            ariaLabel="禁用选择"
            value="beta"
            disabled={disabled}
            options={[...selectOptions]}
            onChange={() => undefined}
          />
        </Dialog>
      );
    }

    const view = render(<DisabledHarness disabled={false} />);
    await user.click(screen.getByRole('combobox', { name: '禁用选择' }));
    expect(screen.getByRole('listbox', { name: '禁用选择' })).toBeVisible();

    view.rerender(<DisabledHarness disabled />);
    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument());
    expect(screen.getByRole('combobox', { name: '禁用选择' })).toBeDisabled();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByText('弹窗已关闭')).toBeVisible();
  });
});

describe('narrow overlay drawer with a portal StudioSelect', () => {
  const turnReview: TurnDiffReviewRequest = {
    chatId: 'chat-1',
    executionId: 'exec-1',
    summary: {
      source: 'authoritative',
      fileCount: 2,
      additions: 2,
      deletions: 2,
      more: false,
      truncated: false,
      files: [
        { file: 'src/a.ts', status: 'deleted', additions: 1, deletions: 1 },
        { file: 'src/b.ts', status: 'deleted', additions: 1, deletions: 1 }
      ]
    },
    snapshot: {
      executionId: 'exec-1',
      source: 'native-turn-snapshot',
      status: 'ready',
      observedAt: now,
      files: [
        {
          file: 'src/a.ts',
          status: 'deleted',
          additions: 1,
          deletions: 1,
          patchStatus: 'omitted',
          more: false
        },
        {
          file: 'src/b.ts',
          status: 'deleted',
          additions: 1,
          deletions: 1,
          patchStatus: 'omitted',
          more: false
        }
      ],
      more: false,
      truncated: false
    }
  };

  it('does not steal popup focus and closes only the select on Escape', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <ChatWorkspaceDrawer
        chatId="chat-1"
        chatDirectory="/tmp/repo"
        workspaceSummary={null}
        summaryState="ready"
        summaryError={null}
        open
        isOverlay
        activeTab="diff"
        onTabChange={() => undefined}
        onRefresh={() => undefined}
        refreshToken={0}
        projectRefs={[]}
        onInsertPath={() => undefined}
        onAddProjectRef={() => undefined}
        onClose={onClose}
        turnDiffReview={turnReview}
        onClearTurnDiffReview={() => undefined}
      />
    );

    const trigger = screen.getByRole('combobox', { name: '选择对比文件' });
    await user.click(trigger);
    const search = screen.getByRole('searchbox', { name: '搜索选项' });
    expect(document.activeElement).toBe(search);

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: '工作区文件与 Git 变更' })).toBeVisible();

    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

const roleId = '11111111-1111-4111-8111-111111111111';
const configId = '22222222-2222-4222-8222-222222222222';
const runtimeId = '33333333-3333-4333-8333-333333333333';

function role(overrides: Partial<RoleSummary> = {}): RoleSummary {
  return {
    roleId,
    name: '审查员',
    description: '负责审查',
    instructions: '',
    revision: 1,
    createdAt: now,
    updatedAt: now,
    archived: false,
    runtimeConfigId: configId,
    resources: [],
    missing: [],
    runnable: true,
    ...overrides
  };
}

const config: RuntimeConfigSummary = {
  runtimeConfigId: configId,
  name: '默认配置',
  description: '',
  runtimeId,
  revision: 1,
  createdAt: now,
  updatedAt: now,
  archived: false,
  credentialIds: [],
  missing: [],
  runnable: true
};

const runtime: RuntimeInstallation = {
  runtimeId,
  kind: 'opencode',
  executablePath: '/usr/local/bin/opencode',
  version: 'v1.0.0',
  capabilities: {
    permissionModes: {
      status: 'supported',
      reasonCode: 'ok',
      constraints: { supportedModes: ['auto', 'accept-edits', 'plan', 'inherit'] }
    }
  },
  registeredAt: now
};

const status: RuntimeNativeStatus = {
  runtimeId,
  executablePath: runtime.executablePath,
  executableVersion: runtime.version,
  checkedAt: now,
  models: [],
  auth: { providerId: 'opencode-go', status: 'present' }
};

describe('SkillCreateDialog archived role filtering', () => {
  it('offers active roles only and never archived agents', async () => {
    const user = userEvent.setup();
    render(
      <SkillCreateDialog
        roles={[
          role({ roleId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: '活跃智能体' }),
          role({
            roleId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            name: '已归档智能体',
            archived: true
          })
        ]}
        onClose={() => undefined}
        onCreated={() => undefined}
      />
    );
    await user.click(screen.getByRole('combobox', { name: '技能适用范围' }));
    const listbox = await screen.findByRole('listbox', { name: '技能适用范围' });
    expect(listbox).toHaveTextContent('活跃智能体');
    expect(listbox).not.toHaveTextContent('已归档智能体');
    expect(document.querySelectorAll('select')).toHaveLength(0);
  });
});

describe('RoleGeneralTab permission StudioSelect', () => {
  it('shows per-mode descriptions and patches the selected permission policy', async () => {
    const user = userEvent.setup();
    const patch = vi.fn();
    render(
      <RoleGeneralTab
        role={role({ permissionMode: 'auto' })}
        configs={[config]}
        runtimes={[runtime]}
        runtimeStatuses={{ [runtimeId]: status }}
        chats={[]}
        patch={patch}
        switchRoleRuntime={vi.fn(async () => undefined)}
        flush={vi.fn(async () => null)}
        onOpenChat={() => undefined}
        onChatWithRole={() => undefined}
      />
    );

    const trigger = await screen.findByRole('combobox', { name: '执行权限策略' });
    expect(trigger).toHaveTextContent('自动判断');
    await user.click(trigger);
    expect(screen.getByRole('option', { name: /^自动判断/ })).toHaveTextContent(
      '按运行环境规则自动判断可执行操作'
    );
    await user.click(screen.getByRole('option', { name: /^仅规划/ }));
    expect(patch).toHaveBeenCalledWith({ permissionMode: 'plan' });
    expect(document.querySelectorAll('select')).toHaveLength(0);
  });
});

describe('UI-M1 shell and legacy tab compatibility', () => {
  it('renders exactly the five primary destinations and never a terminal entry', () => {
    render(
      <Sidebar
        active="chats"
        onOpenChats={() => undefined}
        onOpenRoles={() => undefined}
        onOpenSkills={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenConnections={() => undefined}
      />
    );
    const nav = screen.getByRole('navigation', { name: '主导航' });
    expect(nav.querySelectorAll('.global-sidebar__item')).toHaveLength(5);
    expect(nav).toHaveTextContent('工作区');
    expect(nav).toHaveTextContent('环境与资源');
    expect(screen.queryByRole('button', { name: '终端' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '交互终端' })).not.toBeInTheDocument();
    expect(document.querySelectorAll('select')).toHaveLength(0);
  });

  it('silently drops retired terminal entries while keeping other stored tabs', () => {
    const stored = JSON.stringify({
      schemaVersion: 2,
      tabs: [
        { kind: 'role', id: roleId, title: '审查员' },
        { kind: 'terminal', id: 'term-1', title: 'Codex · 终端' }
      ],
      activeKey: 'terminal:term-1'
    });
    expect(hydrateObjectTabs(stored)).toEqual({
      tabs: [{ kind: 'role', id: roleId, title: '审查员' }],
      activeKey: null
    });
  });

  it('keeps the appearance popover free of Precision Zinc and split-terminal copy', () => {
    function PopoverHarness() {
      const [prefs, setPrefs] = useState<WorkbenchLayoutPrefs>(DEFAULT_WORKBENCH_LAYOUT_PREFS);
      const anchorRef = useRef<HTMLElement | null>(null);
      return (
        <WorkbenchAppearancePopover
          open
          prefs={prefs}
          anchorRef={anchorRef}
          onUpdate={(patch) => setPrefs((current) => ({ ...current, ...patch }))}
          onReset={() => setPrefs(DEFAULT_WORKBENCH_LAYOUT_PREFS)}
          onClose={() => undefined}
        />
      );
    }
    render(<PopoverHarness />);
    const dialog = screen.getByRole('dialog', { name: '外观与布局' });
    expect(dialog).toHaveTextContent('主题、阅读宽度与工作区布局');
    expect(dialog).not.toHaveTextContent('Precision Zinc');
    expect(dialog).not.toHaveTextContent('右侧布局');
    expect(screen.queryByRole('button', { name: '上下分屏终端' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '单栏页签' })).not.toBeInTheDocument();
    expect(document.querySelectorAll('select')).toHaveLength(0);
  });
});

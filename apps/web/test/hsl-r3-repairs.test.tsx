// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  RoleSummary,
  RuntimeConfigSummary,
  RuntimeInstallation,
  RuntimeUsageSummaryWithRoles
} from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  runtimeKindUsage: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, ...api }
  };
});

const { RuntimeWorkspacePane } = await import(
  '../src/features/runtimes/RuntimeWorkspacePane.js'
);
const { describeRuntimeImageCapability } = await import(
  '../src/features/runtimes/runtimeCatalog.js'
);
const { SkillCreateDialog } = await import('../src/features/skills/SkillCreateDialog.js');

const now = '2026-12-07T00:00:00.000Z';
const runtimeId = '11111111-1111-4111-8111-111111111111';
const configId = '22222222-2222-4222-8222-222222222222';

const runtime: RuntimeInstallation = {
  runtimeId,
  kind: 'opencode',
  executablePath: '/usr/local/bin/opencode',
  version: '2.4.3',
  capabilities: {
    model_metadata: { status: 'supported', reasonCode: 'native_metadata', constraints: {} }
  },
  registeredAt: now
};

const config: RuntimeConfigSummary = {
  runtimeConfigId: configId,
  name: '环境记录 Alpha',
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

const emptyUsage: RuntimeUsageSummaryWithRoles = {
  contractVersion: 'workbench.v1',
  runtimeId,
  kind: 'opencode',
  days: 30,
  windowStart: '2026-11-01T00:00:00.000Z',
  windowEnd: '2026-12-01T00:00:00.000Z',
  activeExecutions: 0,
  totals: {
    executions: 0,
    succeeded: 0,
    failed: 0,
    interrupted: 0,
    running: 0,
    successRate: null,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    cacheHitRate: null
  },
  daily: [],
  byScope: [],
  byModel: [],
  linkedRoles: []
};

function role(overrides: Partial<RoleSummary> = {}): RoleSummary {
  return {
    roleId: '33333333-3333-4333-8333-333333333333',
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

const skill = (): ResourceSummary => ({
  resourceId: '44444444-4444-4444-8444-444444444444',
  kind: 'skill',
  name: '测试技能',
  description: '',
  revision: 1,
  createdAt: now,
  updatedAt: now,
  archived: false,
  configuration: {},
  missing: [],
  runnable: true
});

beforeEach(() => {
  api.runtimeKindUsage.mockReset();
  api.runtimeKindUsage.mockResolvedValue(emptyUsage);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('HSL-R3 runtime terminology', () => {
  it('drops the runtime-config count and only shows linked environment records on the detail page', async () => {
    const user = userEvent.setup();
    const { unmount } = render(
      <RuntimeWorkspacePane runtime={runtime} configs={[config]} headingLevel="h2" />
    );
    const summary = screen.getByRole('button', { name: /诊断与安装能力/ });
    expect(summary).not.toHaveTextContent('个运行配置');
    await user.click(summary);
    expect(screen.queryByRole('heading', { name: '关联环境记录' })).not.toBeInTheDocument();
    unmount();

    render(
      <RuntimeWorkspacePane
        runtime={runtime}
        configs={[config]}
        headingLevel="h2"
        onOpenRuntimeConfig={() => undefined}
      />
    );
    await user.click(screen.getByRole('button', { name: /诊断与安装能力/ }));
    expect(screen.getByRole('heading', { name: '关联环境记录' })).toBeVisible();
    expect(screen.getByText('环境记录 Alpha')).toBeVisible();
  });

  it('describes image verification in terms of the current agent environment', () => {
    const text = describeRuntimeImageCapability(undefined);
    expect(text).toContain('当前智能体运行环境');
    expect(text).not.toContain('角色运行时');
  });
});

describe('HSL-R3 empty agent names', () => {
  it('uses 未命名智能体 in the skill create role selector', async () => {
    const user = userEvent.setup();
    render(
      <SkillCreateDialog
        roles={[role({ name: '' })]}
        onClose={() => undefined}
        onCreated={() => undefined}
      />
    );
    await user.click(screen.getByRole('combobox', { name: '技能适用范围' }));
    expect(
      await screen.findByRole('option', { name: /^未命名智能体/ })
    ).toBeInTheDocument();
  });
});

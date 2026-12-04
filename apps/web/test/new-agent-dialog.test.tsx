// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { StrictMode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../src/shared/api/client.js';
import { clearAllDrafts } from '../src/app/objectDrafts.js';
import { clearAllObjectSaves } from '../src/app/objectSave.js';
import type {
  RoleSummary,
  RuntimeDiscoveryResult,
  RuntimeInstallation,
  RuntimeNativeStatus
} from '../src/features/chat/types.js';

const api = vi.hoisted(() => ({
  registerRuntime: vi.fn(),
  nativeStatus: vi.fn(),
  openRuntimeLogin: vi.fn(),
  createRuntimeConfig: vi.fn(),
  createRole: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: {
      ...actual.chatApi,
      registerRuntime: api.registerRuntime,
      nativeStatus: api.nativeStatus,
      openRuntimeLogin: api.openRuntimeLogin,
      createRuntimeConfig: api.createRuntimeConfig,
      createRole: api.createRole
    }
  };
});

const { NewAgentDialog } = await import('../src/features/roles/NewAgentDialog.js');

const runtime: RuntimeInstallation = {
  runtimeId: '11111111-1111-4111-8111-111111111111',
  kind: 'opencode',
  executablePath: '/Users/test/.opencode/bin/opencode',
  version: 'v2.3.2',
  capabilities: { metadata: { status: 'supported', reasonCode: 'test', constraints: {} } },
  registeredAt: '2026-11-21T00:00:00.000Z'
};

const discovery: RuntimeDiscoveryResult = {
  observedAt: '2026-11-21T00:00:00.000Z',
  status: 'complete',
  candidates: [
    {
      kind: 'opencode',
      executablePath: runtime.executablePath,
      observedPath: runtime.executablePath,
      source: 'path',
      version: null,
      adapter: { status: 'available', reasonCode: 'opencode_adapter' }
    }
  ]
};

function status(providerId?: string, statusValue = 'present'): RuntimeNativeStatus {
  return {
    runtimeId: runtime.runtimeId,
    executablePath: runtime.executablePath,
    executableVersion: runtime.version,
    checkedAt: '2026-11-21T00:00:00.000Z',
    models: [
      { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' },
      { providerId: 'opencode', modelId: 'free' }
    ],
    ...(providerId === undefined
      ? {}
      : {
          auth: {
            providerId,
            status: statusValue as never,
            reasonCode:
              statusValue === 'present' ? 'multiple_native_connections' : 'native_connection_needs_auth',
            connectionCount: statusValue === 'present' ? 2 : 1
          },
          ...(statusValue === 'present'
            ? {}
            : { login: { executablePath: runtime.executablePath, argv: ['auth', 'login'], display: "'/Users/test/.opencode/bin/opencode' auth login" } })
        })
  };
}

const role: RoleSummary = {
  roleId: '22222222-2222-4222-8222-222222222222',
  name: '新智能体',
  description: '',
  instructions: 'prompt',
  revision: 1,
  createdAt: '2026-11-21T00:00:00.000Z',
  updatedAt: '2026-11-21T00:00:00.000Z',
  archived: false,
  resources: [],
  missing: [],
  runnable: true
};

beforeEach(() => {
  api.registerRuntime.mockResolvedValue(runtime);
  api.nativeStatus.mockImplementation(async (_runtimeId: string, providerId?: string) =>
    status(providerId)
  );
  api.createRuntimeConfig.mockResolvedValue({
    runtimeConfigId: '33333333-3333-4333-8333-333333333333',
    name: '新智能体',
    description: '',
    runtimeId: runtime.runtimeId,
    revision: 1,
    createdAt: '2026-11-21T00:00:00.000Z',
    updatedAt: '2026-11-21T00:00:00.000Z',
    archived: false,
    authSource: 'native_current',
    credentialIds: [],
    missing: [],
    runnable: true
  });
  api.createRole.mockResolvedValue(role);
});

afterEach(() => {
  cleanup();
  clearAllDrafts();
  clearAllObjectSaves();
  vi.clearAllMocks();
});

function renderDialog() {
  const onCreated = vi.fn();
  render(
    <NewAgentDialog
      runtimes={[]}
      discovery={discovery}
      discoveryLoading={false}
      discoveryError={null}
      credentials={[]}
      onClose={() => undefined}
      onCreated={onCreated}
      onRefreshDiscovery={() => undefined}
      onRuntimeRegistered={() => undefined}
      onOpenConnections={() => undefined}
      onOpenRuntimes={() => undefined}
      onOpenRuntimeConfigs={() => undefined}
    />
  );
  return onCreated;
}

describe('new agent local-login flow', () => {
  it('offers official installation guides when nothing is discovered', async () => {
    render(
      <NewAgentDialog
        runtimes={[]}
        discovery={{ observedAt: '2026-11-21T00:00:00.000Z', status: 'complete', candidates: [] }}
        discoveryLoading={false}
        discoveryError={null}
        credentials={[]}
        onClose={() => undefined}
        onCreated={() => undefined}
        onRefreshDiscovery={() => undefined}
        onRuntimeRegistered={() => undefined}
        onOpenConnections={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenRuntimeConfigs={() => undefined}
      />
    );
    for (const name of ['OpenCode', 'Codex CLI', 'Claude Code', 'Pi coding agent']) {
      expect(screen.getByRole('link', { name: new RegExp(name) })).toHaveAttribute('href', expect.stringMatching(/^https:\/\//));
    }
    expect(screen.getByRole('button', { name: '继续' })).toBeDisabled();
  });

  it('treats two native records as present and creates one explicit native role', async () => {
    const user = userEvent.setup();
    const onCreated = renderDialog();
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(screen.getByText(/检测到 2 条本机凭据/)).toBeVisible());
    expect(screen.queryByText(/需要在终端完成官方登录/)).not.toBeInTheDocument();
    expect(screen.queryByText(/未检测到该 Provider 的本机登录/)).not.toBeInTheDocument();

    await user.type(screen.getByRole('textbox', { name: '名称' }), '新智能体');
    await user.type(screen.getByRole('textbox', { name: '指令（可选）' }), 'prompt');
    await user.click(screen.getByRole('button', { name: '创建智能体' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(role));
    expect(api.createRuntimeConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        authSource: 'native_current',
        model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' }
      })
    );
    expect((api.createRuntimeConfig.mock.calls[0]![0] as Record<string, unknown>).credentialIds).toBeUndefined();
    expect(api.createRole).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeConfigId: '33333333-3333-4333-8333-333333333333',
        instructions: 'prompt'
      })
    );
    expect(api.nativeStatus).toHaveBeenCalledWith(runtime.runtimeId, undefined);
    expect(api.nativeStatus).toHaveBeenCalledWith(runtime.runtimeId, 'opencode-go');
  });

  it('still navigates after a successful create under StrictMode double effects', async () => {
    const onCreated = vi.fn();
    const user = userEvent.setup();
    render(
      <StrictMode>
        <NewAgentDialog
          runtimes={[runtime]}
          discovery={{ observedAt: '2026-11-21T00:00:00.000Z', status: 'complete', candidates: [] }}
          discoveryLoading={false}
          discoveryError={null}
          credentials={[]}
          onClose={() => undefined}
          onCreated={onCreated}
          onRefreshDiscovery={() => undefined}
          onRuntimeRegistered={() => undefined}
          onOpenConnections={() => undefined}
          onOpenRuntimes={() => undefined}
          onOpenRuntimeConfigs={() => undefined}
        />
      </StrictMode>
    );
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(screen.getByText('步骤 2 / 2 · 账号、模型与角色内容')).toBeVisible());
    await user.type(screen.getByRole('textbox', { name: '名称' }), 'StrictMode 角色');
    await user.click(screen.getByRole('button', { name: '创建智能体' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(onCreated.mock.calls[0]?.[0]).toMatchObject({ name: '新智能体' });
  });

  it('guides a conclusive absence and disables creation until recheck', async () => {
    api.nativeStatus.mockImplementation(async (_runtimeId: string, providerId?: string) =>
      status(providerId, 'absent')
    );
    const user = userEvent.setup();
    renderDialog();
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(screen.getByText(/需要在终端完成官方登录/)).toBeVisible());
    expect(screen.getByText(/opencode.*auth login/)).toBeVisible();
    expect(screen.getByRole('button', { name: '创建智能体' })).toBeDisabled();
  });

  it('does not turn an unconfirmed or malformed account state into a missing-key instruction', async () => {
    api.nativeStatus.mockImplementation(async (_runtimeId: string, providerId?: string) => ({
      ...status(providerId),
      auth: providerId === undefined
        ? undefined
        : { providerId, status: 'unknown', reasonCode: 'native_connections_invalid' },
      login: undefined
    }));
    const user = userEvent.setup();
    renderDialog();
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(screen.getByText(/无法确认本机账号状态/)).toBeVisible());
    expect(screen.queryByText(/需要在终端完成官方登录/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '创建智能体' })).toBeDisabled();
  });

  it('guides official login from a missing store without provider options or a native launch', async () => {
    api.nativeStatus.mockResolvedValue({
      runtimeId: runtime.runtimeId,
      executablePath: runtime.executablePath,
      executableVersion: runtime.version,
      checkedAt: '2026-11-21T00:00:00.000Z',
      nativeStore: { status: 'missing', reasonCode: 'native_store_missing' },
      models: [],
      login: {
        executablePath: runtime.executablePath,
        argv: ['auth', 'login'],
        display: "'/Users/test/.opencode/bin/opencode' auth login"
      }
    });
    const user = userEvent.setup();
    renderDialog();
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(screen.getByText(/本机尚无该 Runtime 的账号库/)).toBeVisible());
    expect(screen.getByText(/auth login/)).toBeVisible();
    expect(screen.queryByRole('combobox', { name: 'Provider' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '创建智能体' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '刷新登录状态' }));
    expect(api.nativeStatus).toHaveBeenLastCalledWith(runtime.runtimeId, undefined);
  });

  it('opens the foreground login for a supported missing store without a provider', async () => {
    api.nativeStatus.mockResolvedValue({
      runtimeId: runtime.runtimeId,
      executablePath: runtime.executablePath,
      executableVersion: runtime.version,
      checkedAt: '2026-11-21T00:00:00.000Z',
      nativeStore: { status: 'missing', reasonCode: 'native_store_missing' },
      models: [],
      login: {
        executablePath: runtime.executablePath,
        argv: ['auth', 'login'],
        display: "'/Users/test/.opencode/bin/opencode' auth login"
      },
      loginAction: { available: true, label: '打开官方登录（前台终端）' }
    });
    api.openRuntimeLogin.mockResolvedValue({
      status: 'opened',
      runtimeId: runtime.runtimeId,
      display: "'/Users/test/.opencode/bin/opencode' auth login"
    });
    const user = userEvent.setup();
    renderDialog();
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(screen.getByText(/本机尚无该 Runtime 的账号库/)).toBeVisible());
    expect(screen.getByRole('button', { name: '创建智能体' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '打开官方登录（前台终端）' }));
    expect(api.openRuntimeLogin).toHaveBeenCalledWith(runtime.runtimeId, '');
  });

  it('disables selection while checking and ignores an obsolete observation after a forced choice change', async () => {
    let resolvePending: (value: RuntimeNativeStatus) => void = () => undefined;
    const pending = new Promise<RuntimeNativeStatus>((resolve) => {
      resolvePending = resolve;
    });
    api.nativeStatus.mockImplementationOnce(async () => pending);
    const secondRuntime: RuntimeInstallation = {
      ...runtime,
      runtimeId: '22222222-1111-4111-8111-111111111111',
      executablePath: '/Users/test/other/opencode'
    };
    const onCreated = vi.fn();
    render(
      <NewAgentDialog
        runtimes={[runtime, secondRuntime]}
        discovery={{ observedAt: '2026-11-21T00:00:00.000Z', status: 'complete', candidates: [] }}
        discoveryLoading={false}
        discoveryError={null}
        credentials={[]}
        onClose={() => undefined}
        onCreated={onCreated}
        onRefreshDiscovery={() => undefined}
        onRuntimeRegistered={() => undefined}
        onOpenConnections={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenRuntimeConfigs={() => undefined}
      />
    );
    const select = screen.getByRole('combobox', { name: '本机 Runtime 安装' });
    fireEvent.change(select, { target: { value: `path:${runtime.kind}:${runtime.executablePath}` } });
    fireEvent.click(screen.getByRole('button', { name: '继续' }));
    expect(select).toBeDisabled();
    fireEvent.change(select, { target: { value: `path:${secondRuntime.kind}:${secondRuntime.executablePath}` } });
    resolvePending(status('opencode-go'));
    await waitFor(() => expect(screen.queryByRole('combobox', { name: 'Provider' })).not.toBeInTheDocument());
    expect(screen.getByText(/步骤 1 \/ 2/)).toBeVisible();
    expect(screen.queryByRole('button', { name: '创建智能体' })).not.toBeInTheDocument();
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('does not leave step 1 locked when returning during a pending recheck', async () => {
    let resolvePending: (value: RuntimeNativeStatus) => void = () => undefined;
    const user = userEvent.setup();
    renderDialog();
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(screen.getByText('步骤 2 / 2 · 账号、模型与角色内容')).toBeVisible());
    api.nativeStatus.mockImplementationOnce(
      async () =>
        new Promise<RuntimeNativeStatus>((resolve) => {
          resolvePending = resolve;
        })
    );
    await user.selectOptions(screen.getByLabelText('Provider'), 'opencode');
    await waitFor(() => expect(screen.getByRole('button', { name: '返回选择安装' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: '返回选择安装' }));
    await waitFor(() => expect(screen.getByText(/步骤 1 \/ 2/)).toBeVisible());
    expect(screen.getByRole('button', { name: '继续' })).toBeEnabled();
    resolvePending(status('opencode-go'));
    await waitFor(() => expect(api.nativeStatus).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText(/步骤 1 \/ 2/)).toBeVisible());
    expect(screen.getByRole('button', { name: '继续' })).toBeEnabled();
  });

  it('locks a config write whose response is lost instead of creating a second config', async () => {
    api.createRuntimeConfig.mockRejectedValueOnce(new TypeError('response lost after commit'));
    const user = userEvent.setup();
    renderDialog();
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(screen.getByText(/检测到 2 条本机凭据/)).toBeVisible());
    await user.type(screen.getByRole('textbox', { name: '名称' }), '新智能体');
    await user.click(screen.getByRole('button', { name: '创建智能体' }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: '名称' })).toBeDisabled());
    await waitFor(() => expect(screen.getByText(/运行配置写入结果未确认/)).toBeVisible());
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '创建智能体' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '创建智能体' }));
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);
  });

  it('locks a role write whose response is lost and reuses the known config only on an explicit new intent', async () => {
    api.createRole.mockRejectedValueOnce(new TypeError('response lost after commit'));
    const user = userEvent.setup();
    renderDialog();
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(screen.getByText(/检测到 2 条本机凭据/)).toBeVisible());
    await user.type(screen.getByRole('textbox', { name: '名称' }), '新智能体');
    await user.click(screen.getByRole('button', { name: '创建智能体' }));
    await waitFor(() => expect(screen.getByText(/角色写入结果未确认/)).toBeVisible());
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);
    expect(api.createRole).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '创建智能体' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '创建智能体' }));
    expect(api.createRole).toHaveBeenCalledTimes(1);
    api.createRole.mockResolvedValueOnce(role);
    await user.click(screen.getByRole('button', { name: '确认未创建，以新意图重试' }));
    await user.click(screen.getByRole('button', { name: '创建智能体' }));
    await waitFor(() => expect(api.createRole).toHaveBeenCalledTimes(2));
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);
  });


  it('freezes fields while the config ACK is pending and reuses the acknowledged config after a role rejection', async () => {
    let resolveConfig: (value: {
      runtimeConfigId: string;
      name: string;
      description: string;
      runtimeId: string;
      revision: number;
      createdAt: string;
      updatedAt: string;
      archived: boolean;
      authSource: string;
      credentialIds: string[];
      missing: unknown[];
      runnable: boolean;
    }) => void = () => undefined;
    api.createRuntimeConfig.mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          resolveConfig = resolve;
        })
    );
    api.createRole.mockRejectedValueOnce(new ApiError(422, 'role_invalid', '角色被拒绝'));
    const user = userEvent.setup();
    renderDialog();
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(screen.getByText(/检测到 2 条本机凭据/)).toBeVisible());
    await user.type(screen.getByRole('textbox', { name: '名称' }), '新智能体');
    await user.click(screen.getByRole('button', { name: '创建智能体' }));
    expect(screen.getByRole('textbox', { name: '名称' })).toBeDisabled();
    expect(screen.getByRole('textbox', { name: '说明（可选）' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '正在保存…' })).toBeDisabled();
    resolveConfig({
      runtimeConfigId: '33333333-3333-4333-8333-333333333333',
      name: '新智能体',
      description: '',
      runtimeId: runtime.runtimeId,
      revision: 1,
      createdAt: '2026-11-21T00:00:00.000Z',
      updatedAt: '2026-11-21T00:00:00.000Z',
      archived: false,
      authSource: 'native_current',
      credentialIds: [],
      missing: [],
      runnable: true
    });
    await waitFor(() => expect(api.createRole).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText('角色被拒绝')).toBeVisible());
    expect(screen.getByRole('textbox', { name: '名称' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: '创建智能体' }));
    await waitFor(() => expect(api.createRole).toHaveBeenCalledTimes(2));
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);
  });

  it('reuses a config receipt after a whitespace-only edit produces the same normalized request', async () => {
    api.createRole.mockRejectedValueOnce(new ApiError(422, 'role_invalid', '角色被拒绝'));
    const user = userEvent.setup();
    renderDialog();
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(screen.getByText(/检测到 2 条本机凭据/)).toBeVisible());
    await user.type(screen.getByRole('textbox', { name: '名称' }), '新智能体');
    await user.click(screen.getByRole('button', { name: '创建智能体' }));
    await waitFor(() => expect(screen.getByText('角色被拒绝')).toBeVisible());
    const description = screen.getByRole('textbox', { name: '说明（可选）' });
    await user.type(description, ' ');
    await user.click(screen.getByRole('button', { name: '创建智能体' }));
    await waitFor(() => expect(api.createRole).toHaveBeenCalledTimes(2));
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);
  });

  it('does not reuse a config receipt after the submitted intent changes', async () => {
    api.createRole.mockRejectedValueOnce(new ApiError(422, 'role_invalid', '角色被拒绝'));
    const user = userEvent.setup();
    renderDialog();
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(screen.getByText(/检测到 2 条本机凭据/)).toBeVisible());
    await user.type(screen.getByRole('textbox', { name: '名称' }), '新智能体');
    await user.click(screen.getByRole('button', { name: '创建智能体' }));
    await waitFor(() => expect(screen.getByText('角色被拒绝')).toBeVisible());
    await user.type(screen.getByRole('textbox', { name: '说明（可选）' }), '新的说明');
    await user.click(screen.getByRole('button', { name: '创建智能体' }));
    await waitFor(() => expect(api.createRole).toHaveBeenCalledTimes(2));
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(2);
  });

  it('does not reuse a config receipt after a recheck resets the selected model', async () => {
    let phase = 0;
    const models = [
      { providerId: 'opencode-go', modelId: 'first', efforts: ['low'] },
      { providerId: 'opencode-go', modelId: 'second', efforts: ['low'] }
    ];
    api.nativeStatus.mockImplementation(async (_runtimeId: string, providerId?: string) => ({
      ...status(providerId),
      models: phase === 0 ? models : [models[0]!]
    }));
    api.createRole.mockRejectedValueOnce(new ApiError(422, 'role_invalid', '角色被拒绝'));
    const user = userEvent.setup();
    renderDialog();
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(screen.getByText(/检测到 2 条本机凭据/)).toBeVisible());
    await user.selectOptions(screen.getByLabelText('模型'), 'second');
    await user.type(screen.getByRole('textbox', { name: '名称' }), '新智能体');
    await user.click(screen.getByRole('button', { name: '创建智能体' }));
    await waitFor(() => expect(screen.getByText('角色被拒绝')).toBeVisible());
    phase = 1;
    await user.click(screen.getByRole('button', { name: '重新检查此安装' }));
    await waitFor(() => expect(screen.getByLabelText('模型')).toHaveValue('first'));
    await waitFor(() =>
      expect(screen.getByText(/之前选择的模型不再受当前安装支持/)).toBeVisible()
    );
    await user.click(screen.getByRole('button', { name: '创建智能体' }));
    await waitFor(() => expect(api.createRole).toHaveBeenCalledTimes(2));
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(2);
  });

  it('saves a Codex model with its per-model effort and keeps the Workbench-key path hidden', async () => {
    const codexRuntime: RuntimeInstallation = {
      ...runtime,
      runtimeId: '44444444-1111-4111-8111-111111111111',
      kind: 'codex',
      executablePath: '/Users/test/.codex/bin/codex'
    };
    api.registerRuntime.mockResolvedValue(codexRuntime);
    const codexStatus = (providerId?: string): RuntimeNativeStatus => ({
      runtimeId: codexRuntime.runtimeId,
      executablePath: codexRuntime.executablePath,
      executableVersion: 'v0.170.0',
      checkedAt: '2026-11-21T00:00:00.000Z',
      nativeStore: { status: 'ready' },
      models: [
        {
          providerId: 'openai',
          modelId: 'gpt-6.2-sol',
          displayName: 'GPT-6.2 Sol',
          defaultEffort: 'low',
          efforts: ['low', 'medium', 'high', 'xhigh'],
          catalogSource: 'live',
          isDefault: true
        }
      ],
      ...(providerId === undefined
        ? {}
        : {
            auth: {
              providerId,
              status: 'present' as const,
              reasonCode: 'native_account_present'
            }
          })
    });
    api.nativeStatus.mockImplementation(async (_runtimeId: string, providerId?: string) =>
      codexStatus(providerId)
    );
    const user = userEvent.setup();
    render(
      <NewAgentDialog
        runtimes={[codexRuntime]}
        discovery={{ observedAt: '2026-11-21T00:00:00.000Z', status: 'complete', candidates: [] }}
        discoveryLoading={false}
        discoveryError={null}
        credentials={[]}
        onClose={() => undefined}
        onCreated={() => undefined}
        onRefreshDiscovery={() => undefined}
        onRuntimeRegistered={() => undefined}
        onOpenConnections={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenRuntimeConfigs={() => undefined}
      />
    );
    api.nativeStatus.mockImplementation(async (_runtimeId: string, providerId?: string) => ({
      ...codexStatus(providerId),
      ...(providerId === undefined
        ? {}
        : {
            auth: {
              providerId,
              status: 'present' as const,
              reasonCode: 'native_provider_no_openai_auth'
            }
          })
    }));
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(screen.getByRole('combobox', { name: '推理强度' })).toHaveValue('low'));
    expect(screen.getByText('本机 Provider 已配置，不需要 OpenAI 账号')).toBeVisible();
    expect(screen.getByText('改用一个工作台管理的模型 Key')).toBeVisible();
    await user.selectOptions(screen.getByRole('combobox', { name: '推理强度' }), 'high');
    await user.type(screen.getByRole('textbox', { name: '名称' }), 'Codex Agent');
    await user.click(screen.getByRole('button', { name: '创建智能体' }));
    await waitFor(() => expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1));
    expect(api.createRuntimeConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        authSource: 'native_current',
        model: { providerId: 'openai', modelId: 'gpt-6.2-sol' },
        thinking: { variant: 'high' }
      })
    );
    expect((api.createRuntimeConfig.mock.calls[0]![0] as Record<string, unknown>).credentialIds).toBeUndefined();
  });


  it('shows a custom Codex provider env-var requirement instead of an OpenAI login', async () => {
    const codexRuntime: RuntimeInstallation = {
      ...runtime,
      runtimeId: '55555555-1111-4111-8111-111111111111',
      kind: 'codex',
      executablePath: '/Users/test/.codex/bin/codex'
    };
    api.registerRuntime.mockResolvedValue(codexRuntime);
    api.nativeStatus.mockImplementation(async (_runtimeId: string, providerId?: string) => ({
      runtimeId: codexRuntime.runtimeId,
      executablePath: codexRuntime.executablePath,
      executableVersion: 'v0.170.0',
      checkedAt: '2026-11-21T00:00:00.000Z',
      nativeStore: { status: 'ready' },
      models: [
        {
          providerId: 'wbfixture',
          modelId: 'gpt-6.2-sol',
          defaultEffort: 'low',
          efforts: ['low', 'high'],
          catalogSource: 'live'
        }
      ],
      ...(providerId === undefined
        ? {}
        : {
            auth: {
              providerId,
              status: 'absent' as const,
              reasonCode: 'native_provider_env_missing',
              requiredEnvKey: 'WB_FIXTURE_API_KEY'
            }
          })
    }));
    const user = userEvent.setup();
    render(
      <NewAgentDialog
        runtimes={[codexRuntime]}
        discovery={{ observedAt: '2026-11-21T00:00:00.000Z', status: 'complete', candidates: [] }}
        discoveryLoading={false}
        discoveryError={null}
        credentials={[]}
        onClose={() => undefined}
        onCreated={() => undefined}
        onRefreshDiscovery={() => undefined}
        onRuntimeRegistered={() => undefined}
        onOpenConnections={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenRuntimeConfigs={() => undefined}
      />
    );
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(document.body.textContent).toContain('本机 Provider 需要环境变量'));
    expect(document.body.textContent).toContain('WB_FIXTURE_API_KEY');
    expect(screen.queryByText(/需要在终端完成官方登录/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '创建智能体' })).toBeDisabled();
  });

  it('shows a missing Claude profile without calling it a login when native env auth is present', async () => {
    const claudeRuntime: RuntimeInstallation = {
      ...runtime,
      runtimeId: '66666666-1111-4111-8111-111111111111',
      kind: 'claude',
      executablePath: '/Users/test/.local/bin/claude'
    };
    api.registerRuntime.mockResolvedValue(claudeRuntime);
    api.nativeStatus.mockImplementation(async (_runtimeId: string, providerId?: string) => ({
      runtimeId: claudeRuntime.runtimeId,
      executablePath: claudeRuntime.executablePath,
      executableVersion: 'v2.1.322',
      checkedAt: '2026-11-21T00:00:00.000Z',
      nativeStore: { status: 'missing', reasonCode: 'claude_config_missing' },
      models: [{
        providerId: 'anthropic',
        modelId: 'claude-sonnet-5-5',
        defaultEffort: 'high',
        efforts: ['low', 'high'],
        catalogSource: 'live'
      }],
      ...(providerId === undefined
        ? {}
        : {
            auth: {
              providerId,
              status: 'present' as const,
              reasonCode: 'native_account_present'
            }
          })
    }));
    const user = userEvent.setup();
    render(
      <NewAgentDialog
        runtimes={[claudeRuntime]}
        discovery={{ observedAt: '2026-11-21T00:00:00.000Z', status: 'complete', candidates: [] }}
        discoveryLoading={false}
        discoveryError={null}
        credentials={[]}
        onClose={() => undefined}
        onCreated={() => undefined}
        onRefreshDiscovery={() => undefined}
        onRuntimeRegistered={() => undefined}
        onOpenConnections={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenRuntimeConfigs={() => undefined}
      />
    );
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(document.body.textContent).toContain('所选本机 Profile 尚未创建'));
    expect(document.body.textContent).not.toContain('需要在终端完成官方登录');
    expect(document.querySelector('select[aria-label="推理强度"]')).toBeTruthy();
    expect(screen.getByRole('button', { name: '创建智能体' })).not.toBeDisabled();
    expect(screen.getByText('改用一个工作台管理的模型 Key')).toBeVisible();
  });

  it('shows Pi as a native-current runtime with model efforts and no Workbench-key mode', async () => {
    const piRuntime: RuntimeInstallation = {
      ...runtime,
      runtimeId: '77777777-1111-4111-8111-111111111111',
      kind: 'pi',
      executablePath: '/Users/test/.nvm/versions/node/v24.19.0/bin/pi'
    };
    api.registerRuntime.mockResolvedValue(piRuntime);
    api.nativeStatus.mockImplementation(async (_runtimeId: string, providerId?: string) => ({
      runtimeId: piRuntime.runtimeId,
      executablePath: piRuntime.executablePath,
      executableVersion: 'v1.5.2',
      checkedAt: '2026-11-21T00:00:00.000Z',
      nativeStore: { status: 'ready' },
      models: [{
        providerId: 'workbench-probe',
        modelId: 'gpt-5-test',
        displayName: 'Workbench synthetic',
        defaultEffort: 'high',
        efforts: ['off', 'minimal', 'low', 'medium', 'high'],
        catalogSource: 'live'
      }],
      ...(providerId === undefined
        ? {}
        : {
            auth: {
              providerId,
              status: 'present' as const,
              reasonCode: 'native_account_present'
            }
          })
    }));
    const user = userEvent.setup();
    render(
      <NewAgentDialog
        runtimes={[piRuntime]}
        discovery={{ observedAt: '2026-11-21T00:00:00.000Z', status: 'complete', candidates: [] }}
        discoveryLoading={false}
        discoveryError={null}
        credentials={[]}
        onClose={() => undefined}
        onCreated={() => undefined}
        onRefreshDiscovery={() => undefined}
        onRuntimeRegistered={() => undefined}
        onOpenConnections={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenRuntimeConfigs={() => undefined}
      />
    );
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(document.body.textContent).toContain('使用 Pi 本机当前账号'));
    expect(document.querySelector('select[aria-label="推理强度"]')).toBeTruthy();
    expect(screen.getByRole('button', { name: '创建智能体' })).not.toBeDisabled();
    expect(screen.queryByText('改用一个工作台管理的模型 Key')).not.toBeInTheDocument();
  });

  it('does not reuse the previous provider auth while the new provider check is pending', async () => {
    let resolveB: (value: RuntimeNativeStatus) => void = () => undefined;
    api.nativeStatus.mockImplementation(async (_runtimeId: string, providerId?: string) => {
      const models = [
        { providerId: 'provider-a', modelId: 'a-model', efforts: ['low'] },
        { providerId: 'provider-b', modelId: 'b-model', efforts: ['high'] }
      ];
      if (providerId === 'provider-b') {
        return new Promise<RuntimeNativeStatus>((resolve) => { resolveB = resolve; });
      }
      return {
        ...status(providerId),
        models,
        auth: providerId === undefined ? undefined : { providerId, status: 'present' as const, reasonCode: 'native_account_present' },
        login: undefined
      };
    });
    const user = userEvent.setup();
    renderDialog();
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '创建智能体' })).not.toBeDisabled());
    await user.selectOptions(screen.getByLabelText('Provider'), 'provider-b');
    expect(screen.getByRole('button', { name: '创建智能体' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '创建智能体' }));
    expect(api.createRuntimeConfig).not.toHaveBeenCalled();
    resolveB({
      ...status('provider-b'),
      models: [{ providerId: 'provider-b', modelId: 'b-model', efforts: ['high'] }],
      auth: { providerId: 'provider-b', status: 'present', reasonCode: 'native_account_present' }
    });
    await waitFor(() => expect(screen.getByLabelText('Provider')).toHaveValue('provider-b'));
  });

  it('re-probes an explicitly used registered installation while preserving runtimeId', async () => {
    const refreshed: RuntimeInstallation = { ...runtime, version: 'v2.4.0' };
    api.registerRuntime.mockResolvedValue(refreshed);
    const user = userEvent.setup();
    render(
      <NewAgentDialog
        runtimes={[runtime]}
        discovery={{ observedAt: '2026-11-21T00:00:00.000Z', status: 'complete', candidates: [] }}
        discoveryLoading={false}
        discoveryError={null}
        credentials={[]}
        onClose={() => undefined}
        onCreated={() => undefined}
        onRefreshDiscovery={() => undefined}
        onRuntimeRegistered={() => undefined}
        onOpenConnections={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenRuntimeConfigs={() => undefined}
      />
    );
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(api.registerRuntime).toHaveBeenCalledWith(runtime.executablePath, runtime.kind));
    expect(api.nativeStatus).toHaveBeenCalledWith(runtime.runtimeId, undefined);
    expect(refreshed.runtimeId).toBe(runtime.runtimeId);
  });

  it('does not offer the previous provider login command while the new provider check is pending', async () => {
    let resolveB: (value: RuntimeNativeStatus) => void = () => undefined;
    api.nativeStatus.mockImplementation(async (_runtimeId: string, providerId?: string) => {
      const models = [
        { providerId: 'provider-a', modelId: 'a-model', efforts: ['low'] },
        { providerId: 'provider-b', modelId: 'b-model', efforts: ['high'] }
      ];
      if (providerId === 'provider-b') {
        return new Promise<RuntimeNativeStatus>((resolve) => { resolveB = resolve; });
      }
      return {
        ...status(providerId),
        models,
        ...(providerId === undefined
          ? {}
          : {
              auth: {
                providerId,
                status: 'absent' as const,
                reasonCode: 'no_native_account'
              },
              login: {
                executablePath: runtime.executablePath,
                argv: ['auth', 'login'],
                display: "'/Users/test/.opencode/bin/opencode' old-provider-login"
              }
            })
      };
    });
    const user = userEvent.setup();
    renderDialog();
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '复制登录命令' })).toBeEnabled());
    expect(document.body.textContent).toContain('old-provider-login');
    await user.selectOptions(screen.getByLabelText('Provider'), 'provider-b');
    await waitFor(() => expect(screen.queryByRole('button', { name: '复制登录命令' })).not.toBeInTheDocument());
    expect(document.body.textContent).not.toContain('old-provider-login');
    expect(screen.queryByRole('button', { name: '打开官方登录（前台终端）' })).not.toBeInTheDocument();
    resolveB({
      ...status('provider-b'),
      models: [{ providerId: 'provider-b', modelId: 'b-model', efforts: ['high'] }],
      auth: { providerId: 'provider-b', status: 'present', reasonCode: 'native_account_present' }
    });
    await waitFor(() => expect(screen.getByLabelText('Provider')).toHaveValue('provider-b'));
    expect(screen.queryByRole('button', { name: '复制登录命令' })).not.toBeInTheDocument();
  });

  it('preserves a supported non-default model and effort through a login recheck', async () => {
    api.nativeStatus.mockImplementation(async (_runtimeId: string, providerId?: string) => ({
      ...status(providerId),
      models: [
        { providerId: 'opencode-go', modelId: 'first', efforts: ['low', 'high'], defaultEffort: 'low' },
        { providerId: 'opencode-go', modelId: 'second', efforts: ['low', 'high'], defaultEffort: 'low' }
      ]
    }));
    const user = userEvent.setup();
    renderDialog();
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(screen.getByLabelText('模型')).toHaveValue('first'));
    await user.selectOptions(screen.getByLabelText('模型'), 'second');
    await user.selectOptions(screen.getByLabelText('推理强度'), 'high');
    await user.click(screen.getByRole('button', { name: '重新检查此安装' }));
    await waitFor(() => expect(api.nativeStatus.mock.calls.length).toBeGreaterThanOrEqual(4));
    expect(screen.getByLabelText('模型')).toHaveValue('second');
    expect(screen.getByLabelText('推理强度')).toHaveValue('high');
  });

  it('does not present a failed discovery as zero installations', async () => {
    render(
      <NewAgentDialog
        runtimes={[]}
        discovery={{
          observedAt: '2026-11-21T00:00:00.000Z',
          status: 'error',
          reasonCode: 'login_shell_unavailable',
          candidates: []
        }}
        discoveryLoading={false}
        discoveryError={null}
        credentials={[]}
        onClose={() => undefined}
        onCreated={() => undefined}
        onRefreshDiscovery={() => undefined}
        onRuntimeRegistered={() => undefined}
        onOpenConnections={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenRuntimeConfigs={() => undefined}
      />
    );
    expect(screen.getByText(/本机运行时发现未完成或部分失败/)).toBeVisible();
    expect(screen.queryByText('还没有可用的本机运行时')).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '重新发现' }).length).toBeGreaterThan(0);
  });

  it('keeps known installs selectable when discovery is partial', async () => {
    const candidates = [
      {
        kind: 'opencode' as const,
        executablePath: '/Users/test/.opencode/bin/opencode',
        observedPath: '/Users/test/.opencode/bin/opencode',
        source: 'path' as const,
        version: null,
        adapter: { status: 'available' as const, reasonCode: 'opencode_adapter' }
      },
      {
        kind: 'codex' as const,
        executablePath: '/Users/test/.codex/bin/codex',
        observedPath: '/Users/test/.codex/bin/codex',
        source: 'path' as const,
        version: null,
        adapter: { status: 'available' as const, reasonCode: 'codex_adapter' }
      }
    ];
    const user = userEvent.setup();
    render(
      <NewAgentDialog
        runtimes={[]}
        discovery={{
          observedAt: '2026-11-21T00:00:00.000Z',
          status: 'partial',
          reasonCode: 'login_shell_unavailable',
          candidates
        }}
        discoveryLoading={false}
        discoveryError={null}
        credentials={[]}
        onClose={() => undefined}
        onCreated={() => undefined}
        onRefreshDiscovery={() => undefined}
        onRuntimeRegistered={() => undefined}
        onOpenConnections={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenRuntimeConfigs={() => undefined}
      />
    );
    expect(screen.getByText(/本机运行时发现未完成或部分失败/)).toBeVisible();
    const select = screen.getByLabelText('本机 Runtime 安装') as HTMLSelectElement;
    expect(select).toBeVisible();
    expect(select.value).toBe('');
    expect(screen.getByRole('button', { name: '继续' })).toBeDisabled();
    await user.selectOptions(select, `path:opencode:${candidates[0]!.executablePath}`);
    expect(screen.getByRole('button', { name: '继续' })).toBeEnabled();
  });

  it('requires an explicit choice when several installations are available and never auto-switches after a loss', async () => {
    const second: RuntimeInstallation = {
      ...runtime,
      runtimeId: '99999999-1111-4111-8111-111111111111',
      kind: 'codex',
      executablePath: '/Users/test/.codex/bin/codex',
      version: 'v0.170.0'
    };
    const third: RuntimeInstallation = {
      ...runtime,
      runtimeId: 'aaaaaaaa-1111-4111-8111-111111111111',
      kind: 'pi',
      executablePath: '/Users/test/.pi/bin/pi',
      version: 'v1.5.2'
    };
    const emptyDiscovery = { observedAt: '2026-11-21T00:00:00.000Z', status: 'complete' as const, candidates: [] };
    const user = userEvent.setup();
    const rendered = render(
      <NewAgentDialog
        runtimes={[runtime, second]}
        discovery={emptyDiscovery}
        discoveryLoading={false}
        discoveryError={null}
        credentials={[]}
        onClose={() => undefined}
        onCreated={() => undefined}
        onRefreshDiscovery={() => undefined}
        onRuntimeRegistered={() => undefined}
        onOpenConnections={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenRuntimeConfigs={() => undefined}
      />
    );
    const select = screen.getByLabelText('本机 Runtime 安装') as HTMLSelectElement;
    expect(select.value).toBe('');
    expect(screen.getByRole('option', { name: '选择本机安装' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '继续' })).toBeDisabled();
    expect(api.nativeStatus).not.toHaveBeenCalled();

    await user.selectOptions(select, `path:${runtime.kind}:${runtime.executablePath}`);
    expect(screen.getByRole('button', { name: '继续' })).not.toBeDisabled();
    expect(api.nativeStatus).not.toHaveBeenCalled();

    await user.selectOptions(select, `path:${second.kind}:${second.executablePath}`);
    rendered.rerender(
      <NewAgentDialog
        runtimes={[runtime, second, third]}
        discovery={emptyDiscovery}
        discoveryLoading={false}
        discoveryError={null}
        credentials={[]}
        onClose={() => undefined}
        onCreated={() => undefined}
        onRefreshDiscovery={() => undefined}
        onRuntimeRegistered={() => undefined}
        onOpenConnections={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenRuntimeConfigs={() => undefined}
      />
    );
    expect((screen.getByLabelText('本机 Runtime 安装') as HTMLSelectElement).value).toBe(`path:${second.kind}:${second.executablePath}`);

    rendered.rerender(
      <NewAgentDialog
        runtimes={[runtime, third]}
        discovery={emptyDiscovery}
        discoveryLoading={false}
        discoveryError={null}
        credentials={[]}
        onClose={() => undefined}
        onCreated={() => undefined}
        onRefreshDiscovery={() => undefined}
        onRuntimeRegistered={() => undefined}
        onOpenConnections={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenRuntimeConfigs={() => undefined}
      />
    );
    expect((screen.getByLabelText('本机 Runtime 安装') as HTMLSelectElement).value).toBe('');
    expect(screen.getByRole('option', { name: '选择本机安装' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '继续' })).toBeDisabled();
    expect(api.nativeStatus).not.toHaveBeenCalled();
  });

  it('opens the exact selected native login without promoting authentication', async () => {
    const codexRuntime: RuntimeInstallation = {
      ...runtime,
      runtimeId: '88888888-1111-4111-8111-111111111111',
      kind: 'codex',
      executablePath: '/Users/test/.codex/bin/codex'
    };
    api.registerRuntime.mockResolvedValue(codexRuntime);
    api.nativeStatus.mockImplementation(async (_runtimeId: string, providerId?: string) => ({
      runtimeId: codexRuntime.runtimeId,
      executablePath: codexRuntime.executablePath,
      executableVersion: 'v0.170.0',
      checkedAt: '2026-11-21T00:00:00.000Z',
      nativeStore: { status: 'ready' },
      models: [{
        providerId: 'openai',
        modelId: 'gpt-6.2-sol',
        efforts: ['low', 'high'],
        catalogSource: 'live'
      }],
      auth: {
        providerId: providerId ?? 'openai',
        status: 'absent' as const,
        reasonCode: 'no_native_account'
      },
      login: {
        executablePath: codexRuntime.executablePath,
        argv: ['login'],
        display: "'/Users/test/.codex/bin/codex' login"
      },
      loginAction: { available: true, label: '打开官方登录（前台终端）' }
    }));
    api.openRuntimeLogin.mockResolvedValue({
      status: 'opened',
      runtimeId: codexRuntime.runtimeId,
      providerId: 'openai',
      display: "'/Users/test/.codex/bin/codex' login"
    });
    const user = userEvent.setup();
    render(
      <NewAgentDialog
        runtimes={[codexRuntime]}
        discovery={{ observedAt: '2026-11-21T00:00:00.000Z', status: 'complete', candidates: [] }}
        discoveryLoading={false}
        discoveryError={null}
        credentials={[]}
        onClose={() => undefined}
        onCreated={() => undefined}
        onRefreshDiscovery={() => undefined}
        onRuntimeRegistered={() => undefined}
        onOpenConnections={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenRuntimeConfigs={() => undefined}
      />
    );
    await user.click(screen.getByRole('button', { name: '继续' }));
    const handoff = await screen.findByRole('button', { name: '打开官方登录（前台终端）' });
    await user.click(handoff);
    await waitFor(() => expect(api.openRuntimeLogin).toHaveBeenCalledWith(
      codexRuntime.runtimeId,
      'openai'
    ));
    await waitFor(() => expect(document.body.textContent).toContain('已在前台终端打开官方登录'));
    expect(screen.getByRole('button', { name: '创建智能体' })).toBeDisabled();
    expect(api.nativeStatus).toHaveBeenCalledTimes(2);
  });

  it('falls back to the scoped copy command when POST login is unavailable', async () => {
    const codexRuntime: RuntimeInstallation = {
      ...runtime,
      runtimeId: 'bbbbbbbb-1111-4111-8111-111111111111',
      kind: 'codex',
      executablePath: '/Users/test/.codex/bin/codex'
    };
    api.registerRuntime.mockResolvedValue(codexRuntime);
    api.nativeStatus.mockImplementation(async (_runtimeId: string, providerId?: string) => ({
      runtimeId: codexRuntime.runtimeId,
      executablePath: codexRuntime.executablePath,
      executableVersion: 'v0.170.0',
      checkedAt: '2026-11-21T00:00:00.000Z',
      nativeStore: { status: 'ready' },
      models: [{ providerId: 'openai', modelId: 'gpt-6.2-sol', efforts: ['low', 'high'] }],
      auth: { providerId: providerId ?? 'openai', status: 'absent' as const, reasonCode: 'no_native_account' },
      login: { executablePath: codexRuntime.executablePath, argv: ['login'], display: "'/Users/test/.codex/bin/codex' login" },
      loginAction: { available: true, label: '打开官方登录（前台终端）' }
    }));
    api.openRuntimeLogin.mockResolvedValue({
      status: 'unavailable',
      runtimeId: codexRuntime.runtimeId,
      providerId: 'openai',
      reasonCode: 'interactive_host_unavailable',
      display: "CODEX_HOME='/Users/test/.codex' '/Users/test/.codex/bin/codex' login"
    });
    const user = userEvent.setup();
    render(
      <NewAgentDialog
        runtimes={[codexRuntime]}
        discovery={{ observedAt: '2026-11-21T00:00:00.000Z', status: 'complete', candidates: [] }}
        discoveryLoading={false}
        discoveryError={null}
        credentials={[]}
        onClose={() => undefined}
        onCreated={() => undefined}
        onRefreshDiscovery={() => undefined}
        onRuntimeRegistered={() => undefined}
        onOpenConnections={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenRuntimeConfigs={() => undefined}
      />
    );
    await user.click(screen.getByRole('button', { name: '继续' }));
    await user.click(await screen.findByRole('button', { name: '打开官方登录（前台终端）' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '复制登录命令' })).toBeVisible());
    expect(screen.queryByRole('button', { name: '打开官方登录（前台终端）' })).not.toBeInTheDocument();
    expect(document.body.textContent).toContain("CODEX_HOME='/Users/test/.codex'");
  });

  it('reuses a created config when only the role write fails', async () => {
    api.createRole.mockRejectedValueOnce(new ApiError(400, 'invalid_request', 'role write failed'));
    const user = userEvent.setup();
    const onCreated = renderDialog();
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(screen.getByText(/检测到 2 条本机凭据/)).toBeVisible());
    await user.type(screen.getByRole('textbox', { name: '名称' }), '新智能体');
    await user.click(screen.getByRole('button', { name: '创建智能体' }));
    await waitFor(() => expect(screen.getByText('role write failed')).toBeVisible());
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);
    api.createRole.mockResolvedValueOnce(role);
    await user.click(screen.getByRole('button', { name: '创建智能体' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(role));
    expect(api.createRuntimeConfig).toHaveBeenCalledTimes(1);
  });

  it('allows Codex (openai) without native login to create an agent using a matching Workbench model credential', async () => {
    const codexRuntime: RuntimeInstallation = {
      ...runtime,
      runtimeId: '88888888-1111-4111-8111-111111111111',
      kind: 'codex',
      executablePath: '/Users/test/.codex/bin/codex'
    };
    const modelKeyCredential = {
      credentialId: '99999999-1111-4111-8111-111111111111',
      alias: 'OpenAI Key',
      usage: 'model-provider' as const,
      source: 'macos_keychain' as const,
      status: 'active' as const,
      version: 1,
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z'
    };
    api.registerRuntime.mockResolvedValue(codexRuntime);
    api.nativeStatus.mockImplementation(async (_runtimeId: string, providerId?: string) => ({
      runtimeId: codexRuntime.runtimeId,
      executablePath: codexRuntime.executablePath,
      executableVersion: 'v0.104.0',
      checkedAt: '2026-12-04T00:00:00.000Z',
      models: [
        {
          providerId: 'openai',
          modelId: 'gpt-6.2-sol',
          defaultEffort: 'high',
          efforts: ['low', 'high']
        }
      ],
      ...(providerId === undefined
        ? {}
        : {
            auth: {
              providerId,
              status: 'absent' as const
            }
          })
    }));
    const user = userEvent.setup();
    const onCreated = vi.fn();
    render(
      <NewAgentDialog
        runtimes={[codexRuntime]}
        discovery={{ observedAt: '2026-12-04T00:00:00.000Z', status: 'complete', candidates: [] }}
        discoveryLoading={false}
        discoveryError={null}
        credentials={[modelKeyCredential]}
        onClose={() => undefined}
        onCreated={onCreated}
        onRefreshDiscovery={() => undefined}
        onRuntimeRegistered={() => undefined}
        onOpenConnections={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenRuntimeConfigs={() => undefined}
      />
    );
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(screen.getByText('未检测到该 Provider 的本机登录')).toBeVisible());
    expect(screen.getByRole('button', { name: '创建智能体' })).toBeDisabled();
    await user.click(screen.getByRole('radio', { name: '改用一个工作台管理的模型 Key' }));
    await user.selectOptions(
      screen.getByRole('combobox', { name: '工作台模型凭据' }),
      modelKeyCredential.credentialId
    );
    await user.type(screen.getByRole('textbox', { name: '名称' }), 'Codex Key Agent');
    expect(screen.getByRole('button', { name: '创建智能体' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: '创建智能体' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(role));
    expect(api.createRuntimeConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeId: codexRuntime.runtimeId,
        authSource: 'workbench_credential',
        credentialIds: [modelKeyCredential.credentialId],
        model: { providerId: 'openai', modelId: 'gpt-6.2-sol' }
      })
    );
  });

  it('hides Workbench model key for Pi custom uppercase providerId OPENAI (exact case match, OAR4-R1-03)', async () => {
    const piRuntime: RuntimeInstallation = {
      ...runtime,
      runtimeId: '77777777-1111-4111-8111-111111111111',
      kind: 'pi',
      executablePath: '/Users/test/.local/bin/pi'
    };
    const modelKeyCredential = {
      credentialId: '99999999-1111-4111-8111-111111111111',
      alias: 'OpenAI Key',
      usage: 'model-provider' as const,
      source: 'macos_keychain' as const,
      status: 'active' as const,
      version: 1,
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z'
    };
    api.registerRuntime.mockResolvedValue(piRuntime);
    api.nativeStatus.mockImplementation(async (_runtimeId: string, providerId?: string) => ({
      runtimeId: piRuntime.runtimeId,
      executablePath: piRuntime.executablePath,
      executableVersion: 'v0.65.0',
      checkedAt: '2026-12-04T00:00:00.000Z',
      models: [
        {
          providerId: 'OPENAI',
          modelId: 'custom-gateway-model'
        }
      ],
      ...(providerId === undefined
        ? {}
        : {
            auth: {
              providerId,
              status: 'absent' as const
            }
          })
    }));
    const user = userEvent.setup();
    render(
      <NewAgentDialog
        runtimes={[piRuntime]}
        discovery={{ observedAt: '2026-12-04T00:00:00.000Z', status: 'complete', candidates: [] }}
        discoveryLoading={false}
        discoveryError={null}
        credentials={[modelKeyCredential]}
        onClose={() => undefined}
        onCreated={() => undefined}
        onRefreshDiscovery={() => undefined}
        onRuntimeRegistered={() => undefined}
        onOpenConnections={() => undefined}
        onOpenRuntimes={() => undefined}
        onOpenRuntimeConfigs={() => undefined}
      />
    );
    await user.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(screen.getByText('未检测到该 Provider 的本机登录')).toBeVisible());
    expect(
      screen.queryByRole('radio', { name: '改用一个工作台管理的模型 Key' })
    ).not.toBeInTheDocument();
  });
});
